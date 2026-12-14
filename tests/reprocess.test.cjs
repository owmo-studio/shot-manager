// Reprocess reviewed Library results and recover previously staged replacements.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(test, message) {
    for (let n = 0; n < 500; n++) { if (await test()) return; await wait(20); }
    throw Error(message);
}

(async () => {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'shot-reprocess-')));
    let catalogue, queue, proxies, scanner;
    async function close() { await queue?.close(); await proxies?.close(); await catalogue?.close(); await scanner?.close(); }
    try {
        const entry = join(root, 'entry.ts');
        await fs.writeFile(entry, ['server/proxies', 'server/catalogue', 'server/scanner', 'server/ingestion', 'server/library',
            'server/fingerprints', 'shared/shots', 'server/sync', 'server/rsync', 'server/proxyReplacements','server/transcript','server/libraryProcessing'].map(f => `export * from ${JSON.stringify(resolve(f + '.ts'))}`).join('\n'));
        const bundle = await (await import('vite')).build({ configFile: false, logLevel: 'silent', build: { ssr: true, write: false,
            rollupOptions: { input: entry, output: { format: 'cjs' } } } });
        const mod = new (require('node:module'))(__filename, module); mod.paths = module.paths;
        mod._compile(bundle.output.find(c => c.isEntry).code, __filename);
        const { ProxyQueue, ShotScanner, IngestQueue, LibraryCatalogue, inspectLibrary, VideoFingerprintStore,
            emptyVideoMetadata, LibrarySync, rsyncFile, checkReplacement } = mod.exports;
        const library = join(root, 'library'), cache = join(root, 'cache'), dest = join(root, 'export');
        await Promise.all([library, cache, dest].map(path => fs.mkdir(path)));
        const config = { version: 1, libraryPath: library, scratchPath: cache, scratchMount: (await inspectLibrary(cache)).mount };
        const original = Buffer.from('synthetic original');
        const file = join(root, 'sample.mp4'); await fs.writeFile(file, original);
        const fingerprint = await new VideoFingerprintStore().identify(file, new AbortController().signal);
        const id = fingerprint.value, target = join(library, id + '.proxy.mov'), source = join(library, id + '.source.mp4');
        const metadata = { id, fingerprint, originalFilename: 'Camera.mp4', bytes: original.length, recordedAt: '2026-01-02T00:00:00Z',
            dateSource: 'camera', dateEvidence: 'fixture', dateConfidence: 'declared', durationSeconds: 1, metadata: emptyVideoMetadata(),
            warnings: [], identity: null, project: 'Test', scene: '', sequence:'',shot:'',take:null,camera:'',rank:null,notes: '', tags: [], ingestion: { completedAt: '2026-01-03T00:00:00Z', transfer: 'rsync' } };
        await fs.writeFile(join(library, id + '.transcript.json'), JSON.stringify(mod.exports.emptyTranscript(id, 1000)));
        await fs.writeFile(source, original); await fs.writeFile(target, 'old');
        await fs.writeFile(join(library, id + '.metadata.json'), JSON.stringify(metadata));
        await fs.writeFile(join(library, id + '.thumb.jpg'), Buffer.from([255,216,255,217]));
        const before = await fs.stat(source);
        let calls = 0;
        let afterPublish, offline = false, smbLocation;
        const inspect = async () => {
            if (offline) throw Error('The Library volume is not mounted.');
            const location = await inspectLibrary(library);
            if (afterPublish) await afterPublish();
            return { ...location, ...smbLocation };
        };
        let sync;
        function start() {
            scanner = new ShotScanner(join(cache, 'thumbs'), undefined, join(cache, 'drafts.json'));
            proxies = new ProxyQueue(scanner, async () => config);
            queue = new IngestQueue(scanner, async () => library, inspect, rsyncFile, proxies);
            catalogue = new LibraryCatalogue(scanner, async () => library, inspect, queue, join(cache, 'catalogue.json'),
                join(cache, 'thumbs'), undefined, async () => 0, undefined, proxies);
            sync = new LibrarySync(catalogue, scanner, queue, inspect);
        }
        start();
        const shot = async () => (await catalogue.snapshot()).shots.find(item => item.id === id);
        const review = () => catalogue.previewReprocess([id]);
        const confirm = token => catalogue.submitReprocess(token, [id]);
        // Files are checked per shot inside the job. A shot that fails is skipped and reported, not thrown.
        const skippedWith = async (token, pattern) => {
            const result = await confirm(token);
            assert.equal(result.cleared, 0); assert.match(result.skipped[0]?.reason ?? '', pattern);
        };
        const transcript = join(library, id + '.transcript.json');
        const originalTranscript = await fs.readFile(transcript);
        await catalogue.refresh();
        // With Workers offline only the selected result and its queue record are removed.
        const jobs = [join(library, id + '.processing.json'), join(library, id + '.transcribing.json')];
        const results = [target, transcript];
        const previousFailure = JSON.stringify({ version: 1, requests: {}, error: 'Previous failure' });
        const previousResults = [await fs.readFile(target), originalTranscript];
        for (const path of jobs) await fs.writeFile(path, previousFailure);
        const invalid = await review();
        await assert.rejects(catalogue.submitReprocess(invalid.token, [id], []), /choose/i);
        const sidecars = ['transcript.json', 'insights.json', 'analyzing.json'].map(suffix => join(library, id + '.' + suffix));
        require('./insights-fixture.cjs').completeAnalysis(library, id);
        const saved = await Promise.all(sidecars.map(path => fs.readFile(path)));
        await catalogue.submitReprocess((await review()).token, [id], ['proxy']);
        await assert.rejects(fs.stat(target), {code:'ENOENT'});
        assert.equal((await shot()).analysisTasks.shot, 'complete');
        assert.equal((await shot()).mediaReadiness.state, 'empty');
        await fs.writeFile(target, 'new proxy encoding from the same source');
        await close(); start(); await catalogue.refresh();
        assert.equal((await shot()).mediaReadiness.state, 'filled', 'A new Worker accepts existing Insights after a proxy-only rebuild');
        assert.deepEqual(await Promise.all(sidecars.map(path => fs.readFile(path))), saved);
        const beforeAnalysis = await fs.stat(target, {bigint:true});
        await catalogue.submitReprocess((await review()).token, [id], ['analysis']);
        assert.equal((await shot()).analysisTasks.shot, 'pending');
        assert.equal((await shot()).mediaReadiness.state, 'empty');
        for (const field of ['ino', 'size', 'mtimeNs']) assert.equal((await fs.stat(target, {bigint:true}))[field], beforeAnalysis[field]);
        assert.equal(await fs.readFile(target, 'utf8'), 'new proxy encoding from the same source');
        for (const path of sidecars.slice(0, 2)) await assert.rejects(fs.stat(path), {code:'ENOENT'});
        assert.ok(JSON.parse(await fs.readFile(sidecars[2])).queuedAt);
        // React's development double effect sends two reviews. A later one must not replace the token the dialog kept.
        const [full] = await Promise.all([review(), review()]);
        assert.deepEqual(await confirm(full.token), {cleared:1, skipped:[]});
        for (const path of results) await assert.rejects(fs.stat(path), {code:'ENOENT'});
        for (const [index,path] of results.entries()) await fs.writeFile(path,previousResults[index]);
        for (const path of jobs) await fs.writeFile(path,previousFailure);
        for (const path of jobs) await fs.unlink(path);
        const staleSource = await review();
        await fs.writeFile(source, 'different footage');
        await skippedWith(staleSource.token, /does not match/i);
        await fs.writeFile(source, original);
        const restored = await fs.stat(source);
        assert.equal(restored.ino, before.ino);
        const staleStop = await review(); await queue.stop();
        await assert.rejects(confirm(staleStop.token), /review/i);
        const staleTranscript = await review();
        await fs.unlink(transcript);
        await fs.symlink(source, transcript);
        await skippedWith(staleTranscript.token, /invalid library file/i);
        assert.equal(await fs.readFile(target, 'utf8'), 'old');
        await fs.unlink(transcript); await fs.writeFile(transcript, originalTranscript);
        const remote = await review();
        await mod.exports.withSourceInUse(await inspect(), id, id + '.source.mp4', new AbortController().signal,
            () => skippedWith(remote.token, /busy/i));
        const record = join(library, id + '.transcribing.json');
        await fs.writeFile(record, JSON.stringify({version:1, requests:{}, error:'Previous attempt failed'}));
        const claim = await review();
        await fs.writeFile(record, JSON.stringify({version:1, requests:{}, claim:{until:Date.now()+90000,token:require('node:crypto').randomUUID()}}));
        await skippedWith(claim.token, /in use/i);
        assert.deepEqual(await fs.readFile(transcript), originalTranscript);
        await fs.writeFile(record, JSON.stringify({version:1, requests:{}, error:'Previous attempt failed'}));

        // Seed a verified Cache file from the retired encoder to exercise upgrade compatibility.
        const stageOldProxy = async () => {
            const { directory } = await proxies.replacementScratch();
            const path = join(directory, 'fixture.partial');
            await fs.writeFile(path, 'replacement-' + ++calls);
            const location = await inspect();
            const name = mod.exports.replacementName(id, location, id + '.source.mp4',
                await mod.exports.regularIdentity(source), await mod.exports.regularIdentity(path));
            await fs.rename(path, join(directory, name));
            await catalogue.refresh();
        };
        await stageOldProxy();
        await assert.rejects(review(), /staged proxy/);
        assert.equal((await shot()).ingestState, 'changes-pending');
        assert.equal(await fs.readFile(target, 'utf8'), 'old');
        assert.equal(scanner.snapshot().shots.length, 0);
        await catalogue.refresh(); assert.equal((await shot()).pendingProxy, true);
        await close(); start(); await catalogue.refresh();
        assert.equal((await shot()).pendingProxy, true, 'Verified output survives backend restart');
        const exportReview = await sync.preview([id], (await sync.choose(dest)).token);
        assert.match(exportReview.clips[0].issue, /Commit or Revert/);
        const stale = await catalogue.preview([id]);
        await fs.writeFile(target, 'external change');
        await assert.rejects(catalogue.submit(stale.token, [id]), /changed/);
        await catalogue.revert([id]); assert.equal((await shot()).pendingProxy, false);
        assert.equal(await fs.readFile(target, 'utf8'), 'external change');
        await stageOldProxy();
        await catalogue.update([id], { field: 'notes', operation: 'set', value: 'also commit notes' });
        let plan = await catalogue.preview([id]);
        assert.equal(plan.metadataOnly, false); assert.ok(plan.clips[0].files.some(file => file.from === 'Replace proxy'));
        catalogue.transfer = async (...args) => { await rsyncFile(...args); await fs.writeFile(target, 'changed during upload'); };
        await catalogue.submit(plan.token, [id]);
        await until(async () => !(await queue.status()).active, 'Commit did not finish');
        assert.equal((await shot()).pendingProxy, true);
        assert.equal(await fs.readFile(target, 'utf8'), 'changed during upload');
        // Model a share reporting a different timestamp under the final name.
        // Same-size corruption must still block metadata publication and preserve the staged copy.
        let corrupt = true;
        catalogue.transfer = async (from, part, ...rest) => {
            await rsyncFile(from, part, ...rest);
            afterPublish = async () => {
                try { await fs.stat(part); return; }
                catch (error) { if (error.code !== 'ENOENT') throw error; }
                afterPublish = undefined;
                if (corrupt) await fs.writeFile(target, Buffer.alloc((await fs.stat(target)).size, 0xff));
                await fs.utimes(target, new Date(0), new Date(0));
            };
        };
        plan = await catalogue.preview([id]); await catalogue.submit(plan.token, [id]);
        await until(async () => !(await queue.status()).active, 'Corrupt publication did not finish');
        assert.ok((await queue.status()).errors.some(error => /contents differ/.test(error.message)));
        assert.equal((await shot()).pendingProxy, true);
        assert.equal(JSON.parse(await fs.readFile(join(library, id + '.metadata.json'))).notes, '');
        corrupt = false;
        plan = await catalogue.preview([id]); await catalogue.submit(plan.token, [id]);
        await until(async () => !(await queue.status()).active, 'Publication did not finish');
        catalogue.transfer = rsyncFile;
        assert.equal(await fs.readFile(target, 'utf8'), 'replacement-' + calls);
        assert.equal((await shot()).pendingProxy, false);
        assert.equal((await shot()).ingestState, undefined);
        assert.equal(JSON.parse(await fs.readFile(join(library, id + '.metadata.json'))).notes, 'also commit notes');
        assert.equal((await fs.stat(source)).mtimeMs, restored.mtimeMs);
        assert.deepEqual(await fs.readFile(source), original);
        assert.deepEqual(await fs.readdir(join(cache, 'Shot Manager Cache', 'proxies')), []);
        assert.ok(!(await fs.readdir(library)).some(name => name.endsWith('.partial')));
        // Include one shot from a batch and leave the other untouched.
        const secondFile = join(root, 'second.mp4');
        await fs.writeFile(secondFile, 'another synthetic original');
        const second = await new VideoFingerprintStore().identify(secondFile, new AbortController().signal);
        await fs.writeFile(join(library, second.value + '.transcript.json'), JSON.stringify(mod.exports.emptyTranscript(second.value, 1000)));
        await fs.copyFile(secondFile, join(library, second.value + '.source.mp4'));
        await fs.writeFile(join(library, second.value + '.metadata.json'), JSON.stringify({ ...metadata, id: second.value,
            fingerprint: second, originalFilename: 'Second.mp4', bytes: (await fs.stat(secondFile)).size }));
        await fs.copyFile(join(library, id + '.thumb.jpg'), join(library, second.value + '.thumb.jpg'));
        smbLocation = { mount: '//fixture/share:/Volumes/fixture:smbfs' };
        const ids = [id, second.value];
        await fs.writeFile(join(library, second.value + '.proxy.mov'), 'second proxy');
        await catalogue.refresh();
        const batch = await catalogue.previewReprocess(ids);
        assert.deepEqual(batch.clips.map(clip => clip.filename), ['Camera.mp4', 'Second.mp4']);
        await fs.writeFile(join(library, second.value + '.proxy.mov'), 'changed after review');
        const progress = [];
        assert.ok(await fs.stat(target));
        const subset = await catalogue.previewReprocess(ids);
        for (const invalid of [[], [id, id], [id, '0'.repeat(64)]]) {
            await assert.rejects(catalogue.submitReprocess(subset.token, invalid), /review/i);
        }
        await catalogue.update([id], {field:'scene', operation:'set', value:'pending local edit'});
        assert.deepEqual(await confirm(subset.token), {cleared:1, skipped:[]});
        await assert.rejects(confirm(subset.token), /review/i);
        for (const name of [target, transcript, record]) await assert.rejects(fs.stat(name), {code:'ENOENT'});
        assert.equal(await fs.readFile(join(library, second.value + '.proxy.mov'), 'utf8'), 'changed after review');
        assert.equal((await shot()).organization.scene, 'pending local edit');
        assert.deepEqual(await fs.readFile(source), original);
        await fs.writeFile(target,'old proxy'); await fs.writeFile(transcript,originalTranscript);
        await stageOldProxy();
        const beforeDisconnect = await catalogue.preview([id]);
        const location = await inspect();
        const [device, inode] = location.identity.split(':');
        const previousDevice = String(Math.floor(Number(device) / 65536) * 65536 + (Number(device) % 65536 === 1 ? 2 : 1));
        offline = true;
        assert.match((await catalogue.refresh()).error, /not mounted/);
        offline = false;
        smbLocation.identity = previousDevice + ':' + inode;
        const reconnected = await catalogue.refresh();
        assert.equal(reconnected.error, undefined);
        const pending = reconnected.shots.find(clip => clip.id === id);
        assert.equal(pending.ingestState, 'changes-pending');
        assert.equal(pending.proxyLocation, 'cache');
        assert.equal(reconnected.shots.find(clip => clip.id === second.value).mediaReadiness.state, 'unavailable');
        await assert.rejects(catalogue.submit(beforeDisconnect.token, [id]), /volume changed/);
        // Build a Cache filename exactly as the previous release did, with a
        // different mount generation in both the directory and source identities.
        const proxyDirectory = join(cache, 'Shot Manager Cache', 'proxies');
        const [newName] = await fs.readdir(proxyDirectory);
        const stagedInfo = await fs.stat(join(proxyDirectory, newName));
        const sourceInfo = await fs.stat(source);
        const remountedSource = [previousDevice, sourceInfo.ino, sourceInfo.size, sourceInfo.mtimeMs, sourceInfo.ctimeMs].join(':');
        const checked = await checkReplacement(proxyDirectory, { name: newName }, id, await inspect(), id + '.source.mp4', remountedSource);
        assert.equal(checked.bytes, stagedInfo.size);
        const hash = values => createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 32);
        const legacyName = [id, 'replacement', hash([library, location.mount, smbLocation.identity]),
            hash([id + '.source.mp4', remountedSource]),
            hash([stagedInfo.dev, stagedInfo.ino, stagedInfo.size, stagedInfo.mtimeMs].map(String)), 'mov'].join('.');
        await fs.rename(join(proxyDirectory, newName), join(proxyDirectory, legacyName));
        delete smbLocation.identity;
        await close(); start();
        const recovered = await catalogue.refresh();
        assert.equal(recovered.error, undefined);
        assert.equal(recovered.shots.find(clip => clip.id === id).ingestState, 'changes-pending');
        const recoveredReview = await catalogue.preview([id]);
        assert.ok(recoveredReview.clips[0].files.some(file => file.from === 'Replace proxy'));
        // Even with a matching clip ID, a different Library directory cannot claim the legacy file.
        smbLocation.identity = device + ':' + (BigInt(inode) + 1n);
        assert.equal((await catalogue.refresh()).shots.find(clip => clip.id === id).pendingProxy, false);
        delete smbLocation.identity;
        const recoveredBytes = await fs.readFile(join(proxyDirectory, legacyName));
        const freshCommit = await catalogue.preview([id]);
        await catalogue.submit(freshCommit.token, [id]);
        await until(async () => !(await queue.status()).active, 'Recovered proxy Commit did not finish');
        assert.deepEqual(await fs.readFile(target), recoveredBytes);
        assert.deepEqual(await fs.readdir(proxyDirectory), []);
        assert.equal((await catalogue.refresh()).shots.find(clip => clip.id === id).mediaReadiness.state, 'empty');
        const both = await catalogue.previewReprocess(ids);
        progress.length = 0;
        const locks = [];
        await catalogue.submitReprocess(both.token, ids, ['proxy','analysis'], update => {
            progress.push(update); locks.push(ids.map(shotId => !!scanner.commitLock(shotId)));
        });
        assert.deepEqual(progress, [[1,1],[2,2]].map(([checked, cleared]) =>
            ({token:both.token, total:2, checked, cleared})));
        // Each shot unlocks once its own outputs are cleared, not when the whole batch ends.
        assert.deepEqual(locks, [[false, true], [false, false]]);
        assert.ok(ids.every(shotId => !scanner.commitLock(shotId)));
        console.log('PASS: reviewed subset, stale inputs, peer transfers and claims, offline reset, local edits and legacy staged proxy recovery.');
    } finally { await close(); await fs.rm(root, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
