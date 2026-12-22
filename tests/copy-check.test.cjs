// The Library copy is compared with its original before a Commit is published. Synthetic files only.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const execute = require('node:util').promisify(require('node:child_process').execFile);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(test, description) {
    for (let i = 0; i < 1000; i++) { if (await test()) return; await wait(20); }
    throw new Error(`Timed out: ${description}`);
}

process.exitCode = 1;
(async () => {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'shot-manager-copy-check-')));
    let scanner, queue, release;
    try {
        const entry = join(root, 'entry.ts');
        await fs.writeFile(entry, ['server/copyCheck.ts', 'server/ingestion.ts', 'server/scanner.ts', 'server/library.ts', 'server/rsync.ts']
            .map(path => `export * from ${JSON.stringify(join(__dirname, '..', path))};`).join('\n'));
        const bundle = await (await import('vite')).build({ configFile: false, logLevel: 'silent', build: { ssr: true, write: false,
            rollupOptions: { input: entry, output: { format: 'cjs' } } } });
        const loaded = new (require('node:module'))(__filename, module); loaded.paths = module.paths;
        loaded._compile(bundle.output.find(item => item.type === 'chunk' && item.isEntry).code, __filename);
        const { checkCopy, copySampleRanges, ShotScanner, IngestQueue, inspectLibrary, rsyncFile } = loaded.exports;

        // Samples run from the first byte to the last, and no gap is longer than 1/63 of the file.
        assert.deepEqual(copySampleRanges(0), []);
        assert.deepEqual(copySampleRanges(16 * 1024 * 1024), [{ offset: 0, length: 16 * 1024 * 1024 }], 'Small files are read whole');
        for (const size of [16 * 1024 * 1024 + 1, 40_000_003, 2_000_000_000, 900_000_000_001]) {
            const ranges = copySampleRanges(size);
            assert.equal(ranges.length, 64);
            assert.equal(ranges[0].offset, 0);
            assert.equal(ranges[63].offset + ranges[63].length, size);
            for (let i = 1; i < 64; i++) assert.ok(ranges[i].offset - ranges[i - 1].offset - ranges[i - 1].length <= size / 63);
        }

        const source = join(root, 'source'), library = join(root, 'library');
        await fs.mkdir(source); await fs.mkdir(library);
        const original = join(source, 'clip.MP4');
        await execute('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=10', '-t', '0.3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', original]);
        // A trailing free box makes the clip large enough to be sampled rather than read whole.
        const free = Buffer.alloc(40_000_000, 0x5a); free.writeUInt32BE(free.length, 0); free.write('free', 4, 'latin1');
        await fs.appendFile(original, free);
        const bytes = await fs.readFile(original), size = bytes.length, info = await fs.stat(original);
        const signal = new AbortController().signal;
        const stretch = Math.ceil(size / 63) + 1;
        const damage = {
            'cut-off': async path => fs.truncate(path, size - 1),
            blank: async path => { const file = await fs.open(path, 'r+'); await file.write(Buffer.alloc(stretch), 0, stretch, 20_123_457); await file.close(); },
            damaged: async path => { const file = await fs.open(path, 'r+'); await file.write(Buffer.alloc(stretch, 0xff), 0, stretch, 33_000_001); await file.close(); },
        };
        const copy = join(root, 'copy.bin');
        await fs.copyFile(original, copy);
        assert.equal(await checkCopy(original, copy, size, signal), undefined);
        for (const [name, apply] of Object.entries(damage)) {
            await fs.copyFile(original, copy); await apply(copy);
            assert.match(await checkCopy(original, copy, size, signal), name === 'cut-off' ? /is \d+ bytes and the original is/ : /contents differ/, name);
        }
        await assert.rejects(checkCopy(original, join(root, 'missing.bin'), size, signal), /reading the Library copy failed. No such file/);
        await assert.rejects(checkCopy(original, copy, size, AbortSignal.abort(new Error('Stopped'))), /Stopped/);

        // The same damage after a successful transfer ends the Commit with an error.
        let harm, entered, checks = 0;
        const forced = [];
        scanner = new ShotScanner(join(root, 'thumbs'), join(root, 'fingerprints'), join(root, 'organization.json'));
        scanner.discover({ id: 'source', path: source, name: 'Synthetic', type: 'folder', cameraModels: [], available: true });
        await until(() => scanner.snapshot().shots[0]?.thumbnailStatus === 'ready', 'scan');
        const { id } = scanner.snapshot().shots[0];
        const stored = join(library, `${id}.source.mp4`), published = join(library, `${id}.metadata.json`);
        queue = new IngestQueue(scanner, async () => library, inspectLibrary, async (from, to, stop, progress, force) => {
            await rsyncFile(from, to, stop, progress, force);
            if (to !== stored) return;
            forced.push(force);
            if (harm) { await harm(to); await fs.utimes(to, info.atime, info.mtime); }
        }, undefined, undefined, undefined, async (...args) => {
            checks++;
            if (entered) { entered(); entered = undefined; await new Promise((resolve, reject) => { release = resolve; args[3].addEventListener('abort', () => reject(args[3].reason), { once: true }); }); }
            return checkCopy(...args);
        });
        const commit = async () => {
            forced.length = 0;
            const review = await queue.preview([id]); await queue.submit(review.token, [id]);
            await until(async () => !(await queue.status()).active, 'commit');
            return (await queue.status()).errors.filter(error => error.id === id);
        };
        for (const [name, apply] of Object.entries(damage)) {
            harm = apply;
            const errors = await commit();
            assert.match(errors.at(-1).message, /The Library copy does not match the original/, name);
            assert.equal(errors.at(-1).kind, 'commit');
            await assert.rejects(fs.stat(published), { code: 'ENOENT' }, `${name}: a failed shot is not published`);
            assert.notEqual(scanner.snapshot().shots[0].ingestState, 'synced');
            assert.equal(scanner.snapshot().shots[0].editable, true);
            assert.deepEqual(await fs.readFile(original), bytes, 'The original is unchanged');
            assert.equal((await fs.stat(original)).mtimeMs, info.mtimeMs);
            // The damaged copy keeps the original's size and time where it can, so plain rsync would keep it.
            harm = undefined;
            assert.deepEqual(await commit(), [], `${name}: committing again clears the error`);
            assert.equal(forced.includes(true), name !== 'cut-off', 'A copy rsync would keep is copied again');
            assert.deepEqual(await fs.readFile(stored), bytes, `${name}: the damaged copy is replaced`);
            assert.equal(scanner.snapshot().shots[0].ingestState, 'synced');
            for (const file of await fs.readdir(library)) await fs.unlink(join(library, file));
            await queue.refreshLibrary();
        }

        // Stopping the queue during the check resumes with the check, without copying again.
        const reached = new Promise(resolve => { entered = resolve; });
        checks = 0; forced.length = 0;
        const review = await queue.preview([id]); await queue.submit(review.token, [id]);
        await reached; await queue.controlQueue('commit', true);
        await assert.rejects(fs.stat(published), { code: 'ENOENT' });
        await queue.controlQueue('commit', false);
        await until(async () => !(await queue.status()).active, 'resumed commit');
        assert.deepEqual((await queue.status()).errors, []);
        assert.equal(checks, 2); assert.deepEqual(forced, [false]);
        assert.equal(scanner.snapshot().shots[0].ingestState, 'synced');
        console.log('PASS: Library copies are compared with their originals by size and samples, mismatches are never published, and a second Commit replaces them.');
    } finally {
        release?.(); await queue?.close(); await scanner?.close();
        await fs.rm(root, { recursive: true, force: true });
    }
})().then(() => { process.exitCode = 0; }).catch(error => { console.error(error); process.exitCode = 1; });
