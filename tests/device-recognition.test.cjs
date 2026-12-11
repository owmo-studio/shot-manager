// Device recognition from file names and stream shape, for recorders that embed no device metadata.
const assert = require('node:assert/strict');
const { resolve } = require('node:path');

(async () => {
    const bundle = await (await import('vite')).build({ configFile: false, logLevel: 'silent', build: {
        ssr: true, write: false, rollupOptions: { input: resolve('server/videoMetadata.ts'), output: { format: 'cjs' } },
    } });
    const loaded = new (require('node:module'))(__filename, module); loaded.paths = module.paths;
    loaded._compile(bundle.output.find(item => item.type === 'chunk' && item.isEntry).code, __filename);
    const { normalizeVideoMetadata } = loaded.exports;
    const embedded = { tracks: [], warnings: [] };
    const wav = (codec = 'pcm_f32le', rate = '48000', extra = []) => ({
        streams: [{ codec_type: 'audio', codec_name: codec, sample_rate: rate, channels: 1 }, ...extra], format: { format_name: 'wav' } });
    const device = (filename, info = wav()) => normalizeVideoMetadata(info, embedded, null, filename).metadata.device;

    const tx2 = device('VM40-TX2-00059.wav');
    assert.equal(tx2.manufacturer, 'Comica');
    assert.equal(tx2.model, 'VM40');
    assert.match(tx2.evidence, /transmitter TX2/);
    assert.match(device('vm40-tx1-00001.WAV').evidence, /transmitter TX1/, 'Case does not matter');
    assert.equal(device('VM40-TX2-00059.wav', wav('pcm_s24le')).model, null, '24-bit integer audio is not the VM40 signature');
    assert.equal(device('VM40-TX2-00059.wav', wav('pcm_f32le', '44100')).model, null, 'Other sample rates are not recognised');
    assert.equal(device('VM40-TX2-00059 copy.wav').model, null, 'Renamed files are not recognised');
    assert.equal(device('VM40-TX2.wav').model, null);
    assert.equal(device('Interview.wav').model, null);
    assert.equal(device('VM40-TX2-00059.wav', wav('pcm_f32le', '48000', [{ codec_type: 'video', codec_name: 'h264' }])).model, null, 'Video files are not recognised');
    console.log('PASS: Comica VM40 recognition requires its filename and 48 kHz 32-bit float audio.');
})().catch(error => { console.error(error); process.exitCode = 1; });
