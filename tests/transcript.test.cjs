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
        const bundle = await (await import('vite')).build({ configFile: false, logLevel: 'silent',
            build: { ssr: true, write: false, rollupOptions: { input: resolve('server/transcript.ts'), output: { format: 'cjs' } } } });
        const loaded = new (require('node:module'))(__filename, module);
        loaded.paths = module.paths;
        loaded._compile(bundle.output.find(chunk => chunk.isEntry).code, __filename);
        const { alignedCues, formatTranscript, validateTranscript, emptyTranscript, extractPictureAudio, transcribe } = loaded.exports;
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
        assert.deepEqual(timingWarnings, [], 'Cues sharing a start merge without a warning');
        const lateWarnings = [];
        assert.deepEqual(alignedCues(sharedTime, 500, lateWarnings), [{text:'First Wait Wait Here Last', start:20, end:500}]);
        assert.deepEqual(lateWarnings, ['Whisper timed some dialogue at or after the end of the picture. Its text shares the preceding subtitle interval.']);
        const orderWarnings = [];
        assert.deepEqual(alignedCues({transcription:[segment('First', 20), segment('Next', 10)]}, 750, orderWarnings), [{text:'First Next', start:200, end:600}]);
        assert.deepEqual(orderWarnings, ['Whisper timed some dialogue cues before the cue preceding them. Their text shares the preceding subtitle interval.']);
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
        const legacy = { ...marker, buildCommit: '4979e04f5dcaccb36057e059bbaed8a2f5288315',
            outcome: 'speech', durationMs: 30000, executableSha256: 'a'.repeat(64), recognition };
        assert.deepEqual(validateTranscript(legacy, fingerprint), cues);
        assert.deepEqual(validateTranscript({ ...marker, recognition: { transcription: [] }, executableSha256: 'a'.repeat(64) }, fingerprint), []);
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
        const emptyPath = join(root,'trimmed.json');
        await transcribe(trimmed,emptyPath,{id:fingerprint},signal,()=>{});
        assert.deepEqual(JSON.parse(await fs.readFile(emptyPath)),emptyTranscript(fingerprint,1998));
        const packetTimed = join(root,'packets.mkv');
        await exec('ffmpeg',['-v','error','-i',trimmed,'-an','-c:v','copy',packetTimed]);
        const packetResult = join(root,'packets.json');
        await transcribe(packetTimed,packetResult,{id:fingerprint},signal,()=>{});
        assert.equal(JSON.parse(await fs.readFile(packetResult)).durationMs,2000);

        // Supply the installed CLI and model to exercise recognition as well as the deterministic checks.
        if (process.env.SHOT_MANAGER_TEST_WHISPER === '1') {
            const speech = join(root,'speech.aiff'), movie = join(root,'speech.mov'), published = join(root,'result.json');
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
            await transcribe(movie,published,{id:fingerprint},signal,()=>{});
            const result = JSON.parse(await fs.readFile(published));
            const recognized = validateTranscript(result, fingerprint);
            assert.match(recognized.map(c => c.text).join(' '), /camera/i);
            assert.ok(recognized[0].start >= 4700);
            for (const file of ['audio.wav','recognition.json','recognition.srt']) await assert.rejects(fs.stat(join(root,file)),{code:'ENOENT'});
            // A one-frame silent shot produces a successful full JSON document with no recognized words with the tested CPU recipe.
            const silence = join(root,'silence.mov'), empty = join(root,'empty.json');
            await exec('ffmpeg',['-v','error','-f','lavfi','-i','color=s=32x32:r=25:d=0.04','-f','lavfi','-i',
                'anullsrc=r=16000:cl=mono','-t','0.04','-c:v','libx264','-c:a','pcm_s16le',silence]);
            await transcribe(silence,empty,{id:fingerprint},signal,()=>{});
            const noWords = JSON.parse(await fs.readFile(empty));
            assert.deepEqual(noWords.recognition.transcription,[]);
            assert.equal(noWords.outcome,'empty');
            assert.deepEqual(validateTranscript(noWords,fingerprint),[]);
            console.log('PASS: small.en inference on delayed synthesized speech and a successful zero-word result.');
        }
        console.log('PASS: first-stream picture-length PCM, silence and trims, DTW grouping, exact source alignment, VFR and empty results.');
    } finally { await fs.rm(root,{recursive:true,force:true}); }
})().catch(error=>{console.error(error);process.exitCode=1});
