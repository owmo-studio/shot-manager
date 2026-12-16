const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const exec = require('node:util').promisify(require('node:child_process').execFile);

(async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'shot-manager-transcript-'));
    const signal = new AbortController().signal;
    const fingerprint = 'a'.repeat(64);
    try {
        const entry = join(root, 'entry.ts');
        await fs.writeFile(entry, ['server/transcript.ts', 'server/proxyMedia.ts'].map(file => 'export * from ' + JSON.stringify(resolve(file)) + ';').join('\n'));
        const bundle = await (await import('vite')).build({ configFile: false, logLevel: 'silent',
            build: { ssr: true, write: false, rollupOptions: { input: entry, output: { format: 'cjs' } } } });
        const loaded = new (require('node:module'))(__filename, module);
        loaded.paths = module.paths;
        loaded._compile(bundle.output.find(chunk => chunk.isEntry).code, __filename);
        const { alignedCues, whisperxCues, plausibleWordMs, formatTranscript, validateTranscript, emptyTranscript, extractPictureAudio, packetPictureInterval,
            inspectProxySource, recognizeAudio, workerRequirements, transcriptWords } = loaded.exports;
        const token = (text, t_dtw) => ({ text, t_dtw });
        const recognition = { transcription: [{ text: ' Hey there!', offsets: { from: 16780 },
            tokens: [token('[_BEG_]', -1), token(' Hey', 2300), token(' the', 2400), token('re', 2530), token('!', 2580)] }] };
        const cues = alignedCues(recognition, 30000);
        assert.deepEqual(cues, [{ text: 'Hey there!', start: 23000, end: 25700 }]);
        assert.match(formatTranscript(cues, '02:08:26;02', '30000/1001'), /02:08:49,032 --> 02:08:51,732/);
        assert.match(formatTranscript(cues, '00:00:00:00', '30000/1001'), /00:00:23,000 --> 00:00:25,700/);
        assert.match(formatTranscript([{text:'Hello',start:5000,end:5500}], '01:00:00:00', '24/1'), /01:00:05,000 --> 01:00:05,500/);
        const grouped = alignedCues({ transcription: [
            {text:'one two', tokens:[token(' one',0),token(' two',125)]},
            {text:'three',tokens:[token(' three',130)]}
        ] }, 1350);
        assert.deepEqual(grouped.map(c => [c.start,c.end]), [[0,400],[1250,1300],[1300,1350]]);
        const segment = (text, tick) => ({text, tokens:[token(' ' + text, tick)]});
        const sharedTime = {transcription:[
            segment('First', 2), segment('Wait', 50), segment('[rustle]', 50),
            segment('Wait', 50), segment('Here', 50), segment('Last', 60),
        ]};
        const timingWarnings = [];
        assert.deepEqual(alignedCues(sharedTime, 750, timingWarnings), [
            {text:'First', start:20, end:420}, {text:'Wait Wait Here', start:500, end:600},
            {text:'Last', start:600, end:750},
        ]);
        assert.deepEqual(timingWarnings, []);
        const lateWarnings = [];
        assert.deepEqual(alignedCues(sharedTime, 500, lateWarnings), [{text:'First Wait Wait Here Last', start:20, end:500}]);
        assert.deepEqual(lateWarnings, []);
        const orderWarnings = [];
        assert.deepEqual(alignedCues({transcription:[segment('First', 20), segment('Next', 10)]}, 750, orderWarnings), [{text:'First Next', start:200, end:600}]);
        assert.deepEqual(orderWarnings, []);
        const safety = join(root,'safety.wav'), left = join(root,'left.wav');
        await exec('ffmpeg',['-v','error','-f','lavfi','-i','aevalsrc=0|0.5:s=48000:d=0.2','-c:a','pcm_s24le',safety]);
        await extractPictureAudio(safety,left,0,9600,new AbortController().signal,48000,true);
        const probe = await exec('ffprobe',['-v','error','-show_entries','stream=sample_rate,channels,codec_name','-of','json',left]);
        const mono = JSON.parse(probe.stdout).streams[0];
        assert.deepEqual([mono.sample_rate,mono.channels,mono.codec_name],['48000',1,'pcm_s24le']);
        const pcm = await exec('ffmpeg',['-v','error','-i',left,'-f','s24le','-'],{encoding:'buffer'});
        assert.equal(pcm.stdout.length,9600*3); assert.ok(pcm.stdout.every(byte=>byte===0),'Right safety channel is discarded');
        const marker = emptyTranscript(fingerprint, 8000);
        assert.deepEqual(validateTranscript(marker, fingerprint), []);
        // whisper.cpp transcripts from before 0.15 stay valid.
        const legacyMarker = { ...marker, recipe: 'small.en-dtw-v1', model: 'c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d' };
        assert.deepEqual(validateTranscript(legacyMarker, fingerprint), []);
        const legacy = { ...legacyMarker, buildCommit: '4979e04f5dcaccb36057e059bbaed8a2f5288315',
            outcome: 'speech', durationMs: 30000, executableSha256: 'a'.repeat(64), recognition };
        assert.deepEqual(validateTranscript(legacy, fingerprint), cues);
        assert.deepEqual(validateTranscript({ ...legacyMarker, recognition: { transcription: [] }, executableSha256: 'a'.repeat(64) }, fingerprint), []);
        assert.throws(() => validateTranscript({ ...legacy, recipe: 'whisperx-small.en-v1' }, fingerprint), 'A recipe must match its model');
        assert.throws(() => validateTranscript({ ...marker, model: legacyMarker.model }, fingerprint));

        // WhisperX words carry their own start and end, so cues end at the last word plus the 400 ms subtitle tail.
        const word = (text, startMs, endMs, score = 0.9) => ({ text, startMs, endMs, score });
        const aligned = { engine: 'whisperx', version: '3.8.6', segments: [
            { startMs: 2300, endMs: 2650, text: 'Hey there!', words: [word('Hey', 2300, 2390), word('there!', 2420, 2650, 0.4)] },
            { startMs: 5000, endMs: 5900, text: 'Take 2 now.', words: [word('Take', 5000, 5200), word('2', null, null, null), word('now.', 5500, 5900)] },
            { startMs: 7000, endMs: 7600, text: '[laughs]', words: [word('[laughs]', 7000, 7600)] },
            { startMs: 8000, endMs: 8800, text: 'Unaligned words', words: [word('Unaligned', null, null, null), word('words', null, null, null)] },
        ] };
        assert.deepEqual(whisperxCues(aligned, 30000), [
            { text: 'Hey there!', start: 2300, end: 3050, wordEnd: 2650 }, { text: 'Take 2 now.', start: 5000, end: 6300, wordEnd: 5900 },
            { text: 'Unaligned words', start: 8000, end: 9200, wordEnd: 8800 }]);
        const current = { ...marker, durationMs: 30000, outcome: 'speech', recognizerVersion: 'whisperx 3.8.6', recognition: aligned };
        assert.deepEqual(validateTranscript(current, fingerprint), whisperxCues(aligned, 30000));
        assert.deepEqual(transcriptWords(current).slice(0, 4), [{ text: 'Hey', confidence: 0.9 }, { text: 'there!', confidence: 0.4 },
            { text: 'Take', confidence: 0.9 }, { text: '2', confidence: null }]);
        const leading = { ...aligned, segments: [{ startMs: 100, endMs: 900, text: '2024 was', words: [word('2024', null, null, null), word('was', 600, 900)] }] };
        assert.deepEqual(whisperxCues(leading, 2000), [{ text: '2024 was', start: 600, end: 1300, wordEnd: 900 }]);
        const instant = { ...aligned, segments: [{ startMs: 100, endMs: 100, text: 'a', words: [word('a', 100, 100)] }] };
        assert.deepEqual(whisperxCues(instant, 2000), [{ text: 'a', start: 100, end: 500, wordEnd: 500 }], 'A zero-length word keeps the tailed end');
        // Alignment can stretch an edge word over silence. Cues count it as 600 ms plus 70 ms per letter at most.
        const stretched = { ...aligned, segments: [
            { startMs: 1000, endMs: 14000, text: 'Hey, okay. Right.', words: [word('Hey,', 1000, 8000), word('okay.', 8100, 8300), word('Right.', 8400, 14000)] },
            { startMs: 15000, endMs: 21000, text: 'Okay.', words: [word('Okay.', 15000, 21000)] },
            { startMs: 22000, endMs: 26000, text: 'I was there.', words: [word('I', 22000, 22100), word('was', 22200, 25000), word('there.', 25100, 25500)] }] };
        assert.equal(plausibleWordMs('Hey,'), 810);
        assert.deepEqual(whisperxCues(stretched, 30000), [
            { text: 'Hey, okay. Right.', start: 7190, end: 9750, wordEnd: 9350 },
            { text: 'Okay.', start: 15000, end: 16280, wordEnd: 15880 },
            { text: 'I was there.', start: 22000, end: 25900, wordEnd: 25500 }], 'Edge words are trimmed, a lone word keeps its start, inner words keep their times');
        assert.deepEqual(validateTranscript({ ...marker, recognition: { ...aligned, segments: [] } }, fingerprint), []);
        assert.deepEqual(validateTranscript({ ...current, recognition: { ...aligned, segments: [aligned.segments[2]] } }, fingerprint), [],
            'An annotation alone stays a valid published speech result');
        assert.throws(() => validateTranscript({ ...current, executableSha256: 'a'.repeat(64), recognition }, fingerprint), /Incomplete/);
        assert.throws(() => whisperxCues({ ...aligned, segments: [{ ...aligned.segments[0], words: [word('Hey', -5, 10)] }] }, 30000), /Invalid WhisperX word/);
        assert.throws(() => whisperxCues({ ...aligned, segments: [{ ...aligned.segments[0], words: [word('Hey', 1.5, 10)] }] }, 30000), /Invalid WhisperX word/);
        const blank = { text:' [BLANK_AUDIO] ', tokens:[token(' [',10),token('BLANK',11),token('_AUDIO]',12)] };
        const blanks = { transcription:[blank,blank] };
        assert.deepEqual(alignedCues(blanks,8000),[]);
        for (const outcome of ['speech','empty'])
            assert.deepEqual(validateTranscript({...legacy,recognition:blanks,outcome},fingerprint),[]);
        // A marker identifies silence even when Whisper supplies no usable token timing.
        for (const tokens of [[], [token(' [BLANK_AUDIO]', -1)], [{text:' [BLANK_AUDIO]'}]]) {
            const untimed = { transcription: [{text:' [BLANK_AUDIO] ', tokens}] };
            assert.deepEqual(alignedCues(untimed, 8000), []);
            for (const outcome of ['speech', 'empty'])
                assert.deepEqual(validateTranscript({...legacy, recognition:untimed, outcome}, fingerprint), []);
        }
        assert.throws(() => validateTranscript({...legacy, recognition:{transcription:[]}}, fingerprint));
        assert.deepEqual(alignedCues({transcription:[blank,...recognition.transcription]},30000), cues);
        const doors = ['opens', 'closes', 'closes'].map((action, i) => ({
            text: ' [Door ' + action + ']',
            tokens: [' [', 'D', 'oor', ' ' + action, ']'].map(text => token(text, i === 0 ? 626 : 798))
        }));
        assert.deepEqual(alignedCues({transcription:[{text:' (water splashing) [applause]',tokens:[]}]},1000),[]);
        const annotations = { transcription: [...doors, { text: '[footsteps] [applause]', tokens: [] }] };
        assert.deepEqual(alignedCues(annotations, 21522), []);
        for (const outcome of ['speech', 'empty']) {
            assert.deepEqual(validateTranscript({ ...legacy, recognition: annotations, outcome }, fingerprint), []);
        }
        const mixed = { text: '[laughs] I remember that', tokens: [
            token(' [laughs]', 798), token(' I', 800), token(' remember', 825), token(' that', 844)
        ] };
        assert.deepEqual(alignedCues({ transcription: [doors[0], mixed, doors[2]] }, 21522),
            [{ text: mixed.text, start: 7980, end: 8840 }]);
        const paused = { text: '[laughs] Hello', tokens: [token(' [laughs]', 10), token(' Hello', 200)] };
        assert.deepEqual(alignedCues({ transcription: [paused] }, 3000), [{ text: 'Hello', start: 2000, end: 2400 }]);
        assert.throws(() => alignedCues({ transcription: [{ ...mixed, tokens: [] }] }, 21522), /reproduce the recognized words/);
        assert.throws(() => validateTranscript({...marker, recipe: 'wrong'}, fingerprint));
        assert.throws(() => alignedCues({transcription:[{text:'speech', tokens:[]}]},8000));

        for (const [name, pictureStart, audioStart, audioDuration, filtered, active] of [
            ['delayed', 0, 2, 3, false, [[2,5]]],
            ['gap', 0, 0, 8, true, [[0,2],[4,8]]],
            ['overhang', 0, 1, 10, false, [[1,8]]],
            ['before-picture', 2, 0, 5, false, [[0,3]]],
        ]) {
            const input = join(root, name + '.mkv'), wav = join(root, name + '.wav');
            await exec('ffmpeg', ['-v','error','-itsoffset',String(pictureStart),'-f','lavfi','-i','color=black:s=32x32:r=24:d=8',
                '-itsoffset',String(audioStart),'-f','lavfi','-i','sine=frequency=400:sample_rate=16000:duration='+audioDuration,
                '-map','0:v:0','-map','1:a:0', ...(filtered ? ['-af',"asetnsamples=n=1600:p=0,aselect='lt(t,2)+gte(t,4)'"] : []),
                '-fps_mode','passthrough','-c:v','libx264','-bf','0','-c:a','pcm_s16le',input]);
            await extractPictureAudio(input, wav, pictureStart, 128000, signal);
            const pcm = (await exec('ffmpeg', ['-v','error','-i',wav,'-f','s16le','-'], {encoding:'buffer'})).stdout;
            assert.equal(pcm.length, 2 * 128000, name);
            for (let i=0; i<80; i++) {
                const time = i/10 + 0.05, offset = Math.round(16000*time)*2;
                const audible = pcm.subarray(offset,offset+320).some(byte => byte !== 0);
                assert.equal(audible, active.some(([from,to]) => from <= time && time < to), name + ' at ' + time);
            }
        }
        assert.match(formatTranscript(cues), /00:00:23,000 --> 00:00:25,700/);
        const trimmed = join(root,'trimmed.mov');
        await exec('ffmpeg',['-v','error','-f','lavfi','-i','color=s=32x32:r=30:d=2',
            '-vf',"select='lt(t,1)+gte(t,1)*mod(n,2)'",'-fps_mode','passthrough','-bf','0',
            '-movie_timescale','600','-video_track_timescale','600','-c:v','libx264',trimmed]);
        // Shorten the movie edit by one 600 Hz tick, leaving the encoded samples intact.
        const video = await fs.readFile(trimmed);
        const edit = video.indexOf('elst');
        assert.equal(video.readUInt32BE(edit+8),1);
        assert.equal(video.readUInt32BE(edit+12),1200);
        video.writeUInt32BE(1199,edit+12);
        await fs.writeFile(trimmed, video);
        assert.equal(Math.round((await inspectProxySource(trimmed, signal)).durationSeconds * 1000), 1998, 'The movie edit sets the picture length');
        const packetTimed = join(root,'packets.mkv');
        await exec('ffmpeg',['-v','error','-i',trimmed,'-an','-c:v','copy',packetTimed]);
        assert.equal(Math.round((await packetPictureInterval(packetTimed, signal)).durationSeconds * 1000), 2000);

        // Supply the installed CLI and model to exercise recognition as well as the deterministic checks.
        if (process.env.SHOT_MANAGER_TEST_WHISPER === '1') {
            const speech = join(root,'speech.aiff'), movie = join(root,'speech.mov'), published = join(root,'recognition.json');
            await exec('/usr/bin/say',['-v','Samantha','-o',speech,'The blue camera records a clear picture.']);
            const leadIn = join(root, 'stream.wav');
            await exec('ffmpeg',['-v','error','-i',speech,'-ar','16000','-af','adelay=3000:all=1',leadIn]);
            await exec('ffmpeg',['-v','error','-f','lavfi','-i','color=s=32x32:r=24:d=8','-itsoffset','2','-i',leadIn,
                '-map','0:v','-map','1:a','-vf',"select='lt(t,3)+gte(t,3)*mod(n,2)'",'-fps_mode','passthrough',
                '-c:v','libx264','-bf','0','-c:a','pcm_s16le',movie]);
            const waveform = join(root,'placement.wav');
            await extractPictureAudio(movie,waveform,0,128000,signal);
            const pcm = (await exec('ffmpeg',['-v','error','-i',waveform,'-f','s16le','-'],{encoding:'buffer'})).stdout;
            const streamPcm = (await exec('ffmpeg',['-v','error','-i',leadIn,'-f','s16le','-'],{encoding:'buffer'})).stdout;
            assert.ok(pcm.subarray(0, 2 * 32000).every(byte => byte === 0));
            assert.deepEqual(pcm.subarray(2 * 32000, 2 * 32000 + streamPcm.length), streamPcm);
            assert.ok(pcm.subarray(2 * 80000, 2 * 88000).some(byte => byte !== 0));
            const { whisperx, missing } = await workerRequirements();
            assert.ok(whisperx, 'Set SHOT_MANAGER_WHISPERX_HOME to an installed WhisperX folder: ' + missing.join(', '));
            const mono16 = join(root, 'speech16.wav');
            await extractPictureAudio(movie, mono16, 0, 128000, signal);
            const result = emptyTranscript(fingerprint, 8000);
            await recognizeAudio(mono16, result, published, whisperx, signal);
            const recognized = validateTranscript(result, fingerprint);
            assert.match(recognized.map(c => c.text).join(' '), /camera/i);
            assert.ok(recognized[0].start >= 4700 && recognized[0].start <= 5300, 'The first word starts where the speech does: ' + recognized[0].start);
            const words = result.recognition.segments.flatMap(segment => segment.words);
            assert.ok(words.every(w => w.endMs === null || w.endMs > w.startMs), 'Aligned words have real end times');
            const silence = join(root, 'silence.wav'), empty = emptyTranscript(fingerprint, 1000);
            await exec('ffmpeg',['-v','error','-f','lavfi','-i','anullsrc=r=16000:cl=mono','-t','1','-c:a','pcm_s16le',silence]);
            await recognizeAudio(silence, empty, join(root, 'empty.json'), whisperx, signal);
            assert.deepEqual(empty.recognition.segments, []);
            assert.equal(empty.outcome, 'empty');
            assert.deepEqual(validateTranscript(empty, fingerprint), []);
            console.log('PASS: WhisperX inference and alignment on delayed synthesized speech and a successful zero-word result.');
        }
        console.log('PASS: first-stream picture-length PCM, silence and trims, DTW and WhisperX grouping, exact source alignment, VFR and empty results.');
    } finally { await fs.rm(root,{recursive:true,force:true}); }
})().catch(error=>{console.error(error);process.exitCode=1});
