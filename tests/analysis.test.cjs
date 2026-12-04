// Worker claims, publication and polling use a disposable Library. Only inference is stubbed.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { dirname, join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { randomUUID } = require('node:crypto');
const sleep = ms => new Promise(done => setTimeout(done, ms));

async function checkAnalysisSetup(TranscriptAnalyzer, root) {
    const previousPath = process.env.PATH, previousModels = process.env.SHOT_MANAGER_OLLAMA_MODELS;
    const bin = join(root, 'tools'), models = join(root, 'models');
    const manifest = join(models, 'manifests/registry.ollama.ai/library/qwen3/4b-instruct');
    const analyzer = new TranscriptAnalyzer();
    const warnings = [];
    analyzer.onWarning = message => warnings.push(message);
    try {
        await fs.mkdir(bin);
        process.env.PATH = bin;
        process.env.SHOT_MANAGER_OLLAMA_MODELS = models;
        assert.equal(await analyzer.available({ startServer: false }), false);
        assert.match(warnings[0], /brew install ollama/);
        assert.match(warnings[0], /qwen3:4b-instruct --installed/);
        assert.equal(await analyzer.available(), false);
        assert.equal(warnings.length, 1, 'Repeating a probe does not flood diagnostics');
        await fs.writeFile(join(bin, 'ollama'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
        assert.equal(await analyzer.available(), false);
        assert.doesNotMatch(warnings[1], /brew install ollama/);
        assert.match(warnings[1], /qwen3:4b-instruct --installed/);
        await fs.mkdir(dirname(manifest), { recursive: true });
        await fs.writeFile(manifest, '{}');
        assert.equal(await analyzer.available({ startServer: false }), true, 'An idle Worker checks setup without starting Ollama');
        await fs.unlink(join(bin, 'ollama'));
        assert.equal(await analyzer.available(), false);
        assert.match(warnings[2], /brew install ollama/);
        assert.doesNotMatch(warnings[2], /setup-resources/);
    } finally {
        analyzer.stop();
        if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
        if (previousModels === undefined) delete process.env.SHOT_MANAGER_OLLAMA_MODELS; else process.env.SHOT_MANAGER_OLLAMA_MODELS = previousModels;
    }
}

(async () => {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'shot-manager-analysis-')));
    let queue, worker, catalogue, scanner;
    let finish;
    try {
        const entry = join(root, 'entry.ts');
        await fs.writeFile(entry, ['server/catalogue','server/scanner','server/library','server/ingestion','server/proxies',
            'server/transcriptAnalysis','server/transcript','server/exportFiles','shared/analysis','shared/shots'].map(file =>
            'export * from ' + JSON.stringify(resolve(file + '.ts'))).join('\n'));
        const bundle = await (await import('vite')).build({ configFile: false, logLevel: 'silent', build: { ssr: true, write: false,
            rollupOptions: { input: entry, output: { format: 'cjs' } } } });
        const mod = new (require('node:module'))(__filename, module);
        mod.paths = module.paths;
        mod._compile(bundle.output.find(chunk => chunk.isEntry).code, __filename);
        await checkAnalysisSetup(mod.exports.TranscriptAnalyzer, root);
        const { analysisTags, emptyTranscript, emptyVideoMetadata, inspectLibrary, readExportOwner,
            LibraryCatalogue, ShotScanner, ProxyQueue, IngestQueue, analysisReadiness } = mod.exports;
        assert.deepEqual(analysisTags(JSON.stringify({ entries: ['audio troubleshooting', 'usb-c', 'audio/mic', 'café_録音'] })),
            ['audio','troubleshooting','usb','c','mic','café','録音']);
        for (const bad of [{entries:['a,b']},{entries:Array(9).fill('abc')},{entries:['four word long phrase']},{entries:[],extra:1}])
            assert.throws(() => analysisTags(JSON.stringify(bad)));
        assert.equal(analysisReadiness({ transcript: 'processing', other: 'error' }), 'error');
        const library = join(root, 'Library');
        await fs.mkdir(library);
        const source = join(root, 'original');
        await fs.writeFile(source, 'shot!');
        const id = await readExportOwner(source);
        const file = role => join(library, id + '.' + role);
        await fs.rename(source, file('source.mp4'));
        const metadata = { id, fingerprint:{value:id,algorithm:'sha256',scheme:'sampled-sha256-v2',fileSize:5,sampleBytes:262144,sampledBytes:5},
            originalFilename:'camera.mp4', bytes:5, recordedAt:'2026-01-01T00:00:00Z', dateSource:'camera', dateEvidence:'fixture', dateConfidence:'declared',
            durationSeconds:1, metadata:emptyVideoMetadata(), warnings:[], identity:null, project:null, scene:'', notes:'my note', tags:['audio'],
            ingestion:{completedAt:'2026-01-01T00:00:00Z',transfer:'rsync'}, extra:{keep:true} };
        const writeMeta = data => fs.writeFile(file('metadata.json'),JSON.stringify(data));
        metadata.metadata.frameRate.average = 30000 / 1001;
        const readMeta = async () => JSON.parse(await fs.readFile(file('metadata.json'),'utf8'));
        await writeMeta(metadata);
        await fs.writeFile(file('proxy.mov'),'proxy');
        await fs.writeFile(file('thumb.jpg'),Buffer.from([255,216,255,217]));
        const empty = emptyTranscript(id,1000);
        const speech = {...empty,outcome:'speech',executableSha256:'a'.repeat(64),recognition:{transcription:[
            {text:' Test',tokens:[{text:' Test',t_dtw:4}]}]}};
        await fs.writeFile(file('transcript.json'),JSON.stringify(empty));
        const inspect = () => inspectLibrary(library);
        scanner = new ShotScanner(join(root,'thumbnails'),undefined,join(root,'draft.json'));
        worker = new ProxyQueue(scanner,async()=>({version:1,libraryPath:library}));
        queue = new IngestQueue(scanner,async()=>library,inspect,undefined,worker);
        catalogue = new LibraryCatalogue(scanner,async()=>library,inspect,queue,undefined,undefined,undefined,undefined,undefined,worker,async()=>true);
        let calls=0, capable=false, fail=true;
        worker.analyzer.available = async () => capable;
        worker.analyzer.analyze = async () => {
            calls++;
            await new Promise(done => { finish=done; });
            if (fail) throw Error('Synthetic inference failure');
            return calls===3 ? [] : ['audio','café','troubleshooting'];
        };
        const refresh = async () => (await catalogue.refresh(true)).shots[0];
        async function finishInference() {
            for (let i = 0; i < 200 && !finish; i++) await sleep(25);
            assert.ok(finish, 'Worker started inference within five seconds');
            finish();
            finish = undefined;
        }
        async function until(state) {
            for(let i=0;i<100;i++) {
                const row = await refresh();
                if(row.analysisTasks.transcript===state) return row;
                await sleep(25);
            }
            throw Error('Timed out waiting for analysis '+state);
        }
        const noSpeech = await refresh();
        assert.equal(noSpeech.analysisTasks.transcript,'complete');
        assert.equal(noSpeech.hasInsights, false, 'A shot with no speech has no insights');
        await catalogue.retryAnalysis(id);
        assert.equal(calls,0);
        await fs.writeFile(file('transcript.json'),JSON.stringify(speech));
        assert.equal((await refresh()).analysisTasks.transcript,'pending');
        const location = await inspect();
        const tokens = [randomUUID(),randomUUID()];
        const claims = await Promise.all(tokens.map(token=>catalogue.analyzing.change(location,id,'claim',token)));
        assert.deepEqual([...claims].sort(),[false,true]);
        await catalogue.analyzing.change(location,id,'release',tokens[claims.indexOf(true)]);
        capable=true;
        const active=await until('processing');
        assert.equal(active.mediaReadiness.state,'filled');
        assert.equal(active.editable,true);
        await finishInference();
        const failed=await until('error');
        assert.equal(failed.mediaReadiness.state,'filled');
        assert.equal(failed.ingestState,undefined);
        await catalogue.refresh(); await refresh();
        assert.equal(calls,1,'Failed analysis stays dropped across refreshes');
        fail=false;
        await catalogue.retryAnalysis(id);
        await until('processing');
        await finishInference();
        const done=await until('complete');
        assert.equal(done.hasInsights, true);
        assert.deepEqual((await readMeta()).tags,['audio','café','troubleshooting']);
        assert.equal((await readMeta()).metadata.frameRate.average, metadata.metadata.frameRate.average);
        assert.deepEqual((await readMeta()).extra,{keep:true});
        assert.deepEqual(done.organization.tags,(await readMeta()).tags);
        await writeMeta({...await readMeta(),tags:['audio']});
        assert.equal((await refresh()).analysisTasks.transcript,'complete');
        assert.equal(calls,2,'Manual tag removal leaves analysis complete');
        const review=await catalogue.previewReprocess([id]);
        await catalogue.submitReprocess(review.token,[id],['transcript']);
        assert.equal((await refresh()).analysisTasks.transcript,'pending');
        assert.deepEqual((await readMeta()).tags,['audio']);
        await fs.writeFile(file('transcript.json'),JSON.stringify(speech));
        await until('processing');
        await finishInference();
        assert.equal((await until('complete')).hasInsights, false, 'Existing tags do not turn an empty analysis into insights');
        await refresh();
        assert.equal(calls,3,'An empty generated list counts as complete');
        const restart = await catalogue.previewReprocess([id]);
        await catalogue.submitReprocess(restart.token,[id],['transcript']);
        await fs.writeFile(file('transcript.json'),JSON.stringify(speech));
        await until('processing');
        const inFlight = await catalogue.previewReprocess([id]);
        await catalogue.submitReprocess(inFlight.token,[id],['transcript']);
        capable = false;
        await finishInference();
        await fs.writeFile(file('transcript.json'),JSON.stringify(speech));
        await until('pending');
        assert.deepEqual((await readMeta()).tags,['audio','café','troubleshooting'],
            'The running analysis can publish tags while the replacement transcript stays eligible');
        console.log('PASS: independent analysis claims, readiness, backfill, retry, Unicode tags, manual edits and retranscription.');
    } finally {
        finish?.(); await worker?.close(); await queue?.close(); await catalogue?.close(); await scanner?.close();
        await fs.rm(root,{recursive:true,force:true});
    }
})().catch(error=>{console.error(error);process.exitCode=1;});
