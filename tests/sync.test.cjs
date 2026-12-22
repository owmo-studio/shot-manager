// Synthetic flat Libraries and disposable destinations only; never user settings.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { readExportedDigest } = require('./digest.cjs');
const { join, resolve } = require('node:path');
const execute = require('node:util').promisify(require('node:child_process').execFile);
const parseCSV = async path => JSON.parse((await execute('python3',['-c','import csv,json,sys; print(json.dumps(list(csv.DictReader(open(sys.argv[1], newline="", encoding="utf-8")))))',path])).stdout);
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
            // Transcripts made by whisper.cpp before 0.15 stay exportable.
            if (id === ids[0]) Object.assign(result, { recipe: 'small.en-dtw-v1', model: 'c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d', outcome: 'speech', executableSha256: 'a'.repeat(64),
                recognition: { transcription: [{ text: 'Hello', tokens: [{ text: ' Hello', t_dtw: 1 }] }] } });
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
        const metadataFile=join(destination,'Media','Metadata','resolve-import.csv'), digestFile=join(destination,'Context','digest.json');
        const readDigest = async (folder = destination) => readExportedDigest(folder);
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
        const choice = await sync.choose(destination);
        const review = selected => sync.preview(selected, choice.token);
        const submit = async selected => { const r = await review(selected); return sync.submit(r.token, selected); };
        const idle = () => until(async () => !(await queue.status()).active);
        const blankShot = (await catalogue.refresh()).shots.find(shot => shot.id === ids[1]);
        assert.equal(blankShot.transcriptState, 'empty');
        assert.equal(blankShot.mediaReadiness.state, 'filled');
        await catalogue.update([ids[1]], { field: 'notes', operation: 'set', value: 'Pending' });
        let r = await review(ids);
        assert.equal(r.clips[0].outputFilename, `Media/${ids[0]}.mp4`);
        assert.match(r.clips[1].issue, /Commit or Revert/);
        await assert.rejects(sync.submit(r.token, ids), /Exclude/);
        assert.equal((await fs.readdir(destination)).length, 0, 'Rejected selection queues nothing');
        await sync.submit(r.token, [ids[0]]); await idle();
        assert.deepEqual((await queue.status()).tasks.sync, { completed: 1, total: 1, percent: 100 }, 'Completed Export progress is retained until the next work session');
        assert.deepEqual((await fs.readdir(destination)).sort(), ['Context', 'Media'], 'Agent files and usable media have their own folders');
        assert.deepEqual(await fs.readdir(join(destination,'Context','Frames',ids[0])), ['000000000.jpg', 'thumb.jpg'], 'One frame per visual description and the thumbnail');
        assert.deepEqual(await fs.readFile(join(destination,'Context','Frames',ids[0],'thumb.jpg')), original.get(`${ids[0]}.thumb.jpg`));
        assert.deepEqual((await fs.readFile(join(destination,'Context','Frames',ids[0],'000000000.jpg'))).subarray(0, 2), Buffer.from([255, 216]), 'Frames are JPEG images');
        assert.deepEqual((await fs.readdir(join(destination,'Context'))).sort(), ['Frames', 'Takes', 'Transcripts', 'Visual', 'digest.json']);
        assert.deepEqual((await fs.readdir(join(destination,'Media'))).sort(), [`${ids[0]}.mp4`, 'Metadata', 'Proxy', 'Subtitles'].sort());
        assert.deepEqual(await fs.readFile(join(destination,'Media',`${ids[0]}.mp4`)),original.get(`${ids[0]}.source.mp4`));
        assert.deepEqual(await fs.readFile(join(destination,'Media','Proxy',`${ids[0]}.mov`)),original.get(`${ids[0]}.proxy.mov`));
        assert.deepEqual(await fs.readFile(join(destination,'Context','Transcripts',`${ids[0]}.json`)),original.get(`${ids[0]}.transcript.json`),'The full transcript is copied unchanged');
        let digest = await readDigest();
        assert.equal(digest.schemaVersion, 6);
        assert.deepEqual(Object.keys(digest.clips), [ids[0]], 'Clips are keyed by fingerprint');
        const exported = digest.clips[ids[0]];
        const take = digest.takes[exported.take];
        assert.equal(exported.take, `//#${ids[0].slice(0, 8)}/`, 'A clip without a Shot forms a take of its own');
        assert.deepEqual(Object.keys(take.angles), ['unassigned']); assert.equal(take.primary, ids[0]); assert.deepEqual(take.keyAudio, { dialogue: [], music: [] });
        assert.deepEqual(take.dialogue, { unassigned: [{ startMs: 10, endMs: 100, text: 'Hello', startTimecode: '00:00:59;29', endTimecode: '00:01:00;04' }] }, 'Dialogue is listed once per take, in sentences, with source timecode');
        assert.equal('visual' in take, false, 'Visual spans stay out of the digest');
        const spanFile = JSON.parse(await fs.readFile(join(destination, exported.paths.visual), 'utf8'));
        assert.deepEqual(spanFile.spans.map(span => [span.startMs, span.endMs, span.frameMs, span.description, span.shotType, span.frame, span.startTimecode]), [[0, 1000, 0, detailFrame.description, detailFrame.shotType, `Context/Frames/${ids[0]}/000000000.jpg`, '00:00:59;29']], 'A visual span runs to the clip end and links its frame');
        assert.match(take.warnings.join('\n'), /No clip in this take has a Scene/);
        assert.deepEqual(exported.attributes.tags, []);
        // Role is never inferred: a clip nobody gave a Role stays unassigned, however much of it is speech.
        assert.equal(exported.attributes.role, null, 'Role stays empty until someone sets it'); assert.equal('roleSource' in exported.attributes, false);
        assert.equal(take.role, null); assert.equal(take.angles.unassigned.role, null);
        assert.deepEqual(digest.roles, { 'a-roll': 0, 'b-roll': 0, cutaway: 0, establishing: 0, transition: 0, unassigned: 1 }); assert.match(digest.conventions.roles, /a-roll \(A — Narrative\) carries the story/); assert.equal(digest.roleLegend.cutaway.letter, 'C');
        assert.equal(exported.time.startTimecode, '00:00:59;29'); assert.equal(exported.time.dropFrame, true);
        assert.deepEqual(exported.paths, { media: `Media/${ids[0]}.mp4`, proxy: `Media/Proxy/${ids[0]}.mov`, subtitles: `Media/Subtitles/${ids[0]}.srt`, transcript: `Context/Transcripts/${ids[0]}.json`, thumbnail: `Context/Frames/${ids[0]}/thumb.jpg`, visual: `Context/Visual/${ids[0]}.json` });
        for (const path of Object.values(exported.paths).filter(Boolean)) assert.ok((await fs.stat(join(destination, path))).isFile(), 'Every digest path resolves inside the export folder');
        assert.equal(JSON.stringify(digest).includes('findings'), false, 'Tag-selection internals stay in the Library');
        const subtitleFile = join(destination, 'Media', 'Subtitles', ids[0] + '.srt');
        assert.match(await fs.readFile(subtitleFile, 'utf8'), /00:01:00,037 --> 00:01:00,127\nHello/);
        let rows=await parseCSV(metadataFile);
        assert.equal(rows.length,1);assert.equal(rows[0]['File Name'],`${ids[0]}.mp4`);assert.equal(rows[0]['Clip Directory'],join(destination,'Media'));
        assert.equal(rows[0]['Clip Name'], `Camera-${ids[0][0]}`, 'Resolve has a readable clip name even with blank metadata');
        for(const field of ['Brand','Production','Scene','Rank','Notes','Tags']) assert.equal(rows[0][field],'','Optional metadata stays blank');
        assert.equal(rows[0]['Start TC'], '00:00:59;29');
        assert.equal(rows[0]['End TC'], '00:01:00;04');
        const firstManifest=await fs.readFile(metadataFile);
        r = await review([ids[0]]); assert.equal(r.clips[0].mode, 'replace');
        const destinationFile = join(destination, 'Media', `${ids[0]}.mp4`);
        const librarySource = join(library, `${ids[0]}.source.mp4`);
        const before = await fs.stat(destinationFile);
        await sync.submit(r.token, [ids[0]]); await idle();
        assert.equal((await fs.stat(destinationFile)).ino, before.ino, 'An unchanged file is not copied again');
        assert.deepEqual([...await fs.readdir(join(destination,'Context')), ...await fs.readdir(join(destination,'Media','Metadata'))].sort(),['Frames','Takes','Transcripts','Visual','digest.json','resolve-import.csv'],'Repeated exports keep one CSV and one digest');
        assert.deepEqual(await fs.readFile(metadataFile),firstManifest,'Re-export updates the same row without duplicates');
        assert.deepEqual(Object.keys((await readDigest()).clips), [ids[0]], 'Re-export never duplicates a digest clip');
        r = await review([ids[0]]);
        await fs.writeFile(destinationFile, 'Changed after review');
        await assert.rejects(sync.submit(r.token, [ids[0]]), /Destination files changed/);
        await fs.copyFile(librarySource, destinationFile);
        await submit([ids[0]]); await idle();
        r = await review([ids[0]]);
        await catalogue.update([ids[0]], { field: 'scene', operation: 'set', value: 'After review' });
        await assert.rejects(sync.submit(r.token, [ids[0]]), /Shots changed/);
        await catalogue.update([ids[0]], { field: 'scene', operation: 'set', value: '' });
        await catalogue.update([ids[1]], { field: 'notes', operation: 'set', value: '' });
        await queue.controlQueue('commit', true);
        await queue.controlQueue('sync', true);
        await catalogue.update([ids[1]], { field: 'notes', operation: 'set', value: 'Pending mixed Stop' });
        const pendingCommit = await catalogue.preview([ids[1]]);
        await catalogue.submit(pendingCommit.token, [ids[1]]);
        await submit([ids[0]]);
        await queue.cancel([ids[0]], 'library', new Set([ids[0]]));
        assert.equal(scanner.workKind(ids[0]), 'sync', 'A confirmation for a Commit cannot cancel a subsequent Export');
        await queue.cancel(ids, 'library', new Set([ids[1]]));
        assert.ok((await catalogue.snapshot()).shots.every(shot => shot.editable), 'Stop unlocks both reviewed lanes');
        assert.equal((await queue.status()).active, false);
        await queue.controlQueue('commit', false);
        await queue.controlQueue('sync', false);
        await catalogue.update([ids[1]], { field: 'notes', operation: 'set', value: '' });
        const dangerous = await sync.choose(library);
        await assert.rejects(sync.preview([ids[0]], dangerous.token), /outside the Library/);
        await fs.unlink(destinationFile); await fs.symlink(librarySource, destinationFile);
        r = await review([ids[0]]); assert.match(r.clips[0].issue, /regular file/);
        await fs.unlink(destinationFile); await fs.link(librarySource, destinationFile);
        r = await review([ids[0]]); assert.match(r.clips[0].issue, /linked file|aliases/);
        await fs.unlink(destinationFile);
        await fs.copyFile(librarySource, destinationFile);
        const savedProxy = join(root, 'saved-proxy'); await fs.rename(join(library, `${ids[1]}.proxy.mov`), savedProxy);
        r = await review(ids); assert.equal(r.clips[1].issue, undefined); assert.equal(r.clips[1].waiting, true);
        await fs.rename(savedProxy, join(library, `${ids[1]}.proxy.mov`));
        r = await review([ids[0]]); await queue.stop();
        await assert.rejects(sync.submit(r.token, [ids[0]]), /Review Export again/);
        let started; const active = new Promise(resolve => { started = resolve; }); gate = true; entered = started;
        await submit([ids[0]]); await active;
        let status = await queue.status(); assert.equal(status.tasks.syncsRemaining, 1); assert.equal(status.tasks.transfersRemaining, 0);
        assert.deepEqual(status.tasks.sync, { completed: 0, total: 1, percent: 1 }, 'A running Export shows that it has started');
        let view = await catalogue.snapshot(); assert.equal(view.shots.find(s => s.id === ids[0]).workKind, 'sync'); assert.equal(view.shots.find(s => s.id === ids[0]).editable, false);
        await submit([ids[1]]); assert.equal((await queue.status()).tasks.syncsRemaining, 2, 'Append preserves running Export');
        assert.equal((await queue.status()).tasks.sync.total, 2, 'Appending grows Export progress without counting Commits');
        await queue.cancel([ids[0]], 'commit');
        assert.equal((await queue.status()).exportCurrent.id, ids[0], 'Import Stop cannot cancel a Library Export');
        await queue.cancel([ids[0]], 'sync'); gate = undefined; await idle();
        assert.equal(aborts, 1); assert.equal((await catalogue.snapshot()).shots.find(s => s.id === ids[0]).editable, true);
        assert.ok(await fs.stat(join(destination, 'Media', `${ids[1]}.mp4`)), 'Unrelated appended clip completes');
        const blankSrt = join(destination,'Media','Subtitles',ids[1]+'.srt');
        await assert.rejects(fs.stat(blankSrt), {code:'ENOENT'});
        const oldSrt = '1\n00:00:00,010 --> 00:00:00,100\n[BLANK_AUDIO]\n';
        await fs.writeFile(blankSrt,oldSrt);
        const errorsBefore = (await queue.status()).errors.length;
        await submit([ids[1]]); await idle();
        assert.equal((await queue.status()).errors.length,errorsBefore);
        assert.equal(await fs.readFile(blankSrt,'utf8'),oldSrt,'Re-export skips an existing subtitle');
        const emptyName = ids[1] + '.transcript.json';
        const noAudio = loaded.exports.emptyTranscript(ids[1], 100);
        const noWords = {...noAudio, recognizerVersion:'whisperx 3.8.6', recognition:{engine:'whisperx', version:'3.8.6', segments:[]}};
        for (const result of [noAudio, noWords]) {
            await fs.writeFile(join(library, emptyName), JSON.stringify(result));
            const manifestBefore = await fs.stat(metadataFile);
            await submit([ids[1]]); await idle();
            assert.equal((await queue.status()).errors.length, errorsBefore);
            assert.notEqual((await fs.stat(metadataFile)).ino, manifestBefore.ino, 'Re-export publishes its CSV');
            assert.equal(await fs.readFile(blankSrt, 'utf8'), oldSrt, 'A no-transcript result preserves existing subtitles');
        }
        await fs.writeFile(join(library, emptyName), original.get(emptyName));
        const metadataBeforeStop=await fs.readFile(metadataFile);
        let globalStarted; const globalActive = new Promise(resolve => { globalStarted = resolve; }); gate = true; entered = globalStarted;
        await submit(ids); await globalActive; await queue.stop(); gate = undefined; await idle();
        assert.equal(aborts, 2, 'Toolbar Stop aborts the active Export');
        assert.deepEqual(await fs.readFile(metadataFile),metadataBeforeStop,'Cancelled exports leave the CSV unchanged');
        assert.ok((await catalogue.snapshot()).shots.every(s => s.editable), 'Toolbar Stop unlocks queued and active exports');
        const rowsBeforeFailure=await parseCSV(metadataFile);
        r = await review(ids); fail = true; await sync.submit(r.token, ids); await idle();
        rows=await parseCSV(metadataFile);
        assert.equal(rows.length,rowsBeforeFailure.length,'Re-exports preserve previously exported filenames without duplicates');
        assert.ok(rows.some(row=>row['File Name']===`${ids[1]}.mp4`),'Appended exports add their rows');
        assert.deepEqual(rows.find(row=>row['File Name']===r.clips[0].outputFilename),rowsBeforeFailure.find(row=>row['File Name']===r.clips[0].outputFilename),'A failed re-export keeps its previously completed row');
        status = await queue.status(); assert.equal(status.errors.at(-1).kind, 'sync'); assert.match(status.errors.at(-1).message, /Synthetic transfer failure/);
        assert.ok((await catalogue.snapshot()).shots.every(s => s.editable && !s.ingestState), 'Failures unlock; exports do not create Commit state');
        // Subfolder replacement and symlinks must not redirect writes.
        r = await review([ids[0]]);
        await fs.rename(join(destination,'Media','Proxy'),join(destination,'Media','Proxy-saved'));await fs.mkdir(join(destination,'Media','Proxy'));
        await assert.rejects(sync.submit(r.token,[ids[0]]),/Export folder changed/);
        await fs.rmdir(join(destination,'Media','Proxy'));await fs.rename(join(destination,'Media','Proxy-saved'),join(destination,'Media','Proxy'));
        const outside=join(root,'outside');await fs.mkdir(outside);
        const savedCSV=join(root,'saved.csv');await fs.rename(metadataFile,savedCSV);
        const outsideCSV=join(outside,'external.csv');await fs.copyFile(savedCSV,outsideCSV);
        const outsideBytes=await fs.readFile(outsideCSV);
        await fs.symlink(outsideCSV,metadataFile);await assert.rejects(review([ids[0]]),/regular file/);
        await fs.unlink(metadataFile);await fs.link(outsideCSV,metadataFile);await assert.rejects(review([ids[0]]),/linked file/);
        await fs.unlink(metadataFile);await fs.rename(savedCSV,metadataFile);
        assert.deepEqual(await fs.readFile(outsideCSV),outsideBytes,'CSV aliases cannot modify outside files');
        const validCSV=await fs.readFile(metadataFile);
        for(const invalid of ['not our columns\nanything\n',validCSV.toString().split('\r\n')[0]+'\r\n"unterminated']) {
            await fs.writeFile(metadataFile,invalid);await assert.rejects(review([ids[0]]),/CSV is invalid/);
            assert.equal(await fs.readFile(metadataFile,'utf8'),invalid,'Malformed CSV is preserved');
        }
        await fs.writeFile(metadataFile,validCSV);
        await fs.unlink(outsideCSV);
        // Files from an older export layout are left untouched and are no longer inputs.
        await fs.mkdir(join(destination,'Metadata'));
        const legacyCSV=join(destination,'Metadata','old.csv');await fs.writeFile(legacyCSV,'old dated CSV');
        const legacyBase = `Camera-${ids[0][0]}__${ids[0].slice(0,8)}`;
        const legacyPath=join(destination,'Metadata',`${legacyBase}.metadata.json`);
        await fs.writeFile(legacyPath,'{broken');
        const legacySource = join(destination, `${ids[0]}.mp4`);
        await fs.mkdir(join(destination, 'Proxy')); await fs.mkdir(join(destination, 'Insights'));
        const legacyProxy = join(destination, 'Proxy', `${ids[0]}.mov`);
        const legacyInsights = join(destination, 'Insights', `${ids[0]}.json`); await fs.writeFile(legacyInsights, '{broken');
        const legacyCSVFile = join(destination, '_metadata.csv'); await fs.writeFile(legacyCSVFile, 'old flat CSV');
        const legacyRow = firstManifest.toString().split('\r\n')[1].replace(`${ids[0]}.mp4,`, `${legacyBase}.mp4,`);
        await fs.copyFile(librarySource, legacySource);
        await fs.copyFile(join(library, `${ids[0]}.proxy.mov`), legacyProxy);
        await fs.appendFile(metadataFile, `${legacyRow}\r\n`);
        const previousExports = await parseCSV(metadataFile);
        r=await review([ids[0]]);assert.equal(r.clips[0].issue,undefined);
        await fs.mkdir(join(destination,'Manifest'));await fs.writeFile(join(destination,'Manifest','old.csv'),'old');
        await sync.submit(r.token,[ids[0]]);await idle();
        assert.equal(await fs.readFile(legacyPath,'utf8'),'{broken');
        assert.deepEqual(await fs.readdir(join(destination,'Manifest')),['old.csv']);
        assert.equal(await fs.readFile(legacyCSV,'utf8'),'old dated CSV');
        assert.deepEqual(await fs.readFile(legacySource), original.get(`${ids[0]}.source.mp4`));
        assert.deepEqual(await fs.readFile(legacyProxy), original.get(`${ids[0]}.proxy.mov`));
        assert.equal(await fs.readFile(legacyInsights, 'utf8'), '{broken');
        assert.equal(await fs.readFile(legacyCSVFile, 'utf8'), 'old flat CSV');
        assert.deepEqual(await parseCSV(metadataFile), previousExports, 'Re-export preserves rows for previously exported names');
        // A subfolder redirected during the copy must also block subsequent publication.
        let redirectedStarted; const redirectedActive=new Promise(resolve=>{redirectedStarted=resolve;});gate=true;entered=redirectedStarted;
        await submit([ids[0]]);await redirectedActive;
        await fs.rename(join(destination,'Media','Proxy'),join(destination,'Media','Proxy-saved'));await fs.symlink(outside,join(destination,'Media','Proxy'));
        gate();await idle();
        assert.match((await queue.status()).errors.at(-1).message,/real directories/);
        assert.deepEqual(await fs.readdir(outside),[],'Transfer never follows a newly redirected export directory');
        await fs.unlink(join(destination,'Media','Proxy'));await fs.rename(join(destination,'Media','Proxy-saved'),join(destination,'Media','Proxy'));
        // Formatting preserves multiline/quoted values and source format, including blank fields.
        const full=validateLibraryMetadata(JSON.parse(original.get(`${ids[0]}.metadata.json`)),ids[0]);
        Object.assign(full,{brand:'STUDIO',series:'Synth "Diaries"',keyAudio:'music',production:'Studio, \"Tour\"',scene:'Synthesizer pan',sequence: 'Setup', take: 2, shot:'TH01-T02',camera:'A',rank:'preferred',role:'b-roll',notes:'First line\nSecond \"quoted\" line',tags:['synth']});
        const formatted=resolveFormatter.clip(full,'mov');assert.equal(formatted.source,`Media/${ids[0]}.mov`);
        const csvFixture=join(root,'format.csv'),csvText=resolveFormatter.manifest([formatted],destination);
        assert.ok(csvText.startsWith('File Name,Clip Directory,Clip Name,'),'Resolve matching headers are plain text');
        assert.ok(csvText.split('\r\n')[1].startsWith(`${ids[0]}.mov,${join(destination,'Media')},`),'Resolve matching filenames are not unnecessarily quoted');
        await fs.writeFile(csvFixture,csvText);await fs.writeFile(join(root,'current.csv'),csvText);
        const csvHeaders=csvText.split('\r\n')[0].split(',');
        assert.deepEqual(csvHeaders.slice(3),['Start TC','End TC','Brand','Series','Production','Scene','Sequence','Shot','Take','Camera','Key audio','Rank','Role','Notes','Tags'],'Headers use the Shot Manager field labels');
        const csvRow=(await parseCSV(csvFixture))[0];assert.equal(csvRow.Scene,full.scene);assert.equal(csvRow.Notes,full.notes);assert.equal(csvRow.Tags,'synth');assert.equal(csvRow.Role,'B — Illustrative');assert.equal(csvRow.Series,full.series);assert.equal(csvRow['Key audio'],'Music');assert.equal(resolveFormatter.clip({...full,keyAudio:'dialogue'},'mov').fields['Key audio'],'Dialogue');assert.equal(csvRow.Brand,full.brand);assert.equal(csvRow.Production,full.production);assert.equal(csvRow.Take,'2');assert.equal(csvRow.Sequence,'Setup');assert.equal(csvRow.Shot,full.shot);assert.equal(csvRow.Camera,full.camera);assert.equal(csvRow.Rank,full.rank);
        assert.equal(csvRow['Clip Name'], [full.brand, full.production, full.scene, full.camera, `Camera-${ids[0][0]}`].join(' · '));
        for (const [start, rate, frames, end] of [
            ['00:09:59;29', 30000/1001, 1, '00:10:00;00'],
            ['00:00:59;59', 60000/1001, 1, '00:01:00;04'],
            ['23:59:59;29', 30000/1001, 1, '00:00:00;00'],
            ['23:59:59:23', 24000/1001, 2, '00:00:00:01'],
        ]) assert.deepEqual(resolveTimecodeFields(start,rate,frames), {'Start TC':start,'End TC':end});
        assert.deepEqual(resolveTimecodeFields('00:01:00;01',30000/1001,3),{});
        const other=resolveFormatter.clip(validateLibraryMetadata(JSON.parse(original.get(`${ids[1]}.metadata.json`)),ids[1]),'mp4');
        // The format shipped before timecode matching used Resolve's built-in field names. Rows in it
        // carry over by column name, so every pre-existing field survives the merge.
        const {stdout: legacyManifest} = await execute('python3', ['-c', [
            'import csv, sys',
            'rows = csv.DictReader(open(sys.argv[1], newline="", encoding="utf-8"))',
            'fields = ["File Name", "Clip Directory", "Clip Name", "Description", "Scene", "Camera #", "Good Take", "Comments", "Keywords", "Identity", "Project", "Sequence", "Shot", "Take", "Camera", "Rank"]',
            'writer = csv.DictWriter(sys.stdout, fields, extrasaction="ignore")',
            'writer.writeheader()',
            'for row in rows: writer.writerow({**row, "Description": row["Scene"], "Scene": "", "Camera #": "", "Good Take": "", "Comments": row["Notes"], "Keywords": row["Tags"], "Identity": row["Brand"], "Project": row["Production"]})',
        ].join('\n'), csvFixture]);
        const combined=resolveFormatter.manifest([other],destination,legacyManifest);
        await fs.writeFile(csvFixture,combined);const cumulative=await parseCSV(csvFixture);
        assert.equal(cumulative.length,2);assert.deepEqual(cumulative[0],{...csvRow,Role:'',Series:'','Key audio':''},'Unrelated quoted/multiline rows survive merging; the old layout had no Role column');
        // A 0.21 export has every other column. Its rows keep their values, and the two new columns are blank.
        const {stdout: manifest021} = await execute('python3', ['-c', [
            'import csv, sys',
            'rows = csv.DictReader(open(sys.argv[1], newline="", encoding="utf-8"))',
            'fields = [name for name in rows.fieldnames if name not in ("Series", "Key audio")]',
            'writer = csv.DictWriter(sys.stdout, fields, extrasaction="ignore")',
            'writer.writeheader()',
            'for row in rows: writer.writerow(row)',
        ].join('\n'), join(root,'current.csv')]);
        await fs.writeFile(join(root,'merged-021.csv'),resolveFormatter.manifest([other],destination,manifest021));
        const merged021=await parseCSV(join(root,'merged-021.csv'));
        assert.deepEqual(merged021[0],{...csvRow,Series:'','Key audio':''},'A 0.21 export keeps its rows');assert.equal(merged021.length,2);
        // So does a 0.17 export, whose Brand and Production columns were Identity and Project.
        const manifest017 = manifest021.replace(',Brand,Production,', ',Identity,Project,'); assert.notEqual(manifest017, manifest021);
        await fs.writeFile(join(root,'merged-017.csv'),resolveFormatter.manifest([other],destination,manifest017));
        assert.deepEqual((await parseCSV(join(root,'merged-017.csv')))[0],{...csvRow,Series:'','Key audio':''},'A 0.17 export keeps its rows');
        const updated={...formatted,fields:{...formatted.fields,Notes:'Updated, "quoted"\nnotes',Rank:''}};
        await fs.writeFile(csvFixture,resolveFormatter.manifest([updated],destination,combined));
        const changedRows=await parseCSV(csvFixture);assert.equal(changedRows.length,2);
        assert.equal(changedRows[0].Notes,updated.fields.Notes);assert.equal(changedRows[0].Rank,'','Blank fields clear previous values');
        assert.deepEqual(changedRows[1],cumulative[1],'Updating a filename keeps other rows');
        full.rank='fallback';assert.equal(resolveFormatter.clip(full,'mov').fields.Rank,'fallback');
        const renamed = resolveFormatter.clip({ ...full, originalFilename: 'Renamed clip.MOV' }, 'mov');
        assert.equal(renamed.source, formatted.source);
        assert.equal(renamed.proxy, `Media/Proxy/${ids[0]}.mov`);
        assert.ok(renamed.fields['Clip Name'].endsWith(' · Renamed clip'));
        assert.throws(()=>exportPath(destination,'../outside'));assert.throws(()=>exportPath(destination,'/absolute'));
        // Existing media identifies its owner without an app metadata sidecar.
        const proxyFile = join(destination, 'Media', 'Proxy', `${ids[0]}.mov`);
        const filesBeforeConflict = (await fs.readdir(destination)).sort();
        const csvBeforeConflict = await fs.readFile(metadataFile);
        await fs.writeFile(destinationFile, 'another clip');r=await review([ids[0]]);
        assert.match(r.clips[0].issue, /filename is already used/);
        await assert.rejects(sync.submit(r.token, [ids[0]]), /Exclude/);
        assert.equal(await fs.readFile(destinationFile,'utf8'),'another clip','A different owner is not overwritten');
        assert.deepEqual((await fs.readdir(destination)).sort(), filesBeforeConflict);
        await fs.unlink(destinationFile);
        r = await review([ids[0]]);
        assert.match(r.clips[0].issue, /(proxy|transcript|Insights) already exists without its source/);
        await assert.rejects(sync.submit(r.token, [ids[0]]), /Exclude/);
        assert.deepEqual(await fs.readFile(proxyFile), original.get(`${ids[0]}.proxy.mov`));
        assert.deepEqual(await fs.readFile(metadataFile), csvBeforeConflict);
        await fs.copyFile(librarySource, destinationFile);
        // Reproduce the SMB client's post-read ctime change after each transfer.
        // Both media files already exist on retry when subtitle publication previously failed.
        const smbDestination = join(root, 'smb-export');
        await fs.mkdir(join(smbDestination,'Media','Proxy'), {recursive:true});
        await fs.copyFile(librarySource, join(smbDestination,'Media',ids[0]+'.mp4'));
        const libraryProxy = join(library, ids[0]+'.proxy.mov');
        await fs.copyFile(libraryProxy, join(smbDestination,'Media','Proxy',ids[0]+'.mov'));
        const smb = new LibrarySync(catalogue, scanner, queue, async () => ({...await inspect(), mount:'fixture:/share:smbfs'}),
            async (from, ...args) => {
                await copyForExport(from, ...args);
                const mode = (await fs.stat(from)).mode & 0o777;
                await fs.chmod(from, mode ^ 0o100);
                await fs.chmod(from, mode);
            });
        const smbChoice = await smb.choose(smbDestination);
        const smbReview = () => smb.preview([ids[0]], smbChoice.token);
        const retry = await smbReview();
        assert.equal(retry.clips[0].mode, 'replace');
        await smb.submit(retry.token,[ids[0]]);
        await idle();
        assert.equal((await parseCSV(join(smbDestination,'Media','Metadata','resolve-import.csv'))).length,1);
        assert.match(await fs.readFile(join(smbDestination,'Media','Subtitles',ids[0]+'.srt'),'utf8'), /Hello/);
        // A name lookup can carry attributes from the previous proxy generation.
        // Make just that lookup stale during review, then export the unchanged current file.
        const cachedAttributes = await fs.lstat(libraryProxy, {bigint:true});
        const lstat = fs.lstat;
        let afterPublication;
        try {
            fs.lstat = async (file, options) => {
                if (file !== libraryProxy || !options?.bigint) return lstat(file, options);
                const stale = Object.create(cachedAttributes);
                stale.mtimeNs = cachedAttributes.mtimeNs - 2_000_000_000n;
                return stale;
            };
            afterPublication = await smbReview();
            assert.equal(afterPublication.clips[0].mode, 'replace');
            assert.equal(afterPublication.clips[0].issue, undefined);
        } finally { fs.lstat = lstat; }
        await smb.submit(afterPublication.token,[ids[0]]);
        await idle();
        assert.ok(!(await queue.status()).errors.some(item => item.id === ids[0] && item.kind === 'sync'));
        const reviewedProxy = await smbReview();
        const replacedProxy = join(root,'previous-proxy');
        await fs.rename(libraryProxy,replacedProxy);
        await assert.rejects(smb.submit(reviewedProxy.token,[ids[0]]), /Library proxy is no longer present/);
        await fs.copyFile(replacedProxy,libraryProxy);
        await assert.rejects(smb.submit(reviewedProxy.token,[ids[0]]), /Library proxy changed \(.*file ID/);
        await fs.rename(replacedProxy,libraryProxy);
        const reviewedContent = await smbReview();
        const proxyTime = (await fs.stat(libraryProxy)).mtime;
        await fs.utimes(libraryProxy, proxyTime, new Date(proxyTime.getTime() + 2000));
        await assert.rejects(smb.submit(reviewedContent.token,[ids[0]]), /Library proxy changed \(.*modification time/);
        await fs.utimes(libraryProxy, proxyTime, proxyTime);
        require('./insights-fixture.cjs').completeAnalysis(library,ids[0]);
        for (const changed of [false, true]) {
            const pausedDestination = join(root, changed ? 'pause-conflict' : 'pause-resume');
            await fs.mkdir(pausedDestination);
            const { token } = await sync.choose(pausedDestination);
            const pausedReview = await sync.preview([ids[0]], token);
            const proxyStarted = new Promise(resolve => { entered = resolve; });
            gate = true; holdProxy = true;
            await sync.submit(pausedReview.token, [ids[0]]); await proxyStarted;
            await queue.controlQueue('sync', true);
            gate = undefined; holdProxy = false;
            const source = join(pausedDestination, 'Media', `${ids[0]}.mp4`);
            const csv = join(pausedDestination, 'Media', 'Metadata', 'resolve-import.csv');
            assert.deepEqual(await fs.readFile(source), original.get(`${ids[0]}.source.mp4`));
            await assert.rejects(fs.stat(csv), { code: 'ENOENT' });
            if (changed) await fs.writeFile(source, 'External destination edit');
            await queue.controlQueue('sync', false);
            await idle();
            if (changed) {
                assert.match((await queue.status()).errors.at(-1).message, /Destination files changed/);
                assert.equal(await fs.readFile(source, 'utf8'), 'External destination edit');
                await assert.rejects(fs.stat(csv), { code: 'ENOENT' });
            } else {
                assert.equal((await parseCSV(csv)).length, 1, 'Resume publishes CSV after the remaining media');
            }
        }
        // Exercise both forms of unresolved source timing, including an already completed transcript.
        for (const scenario of ['unreadable', 'conflict', 'absent', 'vfr-untagged', 'vfr-timecode', 'vfr-clockless']) {
            const variable = scenario.startsWith('vfr-');
            const extension = scenario === 'absent' || variable ? 'mov' : 'mkv';
            const movie = join(root, scenario + '.' + extension);
            const tags = scenario === 'unreadable' ? ['-metadata','timecode=unreadable'] : scenario === 'conflict'
                ? ['-metadata','timecode=01:00:00:00','-metadata:s:v:0','timecode=02:00:00:00']
                : scenario === 'vfr-timecode' ? ['-timecode','01:00:00:00']
                : scenario === 'vfr-clockless' ? ['-metadata','timecode=02:00:00:00','-movflags','use_metadata_tags','-write_tmcd','0'] : [];
            await execute('ffmpeg',['-v','error','-f','lavfi','-i','color=s=32x32:r=24:d=1','-f','lavfi','-i',
                'sine=d=1', ...(variable ? ['-vf',"select='lt(t,0.5)+gte(t,0.5)*mod(n,2)'",'-fps_mode','passthrough','-bf','0'] : []),
                '-c:v','libx264','-c:a','pcm_s16le',...tags,movie]);
            const signal = new AbortController().signal;
            const fingerprint = await fingerprints.identify(movie,signal), id = fingerprint.value;
            const source = join(library,id+'.source.'+extension);
            const sidecar = join(library,id+'.transcript.json');
            const shot = { id, durationSeconds:1 };
            await fs.copyFile(movie,source);
            const metadata = JSON.parse(original.get(ids[0]+'.metadata.json'));
            await fs.writeFile(join(library,id+'.metadata.json'),JSON.stringify({...metadata,id,fingerprint,bytes:fingerprint.fileSize,originalFilename:scenario+'.'+extension}));
            await fs.copyFile(join(library,ids[0]+'.thumb.jpg'),join(library,id+'.thumb.jpg'));
            await loaded.exports.encodeProxy(source,join(library,id+'.proxy.mov'),shot,signal,()=>{});
            if (scenario === 'unreadable' || scenario === 'vfr-clockless') {
                await fs.writeFile(sidecar,JSON.stringify(loaded.exports.emptyTranscript(id,1000)));
            } else {
                const speech = JSON.parse(original.get(ids[0]+'.transcript.json'));
                await fs.writeFile(sidecar,JSON.stringify({...speech,fingerprint:id,durationMs:1000}));
            }
            require('./insights-fixture.cjs').completeAnalysis(library,id);
            const bytes = await fs.readFile(sidecar);
            assert.equal((await catalogue.refresh()).shots.find(s=>s.id===id).mediaReadiness.state,'filled');
            await submit([id]); await idle();
            const row = (await parseCSV(metadataFile)).find(row=>row['File Name']===id+'.'+extension);
            const path = join(destination,'Media','Subtitles',id+'.srt');
            if (scenario === 'absent' || scenario === 'vfr-untagged') {
                assert.equal(row['Start TC'],variable ? '' : '00:00:00:00');
                assert.match(await fs.readFile(path,'utf8'),/00:00:00,010 --> 00:00:00,410/);
            } else if (scenario === 'vfr-timecode') {
                assert.equal(row['Start TC'],'01:00:00:00');
                assert.equal(row['End TC'],'01:00:01:00');
                assert.match(await fs.readFile(path,'utf8'),/01:00:00,010 --> 01:00:00,410/);
            } else {
                assert.equal(row['Start TC'],''); assert.equal(row['End TC'],'');
                await assert.rejects(fs.stat(path),{code:'ENOENT'});
            }
            assert.deepEqual(await fs.readFile(sidecar),bytes);
        }
        // This catalogue has no background scan. Its only new evidence comes
        // from the waiting Export observing this simulated peer's publications.
        const remoteId = ids[0];
        const card = async () => (await catalogue.snapshot()).shots.find(shot => shot.id === remoteId);
        const remoteFiles = ['proxy.mov', 'transcript.json'].map(suffix => remoteId + '.' + suffix);
        const remoteClaims = ['processing.json', 'analyzing.json'].map(suffix => join(library, remoteId + '.' + suffix));
        for (const name of remoteFiles) await fs.unlink(join(library, name));
        for (const path of remoteClaims) await fs.writeFile(path, JSON.stringify({
            version:1, requests:{}, claim:{token:require('node:crypto').randomUUID(), until:Date.now()+90000, percent:42}
        }));
        await queue.controlQueue('sync', true);
        await submit([remoteId]);
        await until(async () => (await card()).remoteProxy);
        await catalogue.refresh(true);
        const checkpoint = join(library, remoteFiles[1]);
        await fs.writeFile(checkpoint, original.get(remoteFiles[1]));
        const provisional = await loaded.exports.libraryFileIdentity(checkpoint);
        await fs.writeFile(checkpoint + '.next', original.get(remoteFiles[1]));
        await fs.rename(checkpoint + '.next', checkpoint);
        // Simulate publication between the waiting exporter's stat and its catalogue read.
        await catalogue.observeExportResults(await loaded.exports.inspectLibrary(library), remoteId, null, provisional);
        await until(async () => (await card()).transcriptState === 'speech');
        const halfway = await card();
        assert.equal(halfway.remoteProxy, true);
        assert.equal(halfway.analysisTasks.shot, 'pending');
        assert.equal(halfway.mediaReadiness.state, 'claimed');
        await fs.writeFile(join(library, remoteFiles[0]), original.get(remoteFiles[0]));
        require('./insights-fixture.cjs').completeAnalysis(library,remoteId);
        for (const suffix of ['insights.json','analyzing.json']) {
            const name = remoteId + '.' + suffix;
            original.set(name, await fs.readFile(join(library,name)));
        }
        await until(async () => (await card()).mediaReadiness.state === 'filled');
        const readyCard = await card();
        assert.equal(readyCard.ingestState, 'queued');
        assert.equal(readyCard.remoteProxy, false);
        assert.equal(readyCard.proxyPercent, undefined);
        assert.equal(readyCard.transcriptPercent, undefined);
        gate = true;
        await queue.controlQueue('sync', false);
        await until(() => typeof gate === 'function');
        const exportingCard = await card();
        assert.equal(exportingCard.ingestState, 'processing');
        assert.equal(exportingCard.workKind, 'sync');
        assert.equal(exportingCard.proxyState, 'ready');
        gate(); await idle();
        assert.equal((await card()).mediaReadiness.state, 'filled');
        assert.equal((await card()).ingestState, undefined);
        await fs.unlink(remoteClaims[0]);
        // A failure recorded while an Export waits ends that clip's Export. Healthy work keeps it waiting, and other clips carry on.
        for (const [kind, label, removed, claimFile] of [['analysis', 'Analysis', ['transcript.json', 'insights.json'], remoteClaims[1]],
            ['proxy', 'Proxy', ['proxy.mov', 'transcript.json', 'insights.json', 'analyzing.json'], remoteClaims[0]]]) {
            const record = extra => fs.writeFile(claimFile, JSON.stringify({ version: 1, requests: {}, ...extra }));
            for (const suffix of removed) await fs.rm(join(library, remoteId + '.' + suffix), { force: true });
            await record({ claim: { token: require('node:crypto').randomUUID(), until: Date.now() + 90000, percent: 10 } });
            await catalogue.refresh();
            const before = (await queue.status()).errors.length;
            await submit([remoteId, ids[1]]);
            await until(async () => (await catalogue.snapshot()).shots.find(shot => shot.id === ids[1]).editable);
            await sleep(2500);
            assert.equal((await card()).ingestState, 'queued', `Slow ${kind} keeps the Export waiting`);
            assert.equal((await queue.status()).errors.length, before, 'The other clip exports');
            // The recorded reason can read like an outage, which otherwise keeps an Export waiting.
            await record({ error: 'Synthetic: the volume is unavailable' });
            for (let i = 0; i < 1500 && (await queue.status()).active; i++) await sleep(10);
            const failed = (await queue.status()).errors.at(-1);
            assert.deepEqual([failed.id, failed.kind, failed.message], [remoteId, 'sync', `${label} failed: Synthetic: the volume is unavailable`]);
            await catalogue.refresh();
            assert.equal((await card()).editable, true, 'The failed clip unlocks');
            assert.equal((await card()).mediaReadiness.retryTask, kind, 'Retry stays available');
            assert.ok((await readDigest()).failed.some(item => item.clip === remoteId && item.error === failed.message));
            r = await review([remoteId]); assert.match(r.clips[0].issue, /Synthetic/, 'A failure recorded before the review still refuses the shot');
            for (const suffix of removed) await fs.writeFile(join(library, remoteId + '.' + suffix), original.get(remoteId + '.' + suffix));
            if (kind === 'analysis') await fs.writeFile(claimFile, original.get(remoteId + '.analyzing.json')); else await fs.unlink(claimFile);
            await catalogue.refresh();
            await submit([remoteId]); await idle();
            assert.ok(!(await queue.status()).errors.some(error => error.id === remoteId && error.kind === 'sync'), 'Exporting again clears the error');
            assert.ok(!(await readDigest()).failed.some(item => item.clip === remoteId));
        }
        const largeSource=join(root,'large-source.mp4');await fs.writeFile(largeSource,Buffer.alloc(2*1024*1024,37));
        const largeFingerprint=await fingerprints.identify(largeSource,new AbortController().signal);
        assert.equal(await readExportOwner(largeSource),largeFingerprint.value,'Export ownership uses the same sampled fingerprint for large files');
        // A primary chosen in the Export dialog must still exist, and a Brand must be chosen once any exists.
        const reviewed = async () => (await review([ids[0]])).token;
        await assert.rejects(sync.submit(await reviewed(), [ids[0]], { brand: 'Gone', series: null, production: null }), /Gone is no longer a Brand\. Choose again\./);
        await assert.rejects(sync.submit(await reviewed(), [ids[0]], { brand: null, series: 'Gone', production: null }), /Gone is no longer a Series/);
        await assert.rejects(sync.submit(await reviewed(), [ids[0]], { brand: null, series: null, production: 'Gone' }), /Gone is no longer a Production/);
        await catalogue.update([ids[1]], { field: 'brand', operation: 'add', value: 'Studio' });
        await catalogue.update([ids[1]], { field: 'brand', operation: 'clear', value: '' });
        assert.ok((await catalogue.vocabulary()).brand.includes('Studio'), 'The Brand stays an option after its clip is cleared');
        await assert.rejects(sync.submit(await reviewed(), [ids[0]], { brand: null, series: null, production: null }), /Choose the Brand this export is for/);
        await assert.rejects(sync.submit(await reviewed(), [ids[0]]), /Choose the Brand this export is for/, 'No suggestion can come from clips without a Brand');
        await sync.submit(await reviewed(), [ids[0]], { brand: 'Studio', series: null, production: null }); await idle();
        assert.deepEqual((await readDigest()).primary, { brand: { name: 'Studio', key: 'studio' }, series: null, production: null }, 'The chosen primary is written');
        // The folder can also be replaced while a clip is copying, as a dropped network share leaves an ordinary folder behind.
        let replacedStarted; const replacedActive = new Promise(resolve => { replacedStarted = resolve; }); gate = true; entered = replacedStarted;
        await sync.submit(await reviewed(), [ids[0]], { brand: 'Studio', series: null, production: null }); await replacedActive;
        await fs.rename(destination, `${destination}-dropped`); await fs.mkdir(destination);
        const errorsBeforeReplace = (await queue.status()).errors.length;
        gate(); await idle();
        assert.equal((await queue.status()).errors.length, errorsBeforeReplace + 1, 'The clip is reported as failed');
        assert.deepEqual(await fs.readdir(destination), [], 'Nothing is written to a folder that replaced the destination during a clip');
        await fs.rmdir(destination); await fs.rename(`${destination}-dropped`, destination);
        r = await review([ids[0]]); await fs.rename(destination, `${destination}-offline`); await fs.mkdir(destination);
        await assert.rejects(sync.submit(r.token, [ids[0]]), /destination changed/);
        assert.deepEqual(await fs.readdir(destination), [], 'Changed destination root is never written');
        for (const [name, bytes] of original) assert.deepEqual(await fs.readFile(join(library, name)), bytes, 'Library remains unchanged');
        assert.equal(scanner.snapshot().shots.length, 0, 'Export never adds Import workspace clips');
        console.log('PASS: Fingerprint source/proxy names, Resolve CSV matching and legacy rows, destination conflicts, folder/file guards, exclusions, stale reviews, queue append/cancel/Stop/failure, quick-check reuse, and unchanged Library assets.');
    } finally {
        await queue?.close(); await catalogue?.close(); await scanner?.close(); await fs.rm(root, { recursive: true, force: true });
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
