// Commit leaves out shots that cannot be read and commits the rest. Synthetic files only.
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
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'shot-manager-commit-skip-')));
    let scanner, queue;
    try {
        const entry = join(root, 'entry.ts');
        await fs.writeFile(entry, ['server/ingestion.ts', 'server/scanner.ts', 'shared/mediaWarnings.ts']
            .map(path => `export * from ${JSON.stringify(join(__dirname, '..', path))};`).join('\n'));
        const bundle = await (await import('vite')).build({ configFile: false, logLevel: 'silent', build: { ssr: true, write: false,
            rollupOptions: { input: entry, output: { format: 'cjs' } } } });
        const loaded = new (require('node:module'))(__filename, module); loaded.paths = module.paths;
        loaded._compile(bundle.output.find(item => item.type === 'chunk' && item.isEntry).code, __filename);
        const { ShotScanner, IngestQueue, unreadableShot, UNREADABLE_MEDIA_WARNING } = loaded.exports;
        assert.equal(unreadableShot({ available: true, thumbnailStatus: 'pending', warnings: [UNREADABLE_MEDIA_WARNING] }), undefined, 'A shot still being prepared is not an error');

        const source = join(root, 'source'), library = join(root, 'library');
        await fs.mkdir(source); await fs.mkdir(library);
        for (const color of ['blue', 'red', 'green']) await execute('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=160x90:r=10`,
            '-t', '0.3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(source, `${color}.MP4`)]);
        await fs.writeFile(join(source, 'corrupt.MP4'), Buffer.alloc(4096, 7));
        scanner = new ShotScanner(join(root, 'thumbs'), join(root, 'fingerprints'), join(root, 'organization.json'));
        scanner.discover({ id: 'source', path: source, name: 'Synthetic', type: 'folder', cameraModels: [], available: true });
        await until(() => scanner.snapshot().shots.length === 4 && scanner.snapshot().shots.every(shot => ['ready', 'failed'].includes(shot.thumbnailStatus)), 'scan');
        const shot = name => scanner.snapshot().shots.find(item => item.filename === `${name}.MP4`);
        const [blue, red, green, corrupt] = ['blue', 'red', 'green', 'corrupt'].map(name => shot(name).id);
        assert.equal(shot('corrupt').thumbnailStatus, 'failed');
        queue = new IngestQueue(scanner, async () => library);
        const idle = () => until(async () => !(await queue.status()).active, 'commit');
        await fs.rename(join(source, 'green.MP4'), join(root, 'green.MP4'));

        const review = await queue.preview([blue, red, green, corrupt], true);
        assert.deepEqual(review.clips.map(clip => clip.id), [blue, red]);
        assert.deepEqual(review.skipped, [{ id: green, filename: 'green.MP4' }, { id: corrupt, filename: 'corrupt.MP4' }]);
        assert.deepEqual((await queue.status()).errors, [], 'A review records nothing');
        await assert.rejects(queue.submit(review.token, [blue, corrupt]), /Invalid reviewed selection/, 'A skipped shot can never be queued');
        const status = await queue.submit(review.token, [blue, red]);
        const errors = Object.fromEntries(status.errors.map(error => [error.id, error]));
        assert.deepEqual(Object.keys(errors).sort(), [green, corrupt].sort());
        assert.match(errors[corrupt].message, /Skipped by Commit\. Media metadata unavailable/);
        assert.match(errors[green].message, /Skipped by Commit\. The source file is not available/);
        assert.ok(status.errors.every(error => error.kind === 'commit'));
        await idle();
        assert.equal(shot('blue').ingestState, 'synced'); assert.equal(shot('red').ingestState, 'synced');
        assert.equal((await queue.status()).errors.length, 2, 'Committing the others keeps the errors');
        assert.ok(!(await fs.readdir(library)).some(name => name.startsWith(corrupt) || name.startsWith(green)));
        assert.ok(shot('corrupt') && shot('green'), 'Skipped shots stay in Import');
        assert.deepEqual(await fs.readFile(join(source, 'corrupt.MP4')), Buffer.alloc(4096, 7));

        await assert.rejects(queue.preview([green, corrupt]), /None of these shots can be read/);
        // Skipping again replaces the earlier entry. A file that can be read again commits and clears its error.
        const retiring = await queue.preview([blue, corrupt], true);
        await queue.submit(retiring.token, [blue]);
        assert.equal((await queue.status()).errors.filter(error => error.id === corrupt).length, 1);
        await fs.rename(join(root, 'green.MP4'), join(source, 'green.MP4'));
        await scanner.checkDirectories();
        await until(() => shot('green').available && shot('green').thumbnailStatus === 'ready', 'source returns');
        const again = await queue.preview([green]);
        assert.equal(again.skipped, undefined);
        await queue.submit(again.token, [green]); await idle();
        assert.equal(shot('green').ingestState, 'synced');
        assert.deepEqual((await queue.status()).errors.map(error => error.id), [corrupt]);
        console.log('PASS: Commit skips unreadable shots with a recorded reason, and commits the rest.');
    } finally {
        await queue?.close(); await scanner?.close();
        await fs.rm(root, { recursive: true, force: true });
    }
})().then(() => { process.exitCode = 0; }).catch(error => { console.error(error); process.exitCode = 1; });
