// Synthetic media and temporary local destinations only. Never consult the user's configuration.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const execute = require('node:util').promisify(require('node:child_process').execFile);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(test, message) { for (let i = 0; i < 1000; i++) { if (await test()) return; await sleep(20); } throw new Error(`Timed out: ${message}`); }

(async () => {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'shot-manager-proxy-check-')));
    let scanner, queue, proxies, catalogue, releaseThumbnail;
    try {
        const entry = join(root, 'entry.ts');
        await fs.writeFile(entry, ['server/proxies.ts', 'server/scanner.ts', 'server/ingestion.ts', 'server/library.ts', 'server/rsync.ts', 'server/catalogue.ts', 'server/transcript.ts'].map(file => `export * from ${JSON.stringify(join(__dirname, '..', file))};`).join('\n'));
        const { build } = await import('vite');
        const bundle = await build({ configFile: false, logLevel: 'silent', build: { ssr: true, write: false, rollupOptions: { input: entry, output: { format: 'cjs' } } } });
        const loaded = new (require('node:module'))(__filename, module); loaded.paths = module.paths;
        loaded._compile(bundle.output.find(item => item.type === 'chunk' && item.isEntry).code, __filename);
        const { ProxyQueue, ShotScanner, IngestQueue, inspectLibrary, inspectScratch, encodeProxy, rsyncFile, libraryFileIdentity, scratchFolder } = loaded.exports;
        const source = join(root, 'source'), library = join(root, 'library'), scratch = join(root, 'scratch');
        await Promise.all([source, library, scratch].map(path => fs.mkdir(path)));
        for (const [index, size] of ['1600x900', '900x1600', '1440x1440'].entries()) {
            await execute('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=c=${['blue', 'red', 'green'][index]}:s=${size}:r=30`, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '0.4', '-vf', 'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-c:a', 'aac', '-timecode', '01:02:03:00', join(source, `${index}.mov`)]);
        }
        const originals = await Promise.all((await fs.readdir(source)).map(async name => [name, await fs.readFile(join(source, name))]));
        const config = { version: 1, libraryPath: library, libraryMount: (await inspectLibrary(library)).mount, scratchPath: scratch, scratchMount: (await inspectLibrary(scratch)).mount };
        scanner = new ShotScanner(join(root, 'thumbs'), join(root, 'fingerprints'), join(root, 'drafts.json'));
        let encodeCount = 0, failNext = false;
        let activeShot, busyScan = false, holdEncode = false, partial;
        proxies = new ProxyQueue(scanner, async () => config, async (...args) => {
            assert.equal(require('node:path').dirname(args[0]), library);
            encodeCount++;
            if (holdEncode) {
                await fs.writeFile(args[1], 'local partial');
                partial = args[1];
                await new Promise(resolve => args[3].addEventListener('abort', resolve, { once: true }));
                args[3].throwIfAborted();
            }
            if (failNext) {
                failNext = false;
                throw new Error('Synthetic encoder failure');
            }
            if (!activeShot) {
                args[4](37);
                activeShot = (await catalogue.snapshot()).shots.find(shot => shot.id === args[2].id);
                busyScan = true;
                assert.match((await catalogue.refresh(true)).error, /Synthetic busy Library/);
                assert.equal(args[3].aborted, false, 'A failed background scan preserves an owned encode');
                await catalogue.refresh(true);
            }
            await encodeProxy(...args);
        });
        const inspect = async () => {
            if (busyScan) { busyScan = false; throw new Error('Synthetic busy Library'); }
            return inspectLibrary(library);
        };
        queue = new IngestQueue(scanner, async () => library, inspect, rsyncFile, proxies);
        let enabled = false;
        catalogue = new loaded.exports.LibraryCatalogue(scanner, async () => library, inspect, queue,
            undefined, undefined, undefined, undefined, undefined, proxies, async () => enabled);
        queue.onPublished = async (m, location, names) => {
            await catalogue.published(m, location, names);
            scanner.retireCommitted(m.id);
        };
        await queue.status();
        scanner.discover({ id: 'synthetic', path: source, name: 'Synthetic', type: 'folder', available: true, cameraModels: [] });
        await until(() => scanner.snapshot().shots.length === 3 && scanner.snapshot().shots.every(shot => shot.thumbnailStatus === 'ready'), 'thumbnails ready');
        const shots = scanner.snapshot().shots;
        const ids = shots.map(shot => shot.id);
        const review = await queue.preview(ids);
        assert.ok(review.clips.every(clip => clip.files.length === 4));
        await queue.submit(review.token, ids);
        await until(async () => !(await queue.status()).active, 'Commit without proxies');
        assert.deepEqual((await queue.status()).errors, []);
        assert.equal(scanner.snapshot().shots.length, 0);
        assert.equal(encodeCount, 0);
        assert.ok((await catalogue.refresh()).shots.every(shot => shot.mediaReadiness.state === 'empty'));
        await fs.rename(source, source + '-ejected');
        for (const id of ids) await fs.writeFile(join(library, id + '.transcript.json'), JSON.stringify(loaded.exports.emptyTranscript(id, 400)));
        enabled = true;
        proxies.inspectCapabilities = async () => ({python:'/usr/bin/python3',requirements:{cli:'unused',model:'unused'},missing:[]});
        await proxies.setWorkerEnabled(true);
        proxies.analyzer.describeFrame = async () => ({description:'Test frame',framing:null,angle:null});
        proxies.analyzer.summarize = async () => ({tags:[], findings:[]});
        await catalogue.refresh();
        await until(async () => (await catalogue.snapshot()).shots.every(shot => shot.libraryProxyReady), 'Library proxies published');
        assert.equal(encodeCount, 3);
        assert.equal(activeShot.mediaReadiness.state, 'claimed');
        assert.equal(activeShot.proxyState, 'encoding');
        assert.equal(activeShot.proxyPercent, 37);
        assert.equal(activeShot.editable, true);
        const first = shots[0];
        for (const shot of shots) {
            const { stdout } = await execute('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', join(library, `${shot.id}.proxy.mov`)]);
            const streams = JSON.parse(stdout).streams, video = streams.find(stream => stream.codec_type === 'video'), audio = streams.find(stream => stream.codec_type === 'audio');
            const expected = { '0.mov': [1280, 720], '1.mov': [720, 1280], '2.mov': [1280, 1280] }[shot.filename];
            assert.deepEqual([video.width, video.height], expected);
            assert.equal(video.codec_name, 'prores'); assert.equal(video.profile, 'Proxy'); assert.equal(video.pix_fmt, 'yuv422p10le');
            assert.equal(video.r_frame_rate, '30/1'); assert.equal(Number(video.nb_frames), 12);
            assert.equal(video.color_primaries, 'bt709'); assert.equal(video.color_transfer, 'bt709');
            assert.equal(video.tags.timecode, '01:02:03:00'); assert.equal(audio.channels, 2); assert.equal(audio.sample_rate, '48000');
        }
        await catalogue.refresh();
        assert.equal(encodeCount, 3, 'Existing completed proxies are reused');
        await fs.unlink(join(library, first.id + '.proxy.mov'));
        failNext = true;
        await catalogue.refresh(true);
        const readiness = async () => (await catalogue.snapshot()).shots.find(shot => shot.id === first.id).mediaReadiness;
        await until(async () => (await readiness()).state === 'unavailable', 'failed encode is visible');
        assert.equal((await readiness()).detail, 'Synthetic encoder failure');
        assert.ok(!(await fs.readdir(library)).includes(first.id + '.proxy.mov'));
        assert.equal((await catalogue.refresh()).shots.find(s => s.id === first.id).mediaReadiness.retryTask, 'proxy',
            'Routine scans leave failed proxies for manual retry');
        await catalogue.refresh(false, 'all');
        await until(async () => (await catalogue.snapshot()).shots.find(s => s.id === first.id).libraryProxyReady, 'explicit retry publishes proxy');
        assert.equal(encodeCount, 5);

        await fs.unlink(join(library, first.id + '.proxy.mov'));
        holdEncode = true;
        await catalogue.refresh(true);
        await until(() => !!partial, 'owned encoder has a local partial');
        enabled = false;
        await proxies.setWorkerEnabled(false);
        assert.equal(proxies.status().encoding, false);
        await assert.rejects(fs.stat(partial), { code: 'ENOENT' });
        await assert.rejects(fs.stat(require('node:path').dirname(partial)), { code: 'ENOENT' });
        const released = JSON.parse(await fs.readFile(join(library, first.id + '.processing.json'), 'utf8'));
        assert.ok(!released.claim && !released.error, 'Worker off releases the claim without recording an encode failure');
        await fs.rename(source + '-ejected', source);
        // Manual Stop leaves active thumbnail work intact and permits new thumbnails.
        const beforeFolder=join(root,'thumbnail-before'), afterFolder=join(root,'thumbnail-after');
        await fs.mkdir(beforeFolder);await fs.mkdir(afterFolder);
        for(const [folder,name,color] of [[beforeFolder,'before.mp4','gold'],[afterFolder,'after.mp4','pink']])
            await execute('ffmpeg',['-v','error','-f','lavfi','-i',`color=c=${color}:s=160x90:r=10`,'-t','0.3','-c:v','libx264',join(folder,name)]);
        const thumbnails=scanner.thumbnailQueue, extract=thumbnails.extract.bind(thumbnails);
        let thumbnailSignal;
        thumbnails.extract=async(...args)=>{
            if(args[0]===join(beforeFolder,'before.mp4')){
                thumbnailSignal=args[2];
                await new Promise((resolve,reject)=>{
                    const abort=()=>reject(new Error('Thumbnail fixture aborted'));
                    thumbnailSignal.addEventListener('abort',abort,{once:true});
                    releaseThumbnail=()=>{thumbnailSignal.removeEventListener('abort',abort);resolve();};
                });
            }
            return extract(...args);
        };
        scanner.discover({id:'thumbnail-before',path:beforeFolder,name:'Before',type:'folder',available:true,cameraModels:[]});
        await until(()=>!!releaseThumbnail,'active thumbnail before Stop');
        await queue.stop();
        assert.equal(thumbnailSignal.aborted,false,'Stop does not abort active thumbnail extraction');
        assert.equal(scanner.snapshot().shots.find(shot=>shot.filename==='before.mp4').thumbnailStatus,'pending');
        await queue.controlQueue('proxy',true);
        scanner.discover({id:'thumbnail-after',path:afterFolder,name:'After',type:'folder',available:true,cameraModels:[]});
        await until(()=>scanner.snapshot().shots.some(shot=>shot.filename==='after.mp4'&&shot.thumbnailStatus==='pending'),'new thumbnail queues after Stop');
        releaseThumbnail();
        await until(()=>['before.mp4','after.mp4'].every(name=>scanner.snapshot().shots.some(shot=>shot.filename===name&&shot.thumbnailStatus==='ready')),'active and newly queued thumbnails complete after Stop');
        thumbnails.extract=extract;
        assert.equal(proxies.status().paused,true,'Thumbnail completion does not resume proxy encoding');
        assert.equal((await queue.status()).tasks.proxiesRemaining, 0, 'Import never queues proxies');
        // Exercise cancellation of an actual FFmpeg child after it reports a frame.
        const abort = new AbortController();
        await assert.rejects(encodeProxy(join(source, first.filename), join(root, 'cancelled.partial'), first, abort.signal, () => abort.abort()), /stopped/);
        await assert.rejects(inspectScratch({ ...config, scratchPath: source }, [source]), /different folders/);
        await assert.rejects(inspectScratch({ ...config, scratchPath: '/Volumes/shot-manager-no-such-scratch' }, [source]), /not mounted/);
        const nestedRoot = join(root, 'nested-scratch');
        await fs.mkdir(nestedRoot);
        const nestedConfig = { ...config, scratchPath: nestedRoot, libraryPath: join(nestedRoot, scratchFolder, 'proxies') };
        const nestedStorage = await inspectScratch(nestedConfig, [source]);
        const sharedProxy = join(nestedStorage.directory, `${first.id}.proxy.mov`);
        await fs.writeFile(sharedProxy, 'synthetic completed proxy');
        assert.equal(await fs.readFile(sharedProxy, 'utf8'), 'synthetic completed proxy');
        for (const [name, bytes] of originals) assert.deepEqual(await fs.readFile(join(source, name)), bytes, 'Source footage untouched');
        console.log('PASS: Offline Commit and source ejection, Library-side ProRes dimensions/color/audio/timecode, proxy reuse, independent thumbnail processing, cancellation and scratch path safety.');
    } finally { releaseThumbnail?.(); await queue?.close(); await proxies?.close(); await catalogue?.close(); await scanner?.close(); await fs.rm(root, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
