// Agent digest takes, timecodes, failed clips, and silence markers, from synthetic entries only.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');

(async () => {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'shot-digest-check-')));
    try {
        const entry = join(root, 'fixture.ts');
        await fs.writeFile(entry, ['server/agentDigest.ts', 'server/transcript.ts', 'server/sourceTimecode.ts']
            .map(file => `export * from ${JSON.stringify(join(__dirname, '..', file))};`).join('\n'));
        const { build } = await import('vite');
        const bundle = await build({ configFile: false, logLevel: 'silent', build: { ssr: true, write: false,
            rollupOptions: { input: entry, output: { format: 'cjs' } } } });
        const Module = require('node:module');
        const loaded = new Module(__filename, module); loaded.paths = module.paths;
        loaded._compile(bundle.output.find(item => item.type === 'chunk' && item.isEntry).code, __filename);
        const { digestClip, mergeDigest, parseDigest, recordFailure, dialogueLines, emptyTranscript, offsetTimecode, visualSpans, visualDocument, sameView, digestDocuments, readDigest, recordSession, restateDigest } = loaded.exports;

        const copy = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
        const exportedAt = '2026-12-13T00:00:00Z';
        const metadata = (id, attributes) => ({ id, originalFilename: `${id.slice(0, 4)}.MP4`, recordedAt: '2026-12-07T10:00:00Z', dateSource: 'camera', dateConfidence: 'declared',
            metadata: { device: { manufacturer: 'Sony', model: 'ZV-E10M2' }, frameRate: { nominal: 29.97, rational: '30000/1001', mode: 'constant' }, resolution: { width: 3840, height: 2160 } },
            brand: null, production: 'P', scene: 'Bench', notes: '', tags: [], sequence: '', shot: 'S1', take: null, camera: '', rank: null, ...attributes });
        const insights = { status: 'complete', durationMs: 10000, warnings: [], audio: null, dialogue: { result: { outcome: 'speech' } } };
        const timing = { timecode: '00:00:59;29', timecodeRate: '30000/1001', unresolvedTimecode: false };
        const clip = (id, attributes, at = exportedAt) => digestClip({ metadata: metadata(id, attributes), insights, timing, streams: null,
            paths: { media: `Media/${id}.mp4`, proxy: null, subtitles: null, transcript: null, thumbnail: null }, exportedAt: at, warnings: [] });
        const folder = { present: async () => true, readLines: async () => [], frameFiles: async () => new Set(), dropClip: async () => {} };
        const merge = async (existing, id, entry, content = { lines: [] }, failures = [], at = exportedAt) =>
            copy((await mergeDigest(existing, id, entry, content, at, [], folder, 'full', failures)).digest);
        const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map(letter => letter.repeat(64));

        // Clips without a Camera are takes of their own, even when their recordings overlap.
        const clipsOf = (item, label) => Object.fromEntries(Object.entries(item.takes[label].angles).map(([name, angle]) => [name, angle.clip]));
        let digest = await merge(undefined, a, clip(a, { recordedAt: '2026-12-07T10:00:00Z' }));
        digest = await merge(digest, b, clip(b, { recordedAt: '2026-12-07T10:00:30Z' }));
        digest = await merge(digest, c, clip(c, { recordedAt: '2026-12-07T10:00:35Z' }));
        assert.deepEqual(Object.keys(digest.takes), ['P//S1/', 'P//S1/ (2)', 'P//S1/ (3)']);
        assert.deepEqual(Object.keys(digest.takes).map(label => clipsOf(digest, label)), [{ unassigned: a }, { unassigned: b }, { unassigned: c }]);
        assert.equal(digest.clips[b].take, 'P//S1/ (2)');
        // With a Camera, clips of one Shot and Take are angles however far apart their clocks are.
        digest = await merge(digest, d, clip(d, { shot: 'S2', camera: 'A', recordedAt: '2026-12-07T11:00:00Z' }));
        digest = await merge(digest, e, clip(e, { shot: 'S2', camera: 'B', recordedAt: '2026-12-07T11:30:00Z' }));
        assert.deepEqual(clipsOf(digest, 'P//S2/'), { A: d, B: e });
        // A clip without a Camera never joins the labelled angles, whether it overlaps them or was recorded first.
        for (const recordedAt of ['2026-12-07T11:00:05Z', '2026-12-07T10:59:00Z']) {
            const mixed = await merge(digest, c, clip(c, { shot: 'S2', recordedAt }));
            assert.deepEqual(clipsOf(mixed, 'P//S2/'), { A: d, B: e });
            assert.deepEqual(clipsOf(mixed, 'P//S2/ (2)'), { unassigned: c });
            assert.equal(mixed.clips[c].take, 'P//S2/ (2)');
        }
        // A repeated Camera stays in the take it is labelled with.
        const repeated = await merge(digest, e, clip(e, { shot: 'S2', camera: 'A', recordedAt: '2026-12-07T11:30:00Z' }));
        assert.deepEqual(clipsOf(repeated, 'P//S2/'), { A: d, 'A-2': e });
        assert.match(digest.conventions.takes, /only when each has a Camera/);
        assert.match(digest.conventions.recorded, /own clock/);

        // Sentences and spans carry drop-frame source timecode, from the frame nearest each time.
        assert.equal(offsetTimecode('00:00:59;29', 30000 / 1001, 1), '00:01:00;02', 'Drop-frame skips ;00 and ;01 at the minute');
        assert.equal(offsetTimecode('00:09:59;29', 30000 / 1001, 1), '00:10:00;00', 'but not at every tenth minute');
        assert.equal(offsetTimecode('01:00:00:00', 24, 48), '01:00:02:00');
        assert.equal(offsetTimecode('bad', 24, 1), undefined);
        const lines = [{ startMs: 1000, endMs: 2000, text: 'Hello there.' }];
        const visual = [{ startMs: 0, endMs: 10000, frameMs: 5000, description: 'A bench.', shotType: 'detail', frame: null }];
        digest = await merge(digest, a, clip(a, { shot: 'S3' }), { lines });
        const take = digest.takes[digest.clips[a].take];
        assert.deepEqual(take.dialogue.unassigned[0], { startMs: 1000, endMs: 2000, text: 'Hello there.', startTimecode: '00:01:01;01', endTimecode: '00:01:02;01' });
        assert.equal('visual' in take, false, 'Visual spans are not in the digest');
        const spanFile = JSON.parse(visualDocument(a, clip(a, { shot: 'S3' }), visual));
        assert.equal(spanFile.schema, 'shot-manager/visual-spans');
        assert.equal(spanFile.spans[0].startTimecode, '00:00:59;29');
        assert.equal(spanFile.spans[0].endTimecode, '00:01:10;01');
        assert.match(digest.readingOrder.join('\n'), /paths\.visual file of the clips you are considering/);
        assert.match(digest.conventions.time, /startTimecode and endTimecode/);
        // Unknown start timecode leaves them null.
        const untimed = digestClip({ metadata: metadata(b, { shot: 'S4' }), insights, streams: null,
            paths: { media: `Media/${b}.mp4`, proxy: null, subtitles: null, transcript: null, thumbnail: null }, exportedAt, warnings: [] });
        digest = await merge(digest, b, untimed, { lines });
        assert.equal(JSON.parse(visualDocument(b, untimed, visual)).spans[0].startTimecode, null);
        assert.equal(digest.takes[digest.clips[b].take].dialogue.unassigned[0].startTimecode, null);

        // Handheld samples of the same view merge into one span; a change of shot type or subject starts a new one.
        const guitars = (timeMs, description, shotType = 'detail') => ({ timeMs, description, shotType });
        const sampled = visualSpans([
            guitars(0, 'Several guitars hang on a green wall in a music shop.'),
            guitars(1000, 'Guitars hanging on a green wall of a music shop.'),
            guitars(2000, 'Several electric guitars hang on the green wall in a music shop.'),
            guitars(3000, 'Several guitars hang on a green wall in a music shop.', 'person'),
            guitars(4000, 'A hand strums a red guitar near the counter.', 'person'),
            guitars(5000, 'A hand strums a red guitar near the counter.', 'action'),
            guitars(6000, 'A blurred shop interior.', 'unusable'),
            guitars(7000, 'Dark streaks of colour.', 'unusable'),
        ], 8000);
        assert.deepEqual(sampled.map(span => [span.startMs, span.endMs, span.frameMs, span.shotType]),
            [[0, 3000, 0, 'detail'], [3000, 4000, 3000, 'person'], [4000, 5000, 4000, 'person'], [5000, 6000, 5000, 'action'], [6000, 8000, 6000, 'unusable']]);
        assert.equal(sampled[0].description, 'Several guitars hang on a green wall in a music shop.', 'A merged span keeps the first description');
        assert.equal(sameView({ description: 'Two hands open a cardboard box on a wooden table.', shotType: 'overhead' },
            { description: 'A hand holds a black LED panel over a cluttered table.', shotType: 'overhead' }), false, 'Different action stays separate');
        // Analyses from 0.13.0 and earlier have free-text framing and angle, which export as no shot type.
        const older = visualSpans([{ timeMs: 0, description: 'A bench.', framing: 'Wide shot', angle: 'Eye level' }, { timeMs: 1000, description: 'A bench.', framing: 'Close-up', angle: 'High angle' }], 2000);
        assert.deepEqual(older.map(span => [span.startMs, span.endMs, span.shotType]), [[0, 2000, null]]);
        assert.ok(!('framing' in older[0]) && !('angle' in older[0]));
        assert.equal(JSON.parse(visualDocument(a, clip(a, { shot: 'S3' }), older)).schemaVersion, 2);
        assert.match(digest.conventions.visual, /talking \(someone speaking to camera, looking into the lens/);

        // A version 1 digest's spans move to Context/Visual/ files, keeping frame links that still resolve.
        const legacy = JSON.parse(JSON.stringify(digest));
        legacy.schemaVersion = 1;
        for (const entry of Object.values(legacy.clips)) delete entry.paths.visual;
        const legacyTake = legacy.takes[legacy.clips[d].take];
        legacyTake.visual = { A: [{ ...visual[0], frame: `Context/Frames/${d}/000005000.jpg` }, { ...visual[0], startMs: 10000, frame: `Context/Frames/${d}/000009000.jpg` }] };
        const frameFolder = { ...folder, frameFiles: async () => new Set([`Context/Frames/${d}/000005000.jpg`]) };
        const migrated = await mergeDigest(legacy, a, clip(a, { shot: 'S3' }), { lines: [] }, exportedAt, [], frameFolder);
        assert.deepEqual(migrated.visual.map(file => file.name), [`Context/Visual/${d}.json`]);
        assert.deepEqual(JSON.parse(migrated.visual[0].content).spans.map(span => span.frame), [`Context/Frames/${d}/000005000.jpg`, null]);
        const upgraded = copy(migrated.digest);
        assert.equal(upgraded.schemaVersion, 6);
        assert.equal(upgraded.clips[d].paths.visual, `Context/Visual/${d}.json`);
        assert.equal(upgraded.clips[e].paths.visual, null, 'A clip without spans has no visual file');
        assert.equal(Object.values(upgraded.takes).some(item => 'visual' in item), false);

        // A failed clip is recorded in the digest, kept by later writes in the session, and cleared by a later export of it.
        const failure = { clip: c, originalFilename: 'ZVE10_0159.MP4', error: 'EBADF: bad file descriptor, close' };
        let failed = copy(recordFailure(undefined, failure, exportedAt, [], 'full'));
        assert.deepEqual(failed.failed, [failure]);
        assert.deepEqual(failed.clips, {});
        assert.match(failed.warnings.join('\n'), /Failed ZVE10_0159\.MP4 \(cccccccc\): EBADF.*not in this export/);
        assert.match(failed.readingOrder.join('\n'), /If failed lists clips/);
        failed = recordFailure(digest, failure, exportedAt, [], 'full');
        assert.equal(failed, undefined, 'A clip this session already published is not recorded as failed');
        const later = '2026-12-14T00:00:00Z';
        failed = copy(recordFailure(digest, failure, later, [], 'full'));
        assert.equal(Object.keys(failed.takes).length, Object.keys(digest.takes).length, 'Takes are kept as they were');
        assert.equal(recordFailure(failed, failure, later, [], 'context'), undefined, 'Never written into the other kind of export');
        let next = await merge(failed, a, clip(a, { shot: 'S3' }, later), undefined, [], later);
        assert.deepEqual(next.failed, [failure], 'Later clips of the session keep the failure');
        next = await merge(next, d, clip(d, { shot: 'S2', camera: 'A' }, later), undefined, [failure], later);
        assert.deepEqual(next.failed, [failure], 'A failure the session holds is listed once');
        next = await merge(next, c, clip(c, {}, later), undefined, [], later);
        assert.deepEqual(next.failed, [], 'Exporting the clip again clears it');
        next = await merge(failed, a, clip(a, { shot: 'S3' }, '2026-12-15T00:00:00Z'), undefined, [], '2026-12-15T00:00:00Z');
        assert.deepEqual(next.failed, [], 'A new session starts without the old failures');

        // Silence markers such as [no speech detected] are not dialogue; other annotations are.
        const transcript = { ...emptyTranscript(a, 14000), recipe: 'small.en-dtw-v1', model: 'c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d', outcome: 'speech', executableSha256: 'a'.repeat(64), recognition: { transcription: [
            { text: ' [no speech detected]', offsets: { from: 0, to: 5000 }, tokens: [] },
            { text: ' [No speech detected]', offsets: { from: 5000, to: 12000 }, tokens: [] },
            { text: ' [laughs]', offsets: { from: 12000, to: 14000 }, tokens: [] },
        ] } };
        assert.deepEqual(dialogueLines(transcript, a), [{ startMs: 12000, endMs: 14000, text: '[laughs]', nonSpeech: true }]);
        // WhisperX sentences end at their last aligned word, so the gap between sentences is the real pause.
        // A 1.5 s pause without closing punctuation stays one sentence; 2.1 s splits it.
        const w = (text, startMs, endMs) => ({ text, startMs, endMs, score: 0.9 });
        const aligned = { ...emptyTranscript(a, 14000), outcome: 'speech', recognizerVersion: 'whisperx 3.8.6', recognition: { engine: 'whisperx', version: '3.8.6', segments: [
            { startMs: 1000, endMs: 1600, text: 'So we start', words: [w('So', 1000, 1100), w('we', 1150, 1250), w('start', 1300, 1600)] },
            { startMs: 3100, endMs: 3500, text: 'right here.', words: [w('right', 3100, 3250), w('here.', 3300, 3500)] },
            { startMs: 5600, endMs: 6000, text: 'Then this', words: [w('Then', 5600, 5800), w('this', 5850, 6000)] },
            { startMs: 8100, endMs: 8400, text: 'part.', words: [w('part.', 8100, 8400)] },
        ] } };
        assert.deepEqual(dialogueLines(aligned, a), [
            { startMs: 1000, endMs: 3500, text: 'So we start right here.' },
            { startMs: 5600, endMs: 6000, text: 'Then this' }, { startMs: 8100, endMs: 8400, text: 'part.' }]);

        // Key audio: Dialogue clips give the take's dialogue in full. Music is only information: words on a Music clip are listed too.
        const [k1, k2, k3, k4] = ['1', '2', '3', '4'].map(letter => letter.repeat(64));
        const spoken = { [k1]: [{ startMs: 0, endMs: 1000, text: 'Camera words.' }], [k2]: [{ startMs: 0, endMs: 1000, text: 'Lavalier words.' }], [k3]: [{ startMs: 0, endMs: 1000, text: 'La la la.' }] };
        const keyFolder = { ...folder, readLines: async id => spoken[id] ?? [] };
        const keyMerge = async (existing, id, attributes) => copy((await mergeDigest(existing, id, clip(id, { shot: 'K1', ...attributes }), { lines: spoken[id] }, exportedAt, [], keyFolder, 'full', [])).digest);
        let keyed = await keyMerge(undefined, k1, { camera: 'A' });
        keyed = await keyMerge(keyed, k2, { camera: 'W', keyAudio: 'dialogue' });
        keyed = await keyMerge(keyed, k3, { camera: 'B', keyAudio: 'music' });
        let keyTake = keyed.takes[keyed.clips[k1].take];
        assert.deepEqual(keyTake.keyAudio, { dialogue: [k2], music: [k3] });
        assert.deepEqual(Object.fromEntries(Object.entries(keyTake.dialogue).map(([angle, lines]) => [angle, lines.map(line => line.text)])),
            { W: ['Lavalier words.'], B: ['La la la.'] }, 'Dialogue key audio replaces the primary angle, and words on the Music clip are listed under its angle');
        assert.deepEqual(keyTake.angleDifferences, []);
        assert.equal(keyed.clips[k2].attributes.keyAudio, 'dialogue');
        assert.equal(keyed.clips[k1].attributes.keyAudio, null);
        assert.ok(!('primaryAudio' in keyed.clips[k1].attributes) && !('primaryAudio' in keyTake));
        assert.match(keyed.conventions.keyAudio, /derive context from every key clip/);
        // With only Music key audio, the take reads exactly as it does without the flag.
        keyed = await keyMerge(keyed, k2, { camera: 'W' });
        keyTake = keyed.takes[keyed.clips[k1].take];
        assert.deepEqual(keyTake.keyAudio, { dialogue: [], music: [k3] });
        assert.deepEqual(Object.keys(keyTake.dialogue), ['A']);
        assert.deepEqual(keyTake.angleDifferences.map(line => line.angle), ['B', 'W']);
        const heard = item => { const take = item.takes[item.clips[k1].take]; return { dialogue: take.dialogue, angleDifferences: take.angleDifferences, matches: Object.values(take.angles).map(angle => angle.dialogueMatch) }; };
        const unflagged = heard(await keyMerge(keyed, k3, { camera: 'B' }));
        assert.deepEqual(heard(keyed), unflagged);
        // The primary angle keeps its dialogue when it is the Music clip, and so does another angle's match share.
        const primaryMusic = await keyMerge(await keyMerge(keyed, k3, { camera: 'B' }), k1, { camera: 'A', keyAudio: 'music' });
        assert.deepEqual(heard(primaryMusic), unflagged);
        assert.deepEqual(primaryMusic.takes[primaryMusic.clips[k1].take].keyAudio, { dialogue: [], music: [k1] });
        // So does a take with a single clip, and a recording in a take without picture.
        spoken[k4] = [{ startMs: 0, endMs: 1000, text: 'Only words.' }];
        for (const attributes of [{ camera: 'A' }, { camera: '' }, { camera: 'W' }]) {
            const single = await keyMerge(undefined, k4, { ...attributes, keyAudio: 'music' });
            assert.deepEqual(Object.values(single.takes)[0].dialogue[attributes.camera || 'unassigned'].map(line => line.text), ['Only words.']);
            assert.deepEqual(Object.values(single.takes)[0].keyAudio.music, [k4]);
        }
        assert.match(keyed.conventions.keyAudio, /It never removes words/);
        assert.doesNotMatch(keyed.conventions.keyAudio, /never dialogue/);
        // A version 4 digest's primary audio clip reads as Dialogue key audio, in the same place among its attributes.
        const v4 = JSON.parse(JSON.stringify(keyed));
        v4.schemaVersion = 4;
        for (const entry of Object.values(v4.clips)) {
            entry.attributes = Object.fromEntries(Object.entries(entry.attributes).map(([key, value]) => key === 'keyAudio' ? ['primaryAudio', value === 'dialogue'] : [key, value])); }
        v4.clips[k2].attributes.primaryAudio = true; v4.clips[k3].attributes.primaryAudio = false;
        for (const item of Object.values(v4.takes)) { item.primaryAudio = item.keyAudio.dialogue; delete item.keyAudio; }
        const parsed = parseDigest(JSON.stringify(v4));
        assert.equal(parsed.schemaVersion, 5);
        assert.equal(parsed.clips[k2].attributes.keyAudio, 'dialogue');
        assert.equal(parsed.clips[k3].attributes.keyAudio, null);
        assert.deepEqual(Object.keys(parsed.clips[k2].attributes), Object.keys(keyed.clips[k2].attributes));
        assert.deepEqual(parsed.takes[keyed.clips[k1].take].keyAudio, { dialogue: [], music: [] });
        // A digest from before the Primary audio setting has neither field. An export into its folder starts, adds a clip in another
        // take, and keeps the older take, which reads as having no key audio.
        for (const schemaVersion of [1, 4]) {
            const unset = JSON.parse(JSON.stringify(v4));
            unset.schemaVersion = schemaVersion;
            for (const item of [...Object.values(unset.takes), ...Object.values(unset.clips).map(entry => entry.attributes)]) delete item.primaryAudio;
            const later = '2026-12-30T00:00:00Z', kept = keyed.clips[k1].take;
            const started = digestDocuments(restateDigest(parseDigest(JSON.stringify(unset)), later, [], [], 'full'));
            const reopened = (await readDigest(started.content, async name => started.takes.find(file => file.name === name)?.content)).digest;
            const added = (await mergeDigest(reopened, k4, clip(k4, { shot: 'K4', camera: 'A' }, later), { lines: [] }, later, [], keyFolder, 'full', [])).digest;
            assert.equal(Object.values(JSON.parse(digestDocuments(added).content).takes).length, 2);
            assert.deepEqual(added.takes[kept].keyAudio, { dialogue: [], music: [] });
            assert.deepEqual(added.takes[kept].dialogue, keyed.takes[kept].dialogue, 'The kept take is unchanged');
            assert.equal(added.clips[k2].attributes.keyAudio, null);
        }

        // On disk the digest is an index and one file per take. Reading them back gives the same takes and clips.
        const written = digestDocuments(keyed), index = JSON.parse(written.content);
        assert.equal(index.schemaVersion, 6);
        assert.equal('clips' in index, false);
        const line = Object.values(index.takes)[0], shown = keyed.takes[Object.keys(index.takes)[0]];
        assert.equal(line.primaryAngle, 'A');
        assert.deepEqual(line.keyAudioAngles, { dialogue: [], music: ['B'] });
        assert.equal(line.sentences, Object.values(shown.dialogue).flat().length);
        assert.deepEqual(Object.values(line.angles).map(angle => angle.clip), Object.values(shown.angles).map(angle => angle.clip));
        assert.equal(written.content.split('\n').filter(text => text.includes('"file":')).length, 1, 'A take is one line');
        const files = new Map(written.takes.map(file => [file.name, file.content]));
        const read = await readDigest(written.content, async name => files.get(name));
        assert.deepEqual(copy(read.digest), keyed);
        assert.deepEqual(read.missing, []);
        assert.deepEqual(digestDocuments(read.digest), written, 'An unchanged take keeps its file name and content');
        // A take file that is gone is reported and leaves the other takes; a damaged one stops the write.
        const without = await readDigest(written.content, async () => undefined);
        assert.match(without.missing.join('\n'), /^P\/\/K1\/: its take file is no longer in the export folder\./);
        assert.deepEqual(without.digest.clips, {});
        await assert.rejects(readDigest(written.content, async () => '{"schema":"other"}'), /preserved/);
        // An index never reads outside Takes/.
        for (const file of ['../secret.json', 'Context/Takes/../../secret0123456789abcdef.json', '/etc/0123456789abcdef.json']) {
            let opened = 0;
            const hostile = JSON.stringify({ ...index, takes: { x: { ...line, file } } });
            await readDigest(hostile, async () => { opened++; return undefined; }).catch(() => {});
            assert.equal(opened, 0, file);
        }

        // Overlapping exports: a clip that failed in one and was exported by another is not missing from either again.
        const session = (startedAt, notExported, status = 'running') => ({ startedAt, endedAt: null, status, selected: 2, exported: 0, notExported: notExported.map(id => ({ clip: id, originalFilename: id })) });
        const live = new Set(['1', '2']), base = { schema: 's', takes: {} };
        let recorded = recordSession(base, undefined, session('1', [a, b]), live);
        recorded = recordSession(base, recorded.export, session('2', []), live, a);
        assert.deepEqual(recorded.export.sessions.map(item => item.exported), [1, 2]);
        recorded = recordSession(base, recorded.export, session('1', [a, b], 'finished'), live);
        assert.deepEqual(recorded.export.sessions[0].notExported.map(item => item.clip), [b]);
        assert.equal(recorded.export.complete, false);
        // A damaged record is replaced, and one cut short is closed.
        assert.equal(recordSession(base, { sessions: [null, { startedAt: 3 }] }, session('4', [], 'finished'), live).export.complete, true);
        recorded = recordSession(base, { sessions: [session('0', [a]), session('00', [])] }, session('4', [], 'finished'), new Set());
        assert.deepEqual(recorded.export.sessions.map(item => [item.startedAt, item.status]), [['0', 'cancelled'], ['4', 'finished']]);

        console.log('PASS: only clips with a Camera are angles, source timecodes on sentences and spans, failed clips recorded, silence markers dropped, and key audio.');
    } finally { await fs.rm(root, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exit(1); });
