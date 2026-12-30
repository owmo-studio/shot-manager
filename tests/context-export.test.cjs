// Export Agent Context: synthetic flat Libraries and disposable destinations only; never user settings.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { readExportedDigest, asVersion5 } = require('./digest.cjs');
const { join, resolve } = require('node:path');
const execute = require('node:util').promisify(require('node:child_process').execFile);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(test) { for (let i = 0; i < 500; i++) { if (await test()) return; await sleep(10); } throw new Error('Export timed out'); }
(async () => {
    const root = await fs.realpath(await fs.mkdtemp(join(require('node:os').tmpdir(), 'shot-manager-sync-')));
    let queue, catalogue, scanner;
    try {
        const entry = join(root, 'entry.ts');
        await fs.writeFile(entry, ['server/sync.ts', 'server/catalogue.ts', 'server/scanner.ts', 'server/ingestion.ts', 'server/library.ts', 'shared/shots.ts', 'server/exportCopy.ts','server/resolveExport.ts','server/resolveTimecode.ts','server/exportFiles.ts','shared/library.ts','server/fingerprints.ts','server/transcript.ts','server/proxies.ts'].map(file => `export * from ${JSON.stringify(resolve(file))};`).join('\n'));
        const bundle = await (await import('vite')).build({ configFile: false, logLevel: 'silent', build: { ssr: true, write: false, rollupOptions: { input: entry, output: { format: 'cjs' } } } });
        const loaded = new (require('node:module'))(__filename, module); loaded.paths = module.paths;
        loaded._compile(bundle.output.find(item => item.type === 'chunk' && item.isEntry).code, __filename);
        const { LibrarySync, LibraryCatalogue, ShotScanner, IngestQueue, inspectLibrary, emptyVideoMetadata, copyForExport, resolveTimecodeFields, resolveFormatter, validateLibraryMetadata, exportPath, VideoFingerprintStore, readExportOwner } = loaded.exports;
        const library = join(root, 'library'), cache = join(root, 'cache'), destination = join(root, 'destination');
        for (const path of [library, cache, destination]) await fs.mkdir(path);
        const fingerprints = new VideoFingerprintStore();
        const fixtureSources = await Promise.all(['aaaa', 'bbbb'].map(async (content, index) => {
            const path = join(root, `source-${index}.mp4`);
            if (index === 0) await execute('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=size=32x32:rate=30000/1001',
                '-frames:v', '3', '-c:v', 'libx264', '-timecode', '00:00:59;29', path]);
            else await fs.writeFile(path, content);
            return { path, fingerprint: await fingerprints.identify(path, new AbortController().signal) };
        }));
        const ids = fixtureSources.map(source => source.fingerprint.value);
        const detailFrame = {timeMs:0,sampleSpanMs:[0,0],description:'Blue frame.',shotType:'screen'};
        for (const id of ids) {
            const metadata = { id, fingerprint: fixtureSources[ids.indexOf(id)].fingerprint, originalFilename: `Camera-${id[0]}.MP4`, bytes: (await fs.stat(fixtureSources[ids.indexOf(id)].path)).size,
                recordedAt: '2026-11-01T10:00:00Z', dateSource: 'camera', dateEvidence: 'fixture', dateConfidence: 'declared', durationSeconds: 1,
                metadata: emptyVideoMetadata(), warnings: [], brand: null, production: null, scene: '', sequence:'',shot:'',take:null,camera:'',rank:null,notes: '', tags: [], ingestion: { completedAt: '2026-11-01T11:00:00Z', transfer: 'rsync' } };
            await fs.writeFile(join(library, `${id}.metadata.json`), JSON.stringify(metadata));
            await fs.copyFile(fixtureSources[ids.indexOf(id)].path, join(library, `${id}.source.mp4`));
            const result = loaded.exports.emptyTranscript(id, 100);
            // A WhisperX transcript beside one that whisper.cpp made before 0.15.
            if (id === ids[0]) Object.assign(result, { outcome: 'speech', recognizerVersion: 'whisperx 3.8.6', recognition: { engine: 'whisperx', version: '3.8.6',
                segments: [{ startMs: 10, endMs: 60, text: 'Hello', words: [{ text: 'Hello', startMs: 10, endMs: 60, score: 0.9 }] }] } });
            else Object.assign(result, { recipe: 'small.en-dtw-v1', model: 'c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d', outcome: 'speech', executableSha256: 'a'.repeat(64),
                recognition: { transcription: [{ text: '[BLANK_AUDIO]', tokens: [{ text: ' [BLANK_AUDIO]', t_dtw: 1 }] }] } });
            await fs.writeFile(join(library, id + '.transcript.json'), JSON.stringify(result));
            // The first clip has a playable proxy, so its frame images can be extracted.
            if (id === ids[0]) await fs.copyFile(fixtureSources[0].path, join(library, `${id}.proxy.mov`));
            else await fs.writeFile(join(library, `${id}.proxy.mov`), `proxy-${id[0]}`);
            require('./insights-fixture.cjs').completeAnalysis(library,id);
            if (id === ids[0]) {
                const location = join(library,id+'.insights.json');
                const insights = JSON.parse(await fs.readFile(location,'utf8'));
                insights.visual.result.frames = [detailFrame];
                await fs.writeFile(location,JSON.stringify(insights));
            }
            await fs.writeFile(join(library, `${id}.thumb.jpg`), Buffer.from([255, 216, 255, 217]));
        }
        const original = new Map(await Promise.all((await fs.readdir(library)).map(async name => [name, await fs.readFile(join(library, name))])));
        const inspect = () => inspectLibrary(library);
        scanner = new ShotScanner(join(cache, 'thumbnails'), undefined, join(cache, 'metadata.json'));
        queue = new IngestQueue(scanner, async () => library, inspect);
        await queue.status();
        catalogue = new LibraryCatalogue(scanner, async () => library, inspect, queue, join(cache, 'catalogue.json'), join(cache, 'library', 'thumbnails'));
        let gate, entered, fail = false, aborts = 0, holdProxy = false;
        const sync = new LibrarySync(catalogue, scanner, queue, inspect, async (...args) => {
            if (gate && (!holdProxy || args[0].endsWith('.proxy.mov'))) { entered?.(); await new Promise((resolve, reject) => {
                const abort = () => { aborts++; reject(new Error('Stopped fixture')); };
                args[2].addEventListener('abort', abort, { once: true });
                gate = () => { args[2].removeEventListener('abort', abort); gate = undefined; resolve(); };
            }); }
            if (fail) { fail = false; throw new Error('Synthetic transfer failure'); }
            return copyForExport(...args);
        });
        const exists = async path => fs.access(path).then(() => true, () => false);
        const idle = () => until(async () => !(await queue.status()).active);
        const noErrors = async () => assert.deepEqual((await queue.status()).errors ?? [], [], 'Export jobs succeed');
        const exportTo = async (folder, selected, contents) => {
            const choice = await sync.choose(folder);
            const review = await sync.preview(selected, choice.token, contents);
            await sync.submit(review.token, selected); await idle(); await noErrors();
            return review;
        };
        // An Agent Context export keeps its digest at the top of the folder; an Export with media keeps it in Context/.
        const readDigest = async (folder, nested = folder !== contextFolder) => readExportedDigest(folder, nested ? 'Context/' : '');
        const contextFolder = join(root, 'context'), fullFolder = join(root, 'full'), mixedFolder = join(root, 'mixed');
        for (const path of [contextFolder, fullFolder, mixedFolder]) await fs.mkdir(path);

        // A Context export writes its agent files straight into the chosen folder, without copying media.
        let review = await exportTo(contextFolder, ids, 'context');
        assert.equal(review.contents, 'context');
        assert.deepEqual(review.clips.map(clip => [clip.bytes, clip.mode, clip.outputFilename]), [[0, 'new', undefined], [0, 'new', undefined]], 'Nothing is copied, so nothing is sized');
        assert.deepEqual((await fs.readdir(contextFolder)).sort(), ['Frames', 'Takes', 'Transcripts', 'Visual', 'digest.json'], 'No Context/ or Media/ folder, source, proxy, subtitles or Resolve CSV');
        let digest = await readDigest(contextFolder);
        assert.equal(digest.contents, 'context');
        assert.match(digest.readingOrder.join('\n'), /no media was copied/);
        assert.doesNotMatch(JSON.stringify(digest), /shot-list|Shot List/, 'The digest asks for no Shot List');
        assert.doesNotMatch(JSON.stringify([digest.readingOrder, digest.conventions]), /Context\//, 'The text names paths as they are in this folder');
        assert.match(digest.conventions.paths, /the folder that holds digest\.json/);
        assert.deepEqual(Object.keys(digest.clips).sort(), [...ids].sort());
        assert.deepEqual(digest.clips[ids[0]].paths, { media: null, proxy: null, subtitles: null, transcript: `Transcripts/${ids[0]}.json`, thumbnail: `Frames/${ids[0]}/thumb.jpg`, visual: `Visual/${ids[0]}.json` });
        assert.deepEqual(await fs.readFile(join(contextFolder, 'Transcripts', `${ids[0]}.json`)), original.get(`${ids[0]}.transcript.json`));
        assert.deepEqual(await fs.readdir(join(contextFolder, 'Frames', ids[0])), ['000000000.jpg', 'thumb.jpg'], 'Frames come from the Library proxy');
        assert.equal(digest.clips[ids[0]].time.startTimecode, '00:00:59;29', 'Timing is read from the Library source');
        assert.doesNotMatch(digest.clips[ids[0]].warnings.join('\n'), /subtitle/, 'No subtitle warning where subtitles are never written');

        // Exporting one clip again keeps the other clips, whose media was never copied.
        await fs.writeFile(join(contextFolder, 'script.md'), 'Draft');
        review = await exportTo(contextFolder, [ids[0]], 'context');
        assert.equal(review.clips[0].mode, 'replace');
        digest = await readDigest(contextFolder);
        assert.deepEqual(Object.keys(digest.clips).sort(), [...ids].sort(), 'A Context export never drops clips for missing media');
        assert.ok(await exists(join(contextFolder, 'Transcripts', `${ids[1]}.json`)), "Other clips' transcripts are kept");
        assert.ok(await exists(join(contextFolder, 'script.md')), 'A file the agent wrote is never removed');
        assert.deepEqual((await fs.readdir(contextFolder)).sort(), ['Frames', 'Takes', 'Transcripts', 'Visual', 'digest.json', 'script.md']);

        // A clip whose transcript was removed from a Context export is dropped, as missing media drops one in a full export.
        await fs.unlink(join(contextFolder, 'Transcripts', `${ids[1]}.json`));
        await exportTo(contextFolder, [ids[0]], 'context');
        assert.deepEqual(Object.keys((await readDigest(contextFolder)).clips), [ids[0]]);
        assert.equal(await exists(join(contextFolder, 'Frames', ids[1])), false, "A dropped clip's frames are removed");

        // An Agent Context folder from 0.17 or earlier keeps its Context/ folder and is updated in place.
        const olderFolder = join(root, 'older-context');
        await fs.mkdir(join(olderFolder, 'Context'), { recursive: true });
        await fs.cp(contextFolder, join(olderFolder, 'Context'), { recursive: true });
        await fs.rm(join(olderFolder, 'Context', 'Takes'), { recursive: true });
        const older = asVersion5(await readDigest(contextFolder));
        await fs.writeFile(join(olderFolder, 'Context', 'digest.json'), JSON.stringify(older).replaceAll('"Transcripts/', '"Context/Transcripts/')
            .replaceAll('"Frames/', '"Context/Frames/').replaceAll('"Visual/', '"Context/Visual/'));
        review = await exportTo(olderFolder, [ids[0]], 'context');
        assert.equal(review.clips[0].mode, 'replace', 'The older export is recognised, not treated as a new folder');
        assert.deepEqual(await fs.readdir(olderFolder), ['Context'], 'Nothing is written beside Context/');
        digest = await readDigest(olderFolder, true);
        assert.equal(digest.schemaVersion, 6, 'The export converts an older digest');
        assert.equal(digest.clips[ids[0]].paths.transcript, `Context/Transcripts/${ids[0]}.json`);

        // So is one whose digest is from before the Primary audio setting, whose takes and clips say nothing about key audio.
        await fs.rm(join(olderFolder, 'Context', 'Takes'), { recursive: true });
        const unset = { ...asVersion5(digest), schemaVersion: 1 };
        for (const item of [...Object.values(unset.takes), ...Object.values(unset.clips).map(clip => clip.attributes)]) delete item.keyAudio;
        await fs.writeFile(join(olderFolder, 'Context', 'digest.json'), JSON.stringify(unset));
        await exportTo(olderFolder, [ids[1]], 'context');
        digest = await readDigest(olderFolder, true);
        assert.deepEqual(Object.keys(digest.clips).sort(), [...ids].sort(), 'The clip already there is kept beside the new one');
        assert.deepEqual(digest.takes[digest.clips[ids[0]].take].keyAudio, { dialogue: [], music: [] });

        // The two kinds never share a folder.
        let choice = await sync.choose(contextFolder);
        await assert.rejects(sync.preview([ids[0]], choice.token, 'full'), /holds a Context export/);
        await assert.rejects(sync.preview([ids[0]], choice.token), /holds a Context export/, 'Full is the default');
        await exportTo(fullFolder, [ids[0]], 'full');
        digest = await readDigest(fullFolder);
        assert.equal(digest.contents, 'full');
        assert.equal(digest.clips[ids[0]].paths.media, `Media/${ids[0]}.mp4`);
        assert.ok(await exists(join(fullFolder, 'Media', 'Metadata', 'resolve-import.csv')));
        choice = await sync.choose(fullFolder);
        await assert.rejects(sync.preview([ids[0]], choice.token, 'context'), /holds an Export with media: it has a Media\/ folder\./);
        // A digest from an Export with media, without its Media/ folder, is named as the reason.
        await fs.rename(join(fullFolder, 'Media'), join(root, 'full-media'));
        await assert.rejects(sync.preview([ids[0]], choice.token, 'context'), /holds an Export with media: its Context\/digest\.json is from an Export with media\./);
        await fs.rename(join(root, 'full-media'), join(fullFolder, 'Media'));
        // A folder that already has Media/, even without a digest, is not a Context folder.
        await fs.mkdir(join(mixedFolder, 'Media'));
        choice = await sync.choose(mixedFolder);
        await assert.rejects(sync.preview([ids[0]], choice.token, 'context'), /holds an Export with media: it has a Media\/ folder\./);
        // Media/ appearing after review stops the Context export before it writes.
        await fs.rmdir(join(mixedFolder, 'Media'));
        review = await sync.preview([ids[0]], choice.token, 'context');
        await fs.mkdir(join(mixedFolder, 'Media'));
        await assert.rejects(sync.submit(review.token, [ids[0]]), /must not contain Media/);
        assert.deepEqual(await fs.readdir(mixedFolder), ['Media']);
        // A digest written before Context exports, without contents, counts as a full export.
        const legacy = asVersion5(await readDigest(fullFolder)); delete legacy.contents;
        await fs.writeFile(join(fullFolder, 'Context', 'digest.json'), JSON.stringify(legacy));
        choice = await sync.choose(fullFolder);
        await assert.rejects(sync.preview([ids[0]], choice.token, 'context'), /holds an Export with media: it has a Media\/ folder\./);
        const legacyFolder = join(root, 'legacy');
        await fs.mkdir(join(legacyFolder, 'Context'), { recursive: true });
        await fs.writeFile(join(legacyFolder, 'Context', 'digest.json'), JSON.stringify(legacy));
        choice = await sync.choose(legacyFolder);
        await assert.rejects(sync.preview([ids[0]], choice.token, 'context'), /holds an Export with media: its Context\/digest\.json was written before Agent Context exports/);
        choice = await sync.choose(fullFolder);
        assert.equal((await sync.preview([ids[0]], choice.token, 'full')).contents, 'full');
        // A clip that fails to export is listed in the digest, so an agent knows it is missing.
        const failedFolder = join(root, 'failed');
        await fs.mkdir(failedFolder);
        choice = await sync.choose(failedFolder);
        review = await sync.preview([ids[0]], choice.token, 'full');
        fail = true;
        await sync.submit(review.token, [ids[0]]); await idle();
        assert.match(JSON.stringify((await queue.status()).errors), /Synthetic transfer failure/);
        digest = await readDigest(failedFolder);
        assert.deepEqual(digest.failed.map(item => [item.clip, item.error]), [[ids[0], 'Synthetic transfer failure']]);
        assert.ok(digest.failed[0].originalFilename, 'The failed clip is named');
        assert.deepEqual(digest.clips, {});
        assert.match(digest.warnings.join('\n'), /^Failed .*: Synthetic transfer failure\. It is not in this export\.$/m);
        // The digest says whether every selected clip was exported, so an agent never takes part of an export for all of it.
        const summary = ({ export: { complete, sessions } }) => [complete, ...sessions.map(session => {
            assert.ok(session.startedAt); assert.equal(session.selected, session.exported + session.notExported.length);
            return [session.status, session.exported, session.selected, session.notExported.map(item => item.clip)];
        })];
        assert.deepEqual(summary(digest), [false, ['finished', 0, 1, [ids[0]]]], 'An export that tried every clip and failed one is not complete');
        assert.equal(digest.export.sessions[0].notExported[0].originalFilename, digest.failed[0].originalFilename);
        await exportTo(failedFolder, [ids[0]], 'full');
        assert.deepEqual(summary(await readDigest(failedFolder)), [true, ['finished', 1, 1, []]], 'Exporting the failed clip completes the folder');
        assert.deepEqual(summary(await readDigest(olderFolder, true)), [true, ['finished', 1, 1, []]], 'A folder from before this record gains one');
        const contextReview = async (folder, selected, contents = 'context') => (await sync.preview(selected, (await sync.choose(folder)).token, contents)).token;

        // Adding to a finished folder: it stops looking finished before the first clip is written.
        const addedFolder = join(root, 'added'); await fs.mkdir(addedFolder);
        await exportTo(addedFolder, [ids[0]], 'context');
        digest = await readDigest(addedFolder, false);
        assert.deepEqual(summary(digest), [true, ['finished', 1, 1, []]]);
        assert.ok(digest.export.sessions[0].endedAt >= digest.export.sessions[0].startedAt);
        assert.match(digest.readingOrder[1], /export\.complete/);
        await queue.controlQueue('sync', true);
        await sync.submit(await contextReview(addedFolder, [ids[1]]), [ids[1]]);
        digest = await readDigest(addedFolder, false);
        assert.deepEqual(summary(digest), [false, ['running', 0, 1, [ids[1]]]]);
        assert.equal(digest.export.sessions[0].endedAt, null);
        assert.deepEqual(Object.keys(digest.clips), [ids[0]], 'The clips already there stay listed');
        // A second export waiting for the same folder is a session of its own, and neither hides the other.
        await sync.submit(await contextReview(addedFolder, [ids[0]]), [ids[0]]);
        assert.deepEqual(summary(await readDigest(addedFolder, false)), [false, ['running', 0, 1, [ids[1]]], ['running', 0, 1, [ids[0]]]]);
        await queue.cancel([ids[0]], 'sync');
        assert.deepEqual(summary(await readDigest(addedFolder, false)), [false, ['running', 0, 1, [ids[1]]], ['cancelled', 0, 1, [ids[0]]]], 'Cancelling one leaves the other running');
        await queue.controlQueue('sync', false); await idle(); await noErrors();
        assert.deepEqual(summary(await readDigest(addedFolder, false)), [false, ['cancelled', 0, 1, [ids[0]]]], 'A finished export does not hide a cancelled one');
        await exportTo(addedFolder, [ids[0]], 'context');
        assert.deepEqual(summary(await readDigest(addedFolder, false)), [true, ['finished', 1, 1, []]]);

        // Stopping before any clip is written, as Quit does.
        const stoppedFolder = join(root, 'stopped'); await fs.mkdir(stoppedFolder);
        await queue.controlQueue('sync', true);
        await sync.submit(await contextReview(stoppedFolder, ids), ids);
        await queue.stop();
        await queue.controlQueue('sync', false);
        digest = await readDigest(stoppedFolder, false);
        assert.deepEqual(summary(digest), [false, ['cancelled', 0, 2, ids]]); assert.ok(digest.export.sessions[0].endedAt);

        // An app that quits partway leaves the folder as it was at that moment, copied here while the second clip is held.
        const partFolder = join(root, 'part'), quitFolder = join(root, 'quit'); await fs.mkdir(partFolder);
        await catalogue.refresh();
        const token = await contextReview(partFolder, ids, 'full');
        let held = new Promise(resolve => { entered = resolve; }); gate = true;
        await sync.submit(token, ids); await held;
        held = new Promise(resolve => { entered = resolve; });
        // Let the first clip through, then hold the second at its source.
        const release = async () => { const next = gate; next(); gate = true; await held; held = new Promise(resolve => { entered = resolve; }); };
        await release(); await release();
        digest = await readDigest(partFolder);
        assert.deepEqual(summary(digest), [false, ['running', 1, 2, [ids[1]]]], 'A partial export says so');
        await fs.cp(partFolder, quitFolder, { recursive: true });
        await queue.cancel([ids[1]], 'sync'); gate = undefined; await idle();
        digest = await readDigest(partFolder);
        assert.deepEqual(summary(digest), [false, ['cancelled', 1, 2, [ids[1]]]]);
        assert.deepEqual(summary(await readDigest(quitFolder)), [false, ['running', 1, 2, [ids[1]]]], 'After a quit it never says finished');
        await exportTo(quitFolder, [ids[0]], 'full');
        digest = await readDigest(quitFolder);
        assert.deepEqual(summary(digest), [false, ['cancelled', 1, 2, [ids[1]]], ['finished', 1, 1, []]], 'A later export of other clips does not hide the missing one');
        assert.equal(digest.export.sessions[0].endedAt, null, 'When the app quit is not known');
        await exportTo(quitFolder, [ids[1]], 'full');
        assert.deepEqual(summary(await readDigest(quitFolder)), [true, ['finished', 1, 1, []]]);

        // An export submitted while a clip is copying into the same folder changes the digest under that clip without failing it.
        held = new Promise(resolve => { entered = resolve; });
        await sync.submit(await contextReview(partFolder, [ids[1]], 'full').then(value => { gate = true; return value; }), [ids[1]]); await held;
        await sync.submit(await contextReview(partFolder, [ids[0]], 'full'), [ids[0]]);
        assert.equal((await readDigest(partFolder)).export.sessions.filter(session => session.status === 'running').length, 2);
        gate(); await idle(); await noErrors();
        digest = await readDigest(partFolder);
        assert.deepEqual(summary(digest), [true, ['finished', 1, 1, []]]);
        assert.deepEqual(Object.keys(digest.clips).sort(), [...ids].sort());
        for (const [name, bytes] of original) assert.deepEqual(await fs.readFile(join(library, name)), bytes, 'Library remains unchanged');

        console.log('PASS: Context exports write straight into the chosen folder, update older Context/ folders in place, keep clips without media, drop clips whose transcript is gone and never share a folder with full exports. The digest says whether every selected clip was exported.');
    } finally {
        await queue?.close(); await catalogue?.close(); await scanner?.close(); await fs.rm(root, { recursive: true, force: true });
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
