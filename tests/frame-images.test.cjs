// Export frame images: one decoding pass and per-frame seeks pick the same pictures, from a synthetic proxy only.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const execute = require('node:util').promisify(require('node:child_process').execFile);

(async () => {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'shot-frames-check-')));
    try {
        const entry = join(root, 'fixture.ts');
        await fs.writeFile(entry, `export * from ${JSON.stringify(join(__dirname, '..', 'server/visualSampling.ts'))};`);
        const { build } = await import('vite');
        const bundle = await build({ configFile: false, logLevel: 'silent', build: { ssr: true, write: false,
            rollupOptions: { input: entry, output: { format: 'cjs' } } } });
        const Module = require('node:module');
        const loaded = new Module(__filename, module); loaded.paths = module.paths;
        loaded._compile(bundle.output.find(item => item.type === 'chunk' && item.isEntry).code, __filename);
        const { exportFrameImages, exportFrameKey, withFrameKey, frameKeyOf, frameKeyBytes } = loaded.exports;

        // A 12 second ProRes proxy whose picture starts 3 seconds in, as a recorder's timecode can make it.
        const proxy = join(root, 'proxy.mov');
        await execute('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30000/1001:d=12', '-c:v', 'prores_ks', '-profile:v', '0',
            '-pix_fmt', 'yuv422p10le', '-output_ts_offset', '3', proxy]);
        const { stdout } = await execute('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'csv=p=0', proxy]);
        const times = stdout.split(/\r?\n/).filter(Boolean).map(Number);
        const start = times[0];
        assert.ok(start > 2.9, 'The fixture picture starts late');
        // Analysis rounds each described frame's timestamp to milliseconds from the first picture.
        const picked = times.filter((_, index) => index % 11 === 0).map(time => Math.round((time - start) * 1000));
        const past = 20000;
        const bytes = (await fs.stat(proxy)).size;

        const progress = [];
        const pass = await exportFrameImages(proxy, [...picked, past], start, new AbortController().signal,
            { durationSeconds: 12, proxyBytes: bytes, progress: (done, total) => progress.push([done, total]) });
        assert.equal(pass.method, 'pass', 'Many frames close together are read in one pass');
        assert.deepEqual(pass.missing, [past], 'A time past the last picture has no image');
        assert.equal(pass.images.size, picked.length);
        assert.ok(progress.length >= picked.length, 'Progress is reported for each image');
        assert.ok(progress.every(([done, total], index) => total === picked.length + 1 && (!index || done >= progress[index - 1][0])), 'Progress only moves forward');

        const seek = await exportFrameImages(proxy, picked, start, new AbortController().signal);
        assert.equal(seek.method, 'seek', 'Without the proxy size, each frame is seeked');
        assert.equal(seek.images.size, picked.length);
        for (const timeMs of picked) assert.ok(pass.images.get(timeMs).equals(seek.images.get(timeMs)), `One pass and a seek pick the same picture at ${timeMs} ms`);

        // The seek path reports the end the same way: only the frame without a picture is left out.
        const end = await exportFrameImages(proxy, [picked[0], past], start, new AbortController().signal);
        assert.deepEqual([end.method, end.missing, [...end.images.keys()]], ['seek', [past], [picked[0]]], 'A seek past the last picture leaves out only that image');
        const afterLast = Math.ceil((times.at(-1) - start) * 1000) + 5;
        assert.deepEqual((await exportFrameImages(proxy, [afterLast], start, new AbortController().signal)).missing, [afterLast], 'A time inside the last picture but after its timestamp has no image');
        const broken = join(root, 'broken.mov');
        await fs.writeFile(broken, 'not a movie');
        await assert.rejects(exportFrameImages(broken, [0], 0, new AbortController().signal), /ffmpeg/, 'An unreadable proxy is a failure, not a missing picture');

        // Each frame differs from the next, so a wrong picture would not match.
        const [first, second] = picked;
        assert.ok(!pass.images.get(first).equals(pass.images.get(second)));

        // The key travels inside the JPEG, and the image still decodes.
        const key = exportFrameKey('16777220:1234:5678:999', first);
        assert.notEqual(key, exportFrameKey('16777221:1234:5678:999', second), 'Another frame has another key');
        assert.equal(key, exportFrameKey('99:1234:5678:999', first), 'Mounting the share again keeps the key');
        assert.notEqual(key, exportFrameKey('16777220:1234:5679:999', first), 'A replaced proxy changes the key');
        const keyed = withFrameKey(pass.images.get(first), key);
        assert.equal(frameKeyOf(keyed.subarray(0, frameKeyBytes)), key);
        assert.equal(frameKeyOf(pass.images.get(first).subarray(0, frameKeyBytes)), null, 'An image without a key is extracted again');
        const decoded = join(root, 'keyed.jpg');
        await fs.writeFile(decoded, keyed);
        await execute('ffmpeg', ['-v', 'error', '-i', decoded, '-f', 'null', '-']);
        console.log('Frame image checks passed.');
    } finally { await fs.rm(root, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
