// Two independently configured application backends, one disposable local Library.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join, resolve } = require('node:path');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const sleep = ms => new Promise(done => setTimeout(done, ms));
async function until(read, label) {
    for (let i = 0; i < 200; i++) {
        const result = await read();
        if (result) return result;
        await sleep(75);
    }
    throw new Error('Timed out waiting for ' + label);
}

(async () => {
    const root = await fs.realpath(await fs.mkdtemp(join(require('node:os').tmpdir(), 'shot-manager-peer-test-')));
    const servers = [];
    try {
        const { provisionWorker, workerEnv } = require('./worker-fixture.cjs');
        const speech = process.env.SHOT_MANAGER_TEST_WHISPER === '1';
        if (!speech) {
            provisionWorker(root);
            Object.assign(process.env, workerEnv(root, process.env.PATH));
        }
        const entry = join(root, 'test.ts');
        await fs.writeFile(entry, ['server/app.ts','server/proxies.ts','server/transcriptAnalysis.ts', 'server/library.ts', 'server/libraryProcessing.ts', 'server/transcript.ts'].map(file =>
            'export * from ' + JSON.stringify(resolve(file)) + ';').join('\n'));
        const bundle = await (await import('vite')).build({configFile:false, logLevel:'silent', build:{ssr:true,write:false,
            rollupOptions:{input:entry, external:['fastify'], output:{format:'cjs'}}}});
        const moduleFile = new (require('node:module'))(__filename, module);
        moduleFile.paths = module.paths;
        moduleFile._compile(bundle.output.find(chunk => chunk.isEntry).code, __filename);
        const { createServer, inspectLibrary, readProcessing, ProcessingStore } = moduleFile.exports;
        if (!speech) {
            const {ProxyQueue, TranscriptAnalyzer} = moduleFile.exports;
            ProxyQueue.prototype.inspectCapabilities = async () => ({requirements:{whisperx:{python:'unused',script:'unused',home:'unused'}}, missing:[]});
            TranscriptAnalyzer.prototype.describeFrame = async () => ({description:'A colored test frame.',shotType:'detail'});
            TranscriptAnalyzer.prototype.summarize = async () => ({tags:[],findings:[]});
        }
        const library = join(root, 'Library'), source = join(root, 'Source'), destination = join(root, 'Export');
        for (const path of [library, source, destination]) await fs.mkdir(path);
        const location = await inspectLibrary(library);
        async function peer(name, initiallyEnabled = false) {
            const dir = join(root, name); await fs.mkdir(dir);
            const file = join(dir, 'configuration.json');
            const config = {version:1,libraryPath:library,libraryMount:location.mount};
            const setWorker = enabled => fs.writeFile(file, JSON.stringify({...config,workerMode:enabled}));
            await setWorker(initiallyEnabled);
            const processingErrors = [];
            const server = createServer(name, undefined, join(dir,'thumbnails'),join(dir,'fingerprints'),join(dir,'drafts.json'),file,
                undefined, undefined, (operation, message, shot) => {
                    if (operation === 'Processing') processingErrors.push({ message, shot });
                });
            servers.push(server);
            const request = async (url, payload, method = payload ? 'POST' : 'GET') => {
                const response = await server.inject({ method, url:'/api/' + url, headers:{authorization:'Bearer ' + name}, payload });
                if (response.statusCode === 204) return;
                assert.equal(response.statusCode, 200, response.body);
                return response.json();
            };
            const post = (url, payload) => server.inject({ method:'POST', url:'/api/' + url, headers:{authorization:'Bearer ' + name}, payload });
            return { request, post, processingErrors, setWorker: async enabled => { await setWorker(enabled); await request('work/configure', {}); } };
        }
        if (!speech) {
            const proto = moduleFile.exports.ProxyQueue.prototype;
            const inspect = proto.inspectCapabilities;
            let probing, resume;
            const started = new Promise(resolve => { probing = resolve; });
            const gate = new Promise(resolve => { resume = resolve; });
            proto.inspectCapabilities = async function () { probing(); await gate; return inspect.call(this); };
            const restarting = await peer('restarting', true);
            const health = restarting.request('health');
            try {
                await started;
                assert.ok(await Promise.race([health.then(() => true), sleep(1000).then(() => false)]),
                    'A saved Worker setting and a slow model check must not block backend startup');
            } finally {
                resume();
                await health;
                proto.inspectCapabilities = inspect;
                await servers.pop().close();
            }
        }
        const laptop = await peer('laptop');
        if (speech) await exec('/usr/bin/say', ['-v', 'Samantha', '-o', join(root,'speech.aiff'), 'The blue camera records a clear picture.']);
        for (const color of ['blue','green','red','yellow']) {
            const audio = speech && color === 'yellow';
            await exec('ffmpeg',['-v','error','-f','lavfi','-i','color=c=' + color + ':s=160x90:r=10',
                ...(audio ? ['-itsoffset','2','-i',join(root,'speech.aiff'),'-timecode','01:00:00:00'] : []),
                '-t',audio ? '8' : '0.5','-c:v','libx264',join(source,color+'.mp4')]);
        }
        await laptop.request('workspace/discover',{path:source});
        const clips = await until(async () => {
            const { shots } = await laptop.request('shots');
            return shots.length === 4 && shots.every(s => s.hasThumbnail) && shots;
        },'camera footage');
        const ids = clips.map(shot => shot.id).sort();
        const submit = async (peer, review, start, ids) => {
            const {token} = await peer.request(review,{shotIds:ids});
            return peer.request(start,{token,shotIds:ids});
        };
        await submit(laptop, 'ingestion/review', 'ingestion', ids);
        await until(async()=>!(await laptop.request('ingestion')).active,'offline Commit');
        assert.deepEqual((await laptop.request('shots')).shots,[]);
        await fs.rename(source,source+'-ejected');
        const proxyReady = clips.find(shot => shot.filename === 'yellow.mp4').id;
        const [ready, ordinary, waiting] = ids.filter(id => id !== proxyReady);
        assert.ok((await laptop.request('library')).shots.every(s=>s.mediaReadiness.state==='empty'));
        // Model a previously processed Library clip.
        await exec('ffmpeg',['-v','error','-i',join(library,ready+'.source.mp4'),'-c:v','prores_ks','-profile:v','0',join(library,ready+'.proxy.mov')]);
        // Reopen a v1.4.0 clip that has only its previously published proxy.
        await exec('ffmpeg',['-v','error','-i',join(library,proxyReady+'.source.mp4'),'-c:v','prores_ks','-profile:v','0',join(library,proxyReady+'.proxy.mov')]);
        for (const id of [waiting, ready]) await fs.writeFile(join(library, id+'.transcript.json'),
            JSON.stringify(moduleFile.exports.emptyTranscript(id, 500)));
        require('./insights-fixture.cjs').completeAnalysis(library,ready);
        const before = await fs.stat(join(library, proxyReady+'.proxy.mov'));
        const mini = await peer('mini');
        await mini.request('library/refresh',{});
        assert.equal((await mini.request('ingestion')).work.libraryProcessingCount, 3,
            'An offline Worker sees the two pending proxies and one queued Analysis');
        const peerAnalysis = new ProcessingStore(async () => location, 90000, 'analysis');
        const claim = require('node:crypto').randomUUID();
        assert.ok(await peerAnalysis.change(location, proxyReady, 'claim', claim, '', proxyReady+'.source.mp4'));
        const peerShot = (await mini.request('library/refresh', {})).shots.find(shot => shot.id === proxyReady);
        assert.equal(peerShot.remoteAnalysis, true);
        assert.equal((await mini.request('ingestion')).work.libraryProcessingCount, 3, 'A peer claim counts exactly once');
        await mini.request('work/queue', {queue:'proxy',pause:true});
        await mini.request('library/refresh', {});
        assert.equal((await mini.request('ingestion')).work.libraryProcessingCount, 3, 'Pausing local Processing preserves the Library count');
        assert.ok(await peerAnalysis.change(location, proxyReady, 'release', claim));
        const editScene = async value => {
            await mini.request('library/organization',{shotIds:[waiting],action:{field:'scene',operation:'set',value}},'PATCH');
            await submit(mini,'library/review','library/commit',[waiting]);
            await until(async()=>!(await mini.request('ingestion')).active,'remote metadata Commit');
        };
        await editScene('12');
        const {token:destinationToken} = await laptop.request('sync/destinations',{path:destination});
        const startExport = async shotIds => {
            const {token,clips} = await laptop.request('sync/review',{destinationToken,shotIds});
            assert.ok(clips.every(c=>!c.issue)); assert.equal(clips[0].waiting,true);
            await laptop.request('sync/start',{token,shotIds});
        };
        await startExport([ordinary]);
        await laptop.request('workspace/cancel',{shotIds:[ordinary],kind:'sync'});
        await until(async()=>!Object.keys((await readProcessing(location,ordinary)).requests).length,'request withdrawal');
        await startExport([waiting,proxyReady,ready]);
        await until(async()=> (await fs.readdir(join(destination,'Media','Metadata')).catch(()=>[])).includes('resolve-import.csv'),'ready clip passes waiting clip');
        assert.ok(!(await fs.readdir(join(destination,'Media'))).includes(proxyReady+'.mp4'));
        assert.ok(!(await fs.readdir(join(destination,'Media'))).includes(waiting+'.mp4'));
        const local = (await laptop.request('library')).shots.find(s=>s.id===waiting);
        assert.equal(local.editable,false);
        assert.equal((await mini.request('library')).shots.find(s=>s.id===waiting).editable,true);
        await editScene('13');
        const pulled = (await laptop.request('library/refresh',{})).shots.find(s=>s.id===waiting);
        assert.equal(pulled.organization.scene,'13'); assert.equal(pulled.ingestState,'queued');
        await editScene('14');
        // Cross the request heartbeat with a busy record while Export waits.
        const change = ProcessingStore.prototype.change, now = Date.now;
        let missedPriority = false;
        try {
            ProcessingStore.prototype.change = async function (location, id, op, ...args) {
                if (id === waiting && op === 'request') {
                    missedPriority = true;
                    throw new Error('Synthetic processing record read failure');
                }
                return change.call(this, location, id, op, ...args);
            };
            Date.now = () => now() + 21000;
            await until(() => missedPriority, 'failed priority renewal');
            assert.equal((await laptop.request('library')).shots.find(s=>s.id===waiting).ingestState, 'queued');
        } finally { Date.now = now; ProcessingStore.prototype.change = change; }
        const oldError = 'Synthetic analysis failure';
        await fs.writeFile(join(library, proxyReady+'.analyzing.json'), JSON.stringify({version:1, requests:{}, error:oldError}));
        assert.equal((await mini.request('library/refresh', {})).shots.find(s=>s.id===proxyReady).mediaReadiness.detail, oldError);
        await mini.setWorker(true);
        assert.equal((await fs.stat(join(library,proxyReady+'.proxy.mov'))).ino,before.ino);
        await mini.request('library/'+proxyReady+'/processing/retry',{});
        await mini.request('library/refresh', {});
        await until(async()=>!(await laptop.request('ingestion')).active,'automatic Export');
        assert.deepEqual((await laptop.request('ingestion')).errors,[]);
        assert.deepEqual(mini.processingErrors, [],
            'Only the failed attempt is logged, once, across polling and a successful retry');
        const csv = await exec('python3',['-c',
            'import csv,json,sys;print(json.dumps(list(csv.DictReader(open(sys.argv[1])))))',join(destination,'Media','Metadata','resolve-import.csv')]);
        const rows = JSON.parse(csv.stdout);
        assert.equal(rows.length,3);
        assert.equal((await fs.stat(join(library, proxyReady+'.proxy.mov'))).ino, before.ino);
        const afterRestart = await peer('restart');
        const reopened = (await afterRestart.request('library/refresh', {})).shots.find(s => s.id === proxyReady);
        assert.equal(reopened.transcriptState, speech ? 'speech' : 'empty');
        assert.equal(reopened.mediaReadiness.state, 'filled');
        if (speech) {
            const srt = await fs.readFile(join(destination, 'Media', 'Subtitles', proxyReady+'.srt'), 'utf8');
            assert.match(srt, /01:00:0/);
            assert.match(srt, /camera/i);
        } else assert.ok(!(await fs.readdir(join(destination, 'Media'))).includes('Subtitles'));
        assert.equal(rows.find(row=>row['File Name']===waiting+'.mp4').Scene,'14', 'Shot Manager Scene has its own column');
        assert.ok(!(await fs.readdir(join(destination, 'Media'))).includes(ordinary+'.mp4'));
        await until(async()=> (await fs.readdir(library)).includes(ordinary+'.proxy.mov'),'ordinary job completes');
        assert.equal((await require('./digest.cjs').readExportedDigest(destination)).clips[waiting].attributes.scene,'14');
        await mini.setWorker(false);
        const [reviewed] = await Promise.all([1, 2].map(() => laptop.request('library/reprocess/review', {shotIds:[proxyReady,ready]})));
        assert.deepEqual(await laptop.request('library/reprocess', {token:reviewed.token,shotIds:[proxyReady]}), {shots:1}, 'Rebuild continues in the background');
        const spent = await laptop.post('library/reprocess', {token:reviewed.token,shotIds:[proxyReady]});
        assert.equal(spent.statusCode, 409, 'A rejected review changed nothing, so the app must not report an unknown outcome');
        assert.match(spent.json().message, /nothing was changed.*review/i);
        await until(async()=> (await laptop.request('library')).shots.find(s => s.id === proxyReady)?.proxyState === 'missing', 'background Rebuild clears the proxy');
        const reset = (await laptop.request('library')).shots.find(s => s.id === proxyReady);
        assert.equal(reset.proxyState,'missing');
        assert.equal(reset.transcriptState,'missing');
        assert.equal(reset.pendingProxy,false);
        assert.ok(await fs.stat(join(library,ready+'.proxy.mov')));
        assert.ok(await fs.stat(join(library,ready+'.transcript.json')));
        const fresh = join(root,'fresh-export');
        await fs.mkdir(fresh);
        const freshDestination = await laptop.request('sync/destinations',{path:fresh});
        const nextExport = await laptop.request('sync/review',{destinationToken:freshDestination.token,shotIds:[proxyReady]});
        assert.equal(nextExport.clips[0].waiting,true);
        await laptop.request('sync/start',{token:nextExport.token,shotIds:[proxyReady]});
        // The digest records the export as running from the start. No media or CSV row is written until the shot is ready.
        const pending = await require('./digest.cjs').readExportedDigest(fresh);
        assert.equal(pending.export.complete,false);
        assert.deepEqual(pending.export.sessions.map(({status,exported,notExported})=>[status,exported,notExported.map(item=>item.clip)]),[['running',0,[proxyReady]]]);
        assert.deepEqual(pending.clips,{});
        const written = (await fs.readdir(fresh,{recursive:true,withFileTypes:true})).filter(entry=>!entry.isDirectory()).map(entry=>entry.name);
        assert.deepEqual(written,['digest.json'],'A waiting Export copies nothing');
        // The other Mac rebuilds both results for the waiting Export.
        await mini.setWorker(true);
        await until(async () => (await mini.request('library')).shots.find(s => s.id === proxyReady)?.mediaReadiness.state === 'filled','remote reprocessing');
        await until(async () => !(await laptop.request('ingestion')).active,'Export after peer reprocessing');
        assert.deepEqual((await laptop.request('ingestion')).errors,[]);
        assert.ok(await fs.stat(join(fresh,'Media','Metadata','resolve-import.csv')));
        assert.equal((await require('./digest.cjs').readExportedDigest(fresh)).export.complete,true);
        const regenerated = (await laptop.request('library')).shots.find(s => s.id === proxyReady);
        assert.equal(regenerated.transcriptState,reopened.transcriptState);
        assert.equal(regenerated.ingestState, undefined);
        assert.equal(regenerated.mediaReadiness.state, 'filled');
        assert.equal(regenerated.remoteProxy || regenerated.remoteAnalysis, false);
        console.log('PASS: two peers, source ejection, independent metadata, FIFO processing, cancellation, mixed Export, latest Scene and offline reprocessing with remote pickup.');
    } finally {
        for (const server of servers.reverse()) await server.close();
        await fs.rm(root,{recursive:true,force:true});
    }
})().catch(error=>{console.error(error);process.exitCode=1});
