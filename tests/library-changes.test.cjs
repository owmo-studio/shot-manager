// Two copies of the app on one synthetic Library, seeing each other's changes through their change files.
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { randomUUID } = require('node:crypto');
const util = require('node:util');

// Count file operations and helper processes, before the app's modules take their references.
let operations = 0, helpers = 0;
for (const name of ['lstat', 'stat', 'open', 'opendir', 'readdir', 'realpath', 'rename', 'unlink', 'mkdir']) {
    const original = fs[name]; fs[name] = function (...args) { operations++; return original.apply(this, args); };
}
const execFile = cp.execFile;
cp.execFile = function (file, ...rest) { helpers++; return execFile.call(this, file, ...rest); };
cp.execFile[util.promisify.custom] = (file, ...rest) => { helpers++; return util.promisify(execFile)(file, ...rest); };

(async () => {
    const root = await fs.realpath(await fs.mkdtemp(join(require('node:os').tmpdir(), 'shot-library-changes-')));
    const apps = [];
    try {
        const entry = join(root, 'entry.ts');
        await fs.writeFile(entry, ['server/catalogue.ts', 'server/scanner.ts', 'server/ingestion.ts', 'server/library.ts', 'server/libraryChanges.ts', 'server/libraryDeletion.ts', 'server/libraryProcessing.ts', 'server/transcript.ts', 'shared/shots.ts']
            .map(file => `export * from ${JSON.stringify(resolve(file))};`).join('\n'));
        const bundle = await (await import('vite')).build({ configFile: false, logLevel: 'silent', build: { ssr: true, write: false, rollupOptions: { input: entry, output: { format: 'cjs' } } } });
        const loaded = new (require('node:module'))(__filename, module); loaded.paths = module.paths;
        loaded._compile(bundle.output.find(item => item.type === 'chunk' && item.isEntry).code, __filename);
        const { LibraryCatalogue, LibraryChanges, ShotScanner, IngestQueue, ProcessingStore, inspectLibrary, emptyVideoMetadata, emptyTranscript, changesFolder, listOrphanAssets, readProcessing } = loaded.exports;
        const key = number => number.toString(16).padStart(64, '0');
        const add = async (library, id) => {
            const metadata = { id, fingerprint: { value: id, algorithm: 'sha256', scheme: 'sampled-sha256-v2', fileSize: 4, sampleBytes: 262144, sampledBytes: 4 },
                originalFilename: `Clip-${Number('0x' + id)}.MP4`, bytes: 4, recordedAt: '2026-11-01T10:00:00Z', dateSource: 'camera', dateEvidence: 'fixture', dateConfidence: 'declared',
                durationSeconds: 1, metadata: emptyVideoMetadata(), warnings: [], brand: null, production: 'Example', scene: '', sequence: '', shot: '', take: null, camera: '', rank: null, notes: '', tags: [],
                ingestion: { completedAt: '2026-11-01T11:00:00Z', transfer: 'rsync' } };
            await fs.writeFile(join(library, `${id}.source.mp4`), 'data');
            await fs.writeFile(join(library, `${id}.thumb.jpg`), Buffer.from([255, 216, 255, 217]));
            await fs.writeFile(join(library, `${id}.proxy.mov`), 'proxy');
            await fs.writeFile(join(library, `${id}.transcript.json`), JSON.stringify(emptyTranscript(id, 1000)));
            require('./insights-fixture.cjs').completeAnalysis(library, id);
            await fs.writeFile(join(library, `${id}.metadata.json`), JSON.stringify(metadata));
            return metadata;
        };

        for (const mode of ['local', 'smb']) {
            const library = join(root, mode); await fs.mkdir(library);
            await Promise.all(Array.from({ length: 12 }, (_, index) => add(library, key(index + 1))));
            const inspectAs = async () => { const location = await inspectLibrary(library); return mode === 'smb' ? { ...location, mount: 'fixture:smbfs' } : location; };
            const open = async name => {
                const cache = join(root, mode + '-' + name); await fs.mkdir(cache);
                const app = { offline: false, reloads: 0, jobs: [], diagnostics: [] };
                const inspect = async () => { if (app.offline) throw new Error('Synthetic offline Library'); return inspectAs(); };
                app.scanner = new ShotScanner(join(cache, 'thumbnails'), undefined, join(cache, 'metadata.json'));
                app.queue = new IngestQueue(app.scanner, async () => library, inspect);
                const worker = { status: () => ({}), replacementInventory: async () => new Map(), setLibraryProcessingCount() {}, canProcess: () => true, setLibraryJobs(jobs) { app.jobs = jobs; } };
                app.catalogue = new LibraryCatalogue(app.scanner, async () => library, inspect, app.queue, join(cache, 'catalogue.json'), undefined, undefined, undefined, undefined, worker, async () => true);
                app.changes = app.catalogue.changes = new LibraryChanges(Promise.resolve(name.repeat(32).slice(0, 32)), inspect, message => app.diagnostics.push(message));
                app.catalogue.onChange = () => { app.reloads++; };
                app.check = async () => { const view = await app.catalogue.check(); return new Map(view.shots.map(shot => [shot.id, shot])); };
                app.cost = async () => { const before = [operations, helpers, app.reloads]; await app.check(); return [operations - before[0], helpers - before[1], app.reloads - before[2]]; };
                app.settle = () => app.catalogue.recheck.clear(); // As if 30 s had passed since the last change.
                app.due = () => { app.catalogue.fullCheckAt -= 11 * 60_000; };
                apps.push(app); return app;
            };
            const a = await open('a'), b = await open('b');
            assert.equal((await a.check()).size, 12, 'The first check reads the whole Library');
            assert.equal((await b.check()).size, 12);

            // An idle check costs the same with more shots, and reloads nothing.
            const idle = await b.cost();
            assert.equal(idle[2], 0, 'An idle check announces no change');
            b.due();
            assert.equal((await b.cost())[2], 0, 'Nor does a full check that finds nothing new');
            await Promise.all(Array.from({ length: 24 }, (_, index) => add(library, key(index + 101))));
            b.due(); a.due(); await a.check(); await b.check();
            assert.deepEqual(await b.cost(), idle, 'Three times the shots, the same cost');
            assert.ok(idle[1] <= 3, `At most two mount checks and one reader, not ${idle[1]}`);

            // A Commit in one is in the other at its next check.
            const id = key(3);
            await a.catalogue.update([id], { field: 'scene', operation: 'set', value: 'From A' });
            const review = await a.catalogue.preview([id]);
            await a.catalogue.submit(review.token, [id]);
            for (let i = 0; i < 400 && (await a.queue.status()).active; i++) await new Promise(done => setTimeout(done, 10));
            await a.changes.flush();
            assert.equal((await b.check()).get(id).organization.scene, 'From A');
            assert.equal(b.reloads > 0, true);
            assert.deepEqual((await fs.readdir(join(library, changesFolder))).filter(name => name.endsWith('.json')), ['a'.repeat(32) + '.json'], 'Each app writes only its own file, once it has changed something');
            a.settle(); b.settle(); await b.check();
            assert.equal((await b.cost())[2], 0);

            // A new shot appears in the other, which queues its processing.
            const fresh = key(500), location = await inspectAs(), metadata = await add(library, fresh);
            for (const name of ['proxy.mov', 'transcript.json', 'insights.json', 'analyzing.json']) await fs.unlink(join(library, `${fresh}.${name}`));
            await a.catalogue.published(metadata, location, [`${fresh}.source.mp4`]);
            a.catalogue.announce(location, [fresh]); await a.changes.flush();
            assert.ok((await b.check()).has(fresh));
            assert.deepEqual(b.jobs.map(job => job.shot.id), [fresh], 'It is offered to this Mac\'s Worker');

            // A Worker's claim is followed without further announcements, and picked up again soon after it expires.
            const short = new ProcessingStore(inspectAs, 400, 'proxy'), token = randomUUID();
            short.onChanged = (where, shot) => a.changes.record(where, [shot]);
            assert.equal(await short.change(location, fresh, 'claim', token, '', `${fresh}.source.mp4`), true);
            await a.changes.flush();
            assert.equal((await b.check()).get(fresh).remoteProxy, true);
            assert.deepEqual(b.jobs, []);
            b.settle();
            await short.change(location, fresh, 'renew', token, '40');
            assert.equal((await b.check()).get(fresh).proxyPercent, 40, 'Progress shows without filling the change file');
            await new Promise(done => setTimeout(done, 450));
            await b.check();
            assert.deepEqual(b.jobs.map(job => job.shot.id), [fresh], 'The stopped Worker\'s job is available again');
            assert.equal((await readProcessing(location, fresh)).claim, undefined);

            // Delete, and a change that was never announced.
            const gone = key(4), deletion = await a.catalogue.previewDelete([gone]);
            assert.deepEqual((await a.catalogue.deleteClips(deletion.token, [gone])).errors, []);
            await a.changes.flush();
            assert.equal((await b.check()).has(gone), false);
            const edit = async (shot, scene) => { const path = join(library, `${shot}.metadata.json`), data = JSON.parse(await fs.readFile(path, 'utf8'));
                await fs.writeFile(path + '.new', JSON.stringify({ ...data, scene })); await fs.rename(path + '.new', path); };
            await edit(key(5), 'Unannounced');
            assert.equal((await b.check()).get(key(5)).organization.scene, '');
            b.due();
            assert.equal((await b.check()).get(key(5)).organization.scene, 'Unannounced', 'The regular full check finds what was not announced');

            // A share can still serve a shot's old files to the full check that meets its announcement. The next check reads it again.
            b.settle(); a.changes.record(location, [key(10)]); await a.changes.flush();
            b.due(); await b.check();
            await edit(key(10), 'Served late');
            assert.equal((await b.check()).get(key(10)).organization.scene, 'Served late');

            // A damaged change file is passed over. The next full check corrects what it hid, and its Mac's next change is seen.
            const file = join(library, changesFolder, 'a'.repeat(32) + '.json'), intact = await fs.readFile(file);
            await edit(key(6), 'Hidden'); await fs.writeFile(file, '{"version":1,');
            assert.equal((await b.check()).get(key(6)).organization.scene, '');
            b.due();
            assert.equal((await b.check()).get(key(6)).organization.scene, 'Hidden');
            await fs.writeFile(file, intact); await b.check();

            // More changes than the file keeps: the reader notices the gap and checks everything.
            await edit(key(7), 'In the gap');
            a.changes.record(location, [key(7)]); await a.changes.flush();
            a.changes.record(location, Array.from({ length: 450 }, (_, index) => key(index + 9000))); await a.changes.flush();
            const kept = JSON.parse(await fs.readFile(file, 'utf8'));
            assert.equal(kept.entries.length, 400);
            assert.ok(!kept.entries.some(([, shot]) => shot === key(7)) && (await fs.stat(file)).size < 65536);
            assert.equal((await b.check()).get(key(7)).organization.scene, 'In the gap');

            // The Library going away and coming back. Changes made meanwhile are found although nobody announced them.
            b.offline = true; b.settle();
            assert.equal((await b.catalogue.check()).error, 'Synthetic offline Library');
            await edit(key(8), 'While away');
            b.offline = false;
            assert.equal((await b.check()).get(key(8)).organization.scene, 'While away');

            // A restarted app continues its numbering, so the others need no full check.
            const again = new LibraryChanges(Promise.resolve('a'.repeat(32)), inspectAs);
            again.record(location, [key(9)]); await again.flush();
            const continued = JSON.parse(await fs.readFile(file, 'utf8'));
            assert.deepEqual([continued.epoch, continued.next], [kept.epoch, kept.next + 1]);

            // The folder is not a Library asset, and nothing is written to a Library that was replaced.
            assert.ok((await listOrphanAssets(location, () => true, new AbortController().signal)).every(asset => !asset.name.includes('shot-manager-changes')));
            const lost = [], replaced = new LibraryChanges(Promise.resolve('c'.repeat(32)), async () => ({ ...location, identity: '1:1' }), message => lost.push(message));
            replaced.record(location, [key(1)]); await replaced.flush();
            assert.match(lost.join(), /up to 10 minutes late: The Library folder or mounted volume changed/);
            assert.ok(!(await fs.readdir(join(library, changesFolder))).includes('c'.repeat(32) + '.json'));
            assert.deepEqual([...a.diagnostics, ...b.diagnostics], []);
            console.log(`${mode}: an idle check makes ${idle[0]} file operations and starts ${idle[1]} helpers, with 12 or 36 shots.`);
        }
        console.log('PASS: idle checks stay small and quiet, changes reach the other app at its next check, and full checks catch the rest.');
    } finally {
        for (const app of apps) { await app.queue.close(); await app.catalogue.close(); await app.scanner.close(); }
        await fs.rm(root, { recursive: true, force: true });
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
