// Which audio tracks are transcribed and what the digest says about them, from generated audio and a stand-in recognizer.
// SHOT_MANAGER_TEST_WHISPER=1 with SHOT_MANAGER_WHISPERX_HOME also checks the real speech detector and recognizer.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const exec = require('node:util').promisify(require('node:child_process').execFile);

(async () => {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'shot-tracks-check-')));
    try {
        const entry = join(root, 'fixture.ts');
        await fs.writeFile(entry, ['server/shotAnalysis', 'server/transcript', 'server/agentDigest'].map(file => `export * from ${JSON.stringify(resolve(file + '.ts'))};`).join('\n'));
        const { build } = await import('vite');
        const bundle = await build({ configFile: false, logLevel: 'silent', build: { ssr: true, write: false, rollupOptions: { input: entry, output: { format: 'cjs' } } } });
        const Module = require('node:module');
        const loaded = new Module(__filename, module); loaded.paths = module.paths;
        loaded._compile(bundle.output.find(item => item.type === 'chunk' && item.isEntry).code, __filename);
        const { analyzeShot, proxyIdentity, isComplete, validateTranscript, emptyTranscript, dialogueLines, transcriptLines, digestClip, audioStreams, workerRequirements } = loaded.exports;
        const id = 'a'.repeat(64), signal = new AbortController().signal;
        const analyzer = { modelIdentity: () => 'fixture', describeFrame: async () => ({ description: 'Grey field', shotType: 'detail' }), summarize: async () => ({ findings: [], tags: [] }) };
        const analyse = async (input, whisperx) => {
            const scratch = await fs.mkdtemp(join(root, 'scratch-')); let transcript;
            const report = await analyzeShot({ input, id, identity: await proxyIdentity(input), scratch, analyzer, whisperx, signal,
                publish: async (role, value) => { if (role === 'transcript') transcript = structuredClone(value); }, progress: () => {} });
            assert.ok(isComplete(report, id, await proxyIdentity(input)));
            assert.deepEqual((await fs.readdir(scratch)).filter(name => name.endsWith('.wav')), [], 'Extracted audio is removed as soon as it is used');
            return { report, transcript };
        };

        // Two stereo streams, so tracks 1 to 4. Each channel is a tone of its own, which shows which one was extracted.
        const movie = join(root, 'four.mov');
        await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=gray:s=32x32:r=2:d=4', '-f', 'lavfi', '-i', 'aevalsrc=0.5*sin(2*PI*200*t)|0.5*sin(2*PI*400*t):s=48000:d=4',
            '-f', 'lavfi', '-i', 'aevalsrc=0.5*sin(2*PI*800*t)|0.5*sin(2*PI*1600*t):s=48000:d=4', '-map', '0', '-map', '1', '-map', '2', '-c:v', 'libx264', '-c:a', 'pcm_s24le', movie]);
        const calls = join(root, 'calls.jsonl'), plan = join(root, 'plan.json'), python = join(root, 'python');
        await fs.writeFile(python, `#!${process.execPath}
const fs = require('node:fs'), plan = JSON.parse(fs.readFileSync(${JSON.stringify(plan)}));
const args = process.argv.slice(4);
if (args[0] === '--tracks') {
    if (!plan.holds) { console.error('No speech detector'); process.exit(3); }
    fs.writeFileSync(args[1], JSON.stringify({ tracks: plan.holds.map((holds, index) => ({ track: index + 1, stream: '0:a:' + (index >> 1), channel: index & 1,
        holds: Number.isInteger(holds) ? 'copy' : holds, copyOf: Number.isInteger(holds) ? holds : null, peakDb: -6, speechMs: 0 })) }));
} else {
    // The tone's frequency, from its zero crossings, names the channel.
    const wav = fs.readFileSync(args[1]), at = wav.indexOf('data') + 8; let crossings = 0;
    for (let i = at + 2; i + 1 < wav.length; i += 2) if ((wav.readInt16LE(i) < 0) !== (wav.readInt16LE(i - 2) < 0)) crossings++;
    const track = Math.round(Math.log2(crossings / 2 / 4 / 200)) + 1;
    fs.appendFileSync(${JSON.stringify(calls)}, track + '\\n');
    if (plan.broken === track) process.exit(4);
    const words = (plan.words[track] ?? []).map(([text, startMs, endMs]) => ({ text, startMs, endMs, score: 0.9 }));
    fs.writeFileSync(args[2], JSON.stringify({ engine: 'whisperx', version: '3.8.6', segments: words.map(word => ({ startMs: word.startMs, endMs: word.endMs, text: word.text, words: [word] })) }));
}
`, { mode: 0o755 });
        const fake = { python, script: 'unused', home: 'unused' };
        const run = async value => { await fs.writeFile(plan, JSON.stringify({ words: {}, ...value })); await fs.rm(calls, { force: true });
            const result = await analyse(movie, fake); return { ...result, transcribed: (await fs.readFile(calls, 'utf8')).trim().split('\n').map(Number) }; };

        // Track 1 with a safety copy is transcribed once.
        let result = await run({ holds: ['speech', 1, 'sound', 'silent'], words: { 1: [['Hello.', 500, 900]] } });
        assert.deepEqual(result.transcribed, [1]);
        assert.deepEqual(result.report.audioTracks.map(track => [track.track, track.stream, track.channel, track.holds, track.copyOf, track.transcribed]),
            [[1, '0:a:0', 0, 'speech', null, true], [2, '0:a:0', 1, 'copy', 1, false], [3, '0:a:1', 0, 'sound', null, false], [4, '0:a:1', 1, 'silent', null, false]]);
        assert.equal(result.transcript.stream, '0:a:0');
        assert.ok(!('otherTracks' in result.transcript) && !('channel' in result.transcript), 'The usual transcript is written as before');
        assert.deepEqual(result.report.audio, { stream: '0:a:0', channel: 'left', sampleRateHz: 48000 });

        // Speech only on track 4 becomes the main transcript.
        result = await run({ holds: ['silent', 'silent', 'sound', 'speech'], words: { 4: [['Right side.', 500, 900]] } });
        assert.deepEqual(result.transcribed, [4]);
        assert.deepEqual([result.transcript.stream, result.transcript.channel], ['0:a:1', 1]);
        assert.deepEqual([result.report.audio.stream, result.report.audio.channel], ['0:a:1', 'right']);
        assert.deepEqual(dialogueLines(result.transcript, id), [{ startMs: 500, endMs: 900, text: 'Right side.' }]);

        // A second voice is transcribed too. Words both tracks heard at the same moment are listed once.
        result = await run({ holds: ['speech', 1, 'speech', 'silent'], words: { 1: [['Ready?', 200, 700], ['Yes.', 3600, 3800]], 3: [['Ready?', 210, 705], ['Yes.', 1000, 1200]] } });
        assert.deepEqual(result.transcribed, [1, 3]);
        assert.deepEqual(result.transcript.otherTracks.map(other => [other.track, other.stream, other.channel]), [[3, '0:a:1', 0]]);
        assert.deepEqual(validateTranscript(result.transcript, id).map(cue => cue.text), ['Ready?', 'Yes.'], 'Subtitles stay with the main transcript');
        assert.deepEqual(dialogueLines(result.transcript, id), [{ startMs: 200, endMs: 700, text: 'Ready?' },
            { startMs: 1000, endMs: 1200, text: 'Yes.', track: 3 }, { startMs: 3600, endMs: 3800, text: 'Yes.' }]);
        assert.deepEqual(transcriptLines(result.transcript, id).map(line => [line.text, line.track, !!line.words]), [['Ready?', undefined, true], ['Yes.', 3, false], ['Yes.', undefined, true]]);
        const metadata = { originalFilename: 'A.MP4', recordedAt: '2026-12-07T10:00:00Z', dateSource: 'camera', dateConfidence: 'declared', metadata: { device: {}, frameRate: {}, resolution: {} },
            brand: null, production: 'P', scene: '', notes: '', tags: [], sequence: '', shot: '', take: null, camera: '', rank: null };
        const entryFor = report => digestClip({ metadata, insights: report, streams: null, paths: {}, exportedAt: '', warnings: [] }).audio;
        assert.deepEqual(entryFor(result.report).tracks.map(track => [track.track, track.holds, track.transcribed]), [[1, 'speech', true], [2, 'copy', false], [3, 'speech', true], [4, 'silent', false]]);
        const container = [{ label: 'Container and stream metadata', format: 'json', text: JSON.stringify({ streams: [{ index: 1, codec_type: 'audio' }, { index: 2, codec_type: 'audio' }] }) }];
        assert.deepEqual(audioStreams(container, ['0:a:1']).map(stream => stream.analysed), [false, true]);

        // A failed check, or a failed extra track, is reported and never costs the main transcript.
        result = await run({ words: { 1: [['Hello.', 500, 900]] } });
        assert.deepEqual(result.transcribed, [1]);
        assert.equal(result.report.status, 'complete-with-warnings');
        assert.match(result.report.warnings.join('\n'), /Only audio track 1 was checked for speech/);
        assert.equal(entryFor(result.report).tracks, null);
        result = await run({ holds: ['speech', 'speech', 'silent', 'silent'], broken: 2, words: { 1: [['Hello.', 500, 900]] } });
        assert.match(result.report.warnings.join('\n'), /Track 2 has speech that could not be transcribed/);
        assert.deepEqual(result.report.audioTracks.map(track => track.transcribed), [true, false, false, false]);

        // Transcripts from earlier versions stay valid, and a damaged extra track does not pass.
        assert.deepEqual(validateTranscript(emptyTranscript(id, 1000), id), []);
        assert.throws(() => validateTranscript({ ...emptyTranscript(id, 1000), stream: '0:v:0' }, id));
        assert.throws(() => validateTranscript({ ...emptyTranscript(id, 1000), otherTracks: [{ track: 2, stream: '0:a:0', channel: 1 }] }, id), /extra tracks/);

        if (process.env.SHOT_MANAGER_TEST_WHISPER === '1') {
            const { whisperx, missing } = await workerRequirements();
            assert.ok(whisperx, 'Set SHOT_MANAGER_WHISPERX_HOME to an installed WhisperX folder: ' + missing.join(', '));
            const say = (voice, file, text) => exec('/usr/bin/say', ['-v', voice, '-o', join(root, file), text]);
            await Promise.all([say('Samantha', 'one.aiff', 'The blue camera records a clear picture of the wooden desk beside the window.'),
                say('Daniel', 'two.aiff', 'Please move the heavy guitar case away from the front door.')]);
            const one = 'aresample=48000,volume=0.5,apad=whole_dur=14', two = 'aresample=48000,volume=0.5,adelay=7000,apad=whole_dur=14';
            const clip = async (name, graph) => { const file = join(root, name + '.mov');
                await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=gray:s=32x32:r=2:d=14', '-i', join(root, 'one.aiff'), '-i', join(root, 'two.aiff'),
                    '-filter_complex', `[1:a]${one}[a];[2:a]${two}[b];anoisesrc=a=0.0005:r=48000:d=14[n];${graph}[out]`, '-map', '0:v', '-map', '[out]', '-t', '14', '-c:v', 'libx264', '-c:a', 'pcm_s24le', file]);
                return file; };
            const timed = async file => { const started = performance.now(), value = await analyse(file, whisperx); return { ...value, ms: Math.round(performance.now() - started) }; };
            const safety = await timed(await clip('safety', '[b]anullsink;[a]asplit[x][y];[x]volume=6,alimiter=limit=0.9[loud];[y]volume=0.4[z];[z][n]amix=normalize=0[quiet];[loud][quiet]join=channel_layout=stereo'));
            assert.deepEqual(safety.report.audioTracks.map(track => track.holds), ['speech', 'copy'], 'A clipped track and its quieter safety');
            assert.ok(!safety.transcript.otherTracks);
            const voices = await timed(await clip('voices', '[n]anullsink;[a][b]join=channel_layout=stereo'));
            assert.deepEqual(voices.report.audioTracks.map(track => track.holds), ['speech', 'speech']);
            const lines = dialogueLines(voices.transcript, id);
            assert.match(lines.filter(line => !line.track).map(line => line.text).join(' '), /camera/i);
            assert.match(lines.filter(line => line.track === 2).map(line => line.text).join(' '), /guitar/i);
            const right = await timed(await clip('right', '[b]anullsink;[n][a]join=channel_layout=stereo'));
            assert.equal(right.transcript.channel, 1);
            assert.match(dialogueLines(right.transcript, id).map(line => line.text).join(' '), /camera/i);
            console.log(`PASS: real speech check and recognition. Safety ${safety.ms} ms, two voices ${voices.ms} ms, right only ${right.ms} ms.`);
        }
        console.log('PASS: safety copies are transcribed once, other voices and tracks are found, and older transcripts stay valid.');
    } finally { await fs.rm(root, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exit(1); });
