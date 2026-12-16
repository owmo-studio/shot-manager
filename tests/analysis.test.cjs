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
    const analyzer = new TranscriptAnalyzer();
    const warnings = [];
    analyzer.onWarning = message => warnings.push(message);
    try {
        await fs.mkdir(bin);
        process.env.PATH = bin;
        process.env.SHOT_MANAGER_OLLAMA_MODELS = models;
        assert.equal(await analyzer.available({ startServer: false }), false);
        assert.match(warnings[0], /ollama.*qwen3:4b-instruct.*qwen3-vl/i);
        assert.equal(await analyzer.available(), false);
        assert.equal(warnings.length, 1);
        await fs.writeFile(join(bin, 'ollama'), '#!/bin/sh\nexit 1\n', {mode: 0o755});
        const blob = '0'.repeat(64);
        await fs.mkdir(join(models,'blobs'), {recursive:true});
        await fs.writeFile(join(models,'blobs','sha256-'+blob),'fixture');
        const file = {digest:'sha256:'+blob,size:7};
        for (const name of ['qwen3','qwen3-vl']) {
            const dest = join(models,'manifests/registry.ollama.ai/library',name,'4b-instruct');
            await fs.mkdir(dirname(dest), {recursive:true});
            await fs.writeFile(dest,JSON.stringify({config:file,layers:[file]}));
        }
        assert.equal(await analyzer.available({startServer:false}),true);
        await fs.unlink(join(models,'blobs','sha256-'+blob));
        assert.equal(await analyzer.available({startServer:false}),false,'Incomplete models disable analysis');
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
            'server/transcriptAnalysis','server/tagJudge','server/workerPython','server/shotAnalysis','server/transcript','server/exportFiles','shared/analysis','shared/shots'].map(file =>
            'export * from ' + JSON.stringify(resolve(file + '.ts'))).join('\n'));
        const bundle = await (await import('vite')).build({ configFile: false, logLevel: 'silent', build: { ssr: true, write: false,
            rollupOptions: { input: entry, output: { format: 'cjs' } } } });
        const mod = new (require('node:module'))(__filename, module);
        mod.paths = module.paths;
        mod._compile(bundle.output.find(chunk => chunk.isEntry).code, __filename);
        await checkAnalysisSetup(mod.exports.TranscriptAnalyzer, root);
        const analyzer = new mod.exports.TranscriptAnalyzer();
        analyzer.address = 'http://fixture.invalid';
        const originalFetch = global.fetch;
        const summarize = () => analyzer.summarize([{source:'visual', index:0, text:'Fixture'}], new AbortController().signal);
        try {
            const budgets = [];
            let answer = '{"nominations":[]}';
            let reasons = ['length','length'];
            global.fetch = async (_url, options) => {
                budgets.push(JSON.parse(options.body).options.num_predict);
                const reason = reasons.shift();
                assert.ok(reason, 'Unexpected extra model request');
                return Response.json({done:true, done_reason:reason,
                    message:{content:reason === 'stop' ? answer : '{"nominations":['}});
            };
            await assert.rejects(summarize(), /4096-token output limit/);
            assert.deepEqual(budgets, [1400,4096]);
            reasons = ['length','stop']; budgets.length = 0;
            assert.deepEqual((await summarize()).tags, []);
            assert.deepEqual(budgets, [1400,4096]);
            reasons = ['unload']; budgets.length = 0;
            await assert.rejects(summarize(), /incomplete result/);
            assert.deepEqual(budgets, [1400]);
            const frame = join(root, 'vision-test.jpg');
            await fs.writeFile(frame, 'fixture');
            reasons = ['length','stop']; budgets.length = 0;
            answer = '{"description":"A keyboard.","shotType":" Detail "}';
            assert.deepEqual(await analyzer.describeFrame(frame, new AbortController().signal),
                {description:'A keyboard.',shotType:'detail'});
            assert.deepEqual(budgets, [1400,4096]);
            reasons = ['stop']; budgets.length = 0;
            answer = '{"description":"A software window.","shotType":"wide"}';
            await assert.rejects(analyzer.describeFrame(frame, new AbortController().signal), /no shot type/);
            assert.deepEqual(budgets,[1400], 'A shot type outside the list fails the frame');
            reasons = ['length','length']; budgets.length = 0;
            await assert.rejects(analyzer.describeFrame(frame, new AbortController().signal), /4096-token output limit/);
            assert.deepEqual(budgets, [1400,4096]);
        } finally { global.fetch = originalFetch; }
        const { judgeTags, validTagSelection, emptyTranscript, emptyVideoMetadata, inspectLibrary, readExportOwner,
            LibraryCatalogue, ShotScanner, ProxyQueue, IngestQueue, analysisReadiness } = mod.exports;
        const sources = ['dialogue','visual'];
        const entries = [['usb-c','audio troubleshooting','audio/mic','café_録音','camera','cough'], ['camera','stand','guitar','lamp','blue','doors and drawers']];
        const evidence = sources.flatMap((source,i) => entries[i].map((text,index) => ({source,index,text:'Observation: '+text})));
        let pass = 0;
        const judged = await judgeTags(evidence, async (prompt,schema,input) => {
            const rows = JSON.parse(input);
            if (schema.properties.nominations) {
                const i = pass++;
                assert.deepEqual(rows.map(r=>r.text),evidence.filter(e=>e.source===sources[i]).map(e=>e.text));
                return JSON.stringify({nominations:entries[i].map((entry,ref)=>({ref,entry,importance:1,description:'Model interpretation'}))});
            }
            assert.equal(rows.find(r=>r.term==='camera').evidence.length,2);
            assert.ok(rows.every(r=>r.evidence.every(e=>e.text.startsWith('Observation:'))));
            const grades=Object.fromEntries(rows.map(r=>[r.term,r.term==='cough' ? 0 : 5]));
            return JSON.stringify({grades,preferred:['usb-c','stand']});
        });
        assert.equal(pass,2,'Only dialogue and visual evidence is nominated');
        assert.equal(judged.tagJudge.version,3);
        assert.equal(judged.tagJudge.selectedEntries.length,10);
        assert.ok(judged.tagJudge.selectedEntries.includes('doors and drawers'));
        assert.deepEqual(judged.tags,['usbc','stand','audio','troubleshooting','mic','blue','café','録音','camera','doors','drawers','guitar','lamp'],
            'Filler words are left out, and a one-character hyphen part joins its word');
        assert.ok(validTagSelection(judged));
        assert.ok(!validTagSelection({...judged,tags:[...judged.tags.slice(0,10),'and',...judged.tags.slice(10)]}),
            'A version 3 selection must not keep filler words');
        const version2 = ['usb','c','stand','audio','troubleshooting','mic','blue','café','録音','camera','doors','drawers','guitar','lamp'];
        assert.ok(validTagSelection({...judged,tagJudge:{...judged.tagJudge,version:2},tags:version2}),
            'Version 2 selections published before the hyphen rule stay valid');
        assert.ok(!validTagSelection({...judged,tagJudge:{...judged.tagJudge,version:2}}));
        const legacyJudge = {...judged.tagJudge,version:1};
        assert.ok(validTagSelection({...judged,tagJudge:legacyJudge,tags:[...version2.slice(0,11),'and',...version2.slice(11)]}),
            'Version 1 selections published before the filler filter stay valid');
        assert.equal(judged.tagJudge.candidates.find(c=>c.entry==='cough').score,0);
        assert.equal(judged.tagJudge.candidates.find(c=>c.entry==='camera').findingIndexes.length,2);
        for (const corrupt of [
            s=>s.tags.pop(), s=>s.tagJudge.candidates[0].findingIndexes=[99],
            s=>s.tagJudge.selectedEntries[0]='cough', s=>s.tagJudge.selectedEntries.push('eleventh'),
        ]) {const broken=structuredClone(judged);corrupt(broken);assert.equal(validTagSelection(broken),false);}
        // Talk about the recording itself is never a tag, and evidence from the ends of a shot is marked for the model.
        const takeTalk = [{source:'dialogue',index:0,text:'Okay, A camera started.',edge:true},{source:'dialogue',index:1,text:'This bracket holds the light. Just filming B-roll.'},
            {source:'visual',index:0,text:'A man in a black t-shirt holds a bracket.'}];
        const seen = [];
        const filtered = await judgeTags(takeTalk, async (prompt,schema,input) => {
            const rows = JSON.parse(input);
            if (schema.properties.nominations) {
                seen.push(...rows);
                const speech = rows[0].text.startsWith('Okay');
                if (speech) assert.match(prompt, /A camera started/); else assert.match(prompt, /clothing, hair and appearance/);
                const entries = speech ? [[0,'a camera'],[1,'b-roll'],[1,'footage'],[1,'bracket']] : [[0,'t-shirt'],[0,'bracket']];
                return JSON.stringify({nominations:entries.map(([ref,entry])=>({ref,entry,importance:3,description:'Model interpretation'}))});
            }
            assert.deepEqual(rows.map(r=>r.term),['bracket','t-shirt']);
            assert.match(prompt, /recording itself/);
            return JSON.stringify({grades:{bracket:5,'t-shirt':4},preferred:['bracket']});
        });
        assert.deepEqual(seen.map(r=>!!r.edge),[true,false,false],'Only evidence marked edge carries the flag');
        assert.deepEqual(filtered.tags,['bracket','tshirt']);
        assert.ok(validTagSelection(filtered));
        assert.deepEqual((await judgeTags([],()=>assert.fail('Empty evidence requires no inference'))).tags,[]);
        for (const bad of ['a,b','four word long phrase']) {
            await assert.rejects(judgeTags(evidence,async()=>JSON.stringify({nominations:[{ref:0,entry:bad,description:'Invalid',importance:5}]})));
        }
        await assert.rejects(judgeTags(evidence,async (_,schema)=>schema.properties.grades ? '{"grades":{},"preferred":[]}' :
            '{"nominations":[{"ref":0,"entry":"arm","importance":3,"description":"An arm"}]}'), /Invalid common tag grades/);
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
            durationSeconds:1, metadata:emptyVideoMetadata(), warnings:[], brand:null, production:null, scene:'', sequence:'',shot:'',take:null,camera:'',rank:null,notes:'my note', tags:['audio'],
            ingestion:{completedAt:'2026-01-01T00:00:00Z',transfer:'rsync'}, extra:{keep:true} };
        const writeMeta = data => fs.writeFile(file('metadata.json'),JSON.stringify(data));
        metadata.metadata.frameRate.average = 30000 / 1001;
        const readMeta = async () => JSON.parse(await fs.readFile(file('metadata.json'),'utf8'));
        await writeMeta(metadata);
        await require('node:util').promisify(require('node:child_process').execFile)('ffmpeg',
            ['-v','error','-f','lavfi','-i','color=c=blue:s=160x90:r=10','-t','0.6','-c:v','prores_ks',file('proxy.mov')]);
        await fs.writeFile(file('thumb.jpg'),Buffer.from([255,216,255,217]));
        const empty = emptyTranscript(id,1000);
        await fs.writeFile(file('transcript.json'),JSON.stringify(empty));
        const inspect = () => inspectLibrary(library);
        scanner = new ShotScanner(join(root,'thumbnails'),undefined,join(root,'draft.json'));
        worker = new ProxyQueue(scanner,async()=>({version:1,libraryPath:library}));
        queue = new IngestQueue(scanner,async()=>library,inspect,undefined,worker);
        catalogue = new LibraryCatalogue(scanner,async()=>library,inspect,queue,undefined,undefined,undefined,undefined,undefined,worker,async()=>true);
        let calls=0, frames=0, probes=0, capable=false, fail=true;
        worker.inspectCapabilities = async () => { probes++; return {requirements:{whisperx:{python:'unused',script:'unused',home:'unused'}},missing:capable ? [] : ['WhisperX']}; };
        const warnings=[];
        worker.onRequirementsWarning = message => warnings.push(message);
        let interrupted, framePath;
        worker.analyzer.describeFrame = async (path, signal) => {
            framePath = path;
            interrupted = true;
            await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once:true}));
        };
        worker.analyzer.summarize = async rows => {
            calls++;
            assert.deepEqual(rows,[{source:'visual',index:0,text:'A blue audio interface.'}]);
            await new Promise(done => {finish=done});
            if(fail) throw Error('Synthetic synthesis failure');
            return {findings:[],tags:['audio','interface']};
        };
        const refresh = async () => (await catalogue.refresh(true)).shots[0];
        async function until(test) {
            for(let i=0;i<200;i++){const shot=await refresh();if(test(shot)) return shot;await sleep(25);}
            throw Error('Timed out waiting for shot state');
        }
        await worker.setWorkerEnabled(true);
        await refresh(); await refresh();
        assert.equal(worker.status().workerEnabled,false);
        assert.equal(worker.status().libraryProcessingCount,1);
        capable=true;
        assert.equal(probes,1); assert.equal(worker.canProcess(),false); assert.equal(warnings.length,1);
        const probe = worker.inspectCapabilities;
        let resumeProbe;
        const gate = new Promise(resolve => { resumeProbe=resolve; });
        worker.inspectCapabilities = async () => { await gate; return probe(); };
        const enabling = worker.setWorkerEnabled(true);
        assert.equal(worker.status().workerEnabled,true);
        await refresh();
        assert.equal(worker.status().queued,0);
        assert.equal(worker.canProcess(),false);
        resumeProbe();
        await enabling;
        assert.equal(probes,2);
        worker.inspectCapabilities = probe;
        await until(()=>interrupted);
        const transcriptionBefore = await fs.stat(file('transcript.json'), {bigint:true});
        await worker.setWorkerEnabled(false);
        assert.equal((await refresh()).analysisTasks.shot,'pending');
        await assert.rejects(fs.stat(dirname(framePath)),{code:'ENOENT'});
        assert.equal(JSON.parse(await fs.readFile(file('insights.json'),'utf8')).dialogue.status,'complete');
        worker.analyzer.describeFrame = async () => {frames++;return {description:'A blue audio interface.',shotType:'overhead'};};
        await worker.setWorkerEnabled(true);
        await until(()=>finish);
        assert.equal((await fs.stat(file('transcript.json'),{bigint:true})).ino,transcriptionBefore.ino);
        assert.equal((await refresh()).mediaReadiness.state,'claimed');
        const {readFile}=fs;
        const partial=JSON.parse(await readFile(file('insights.json'),'utf8'));
        assert.equal(partial.dialogue.result.outcome,'no-audio-stream');
        assert.deepEqual(partial.visual.result.frames[0],{timeMs:500,sampleSpanMs:[0,500],
            description:'A blue audio interface.',shotType:'overhead'});
        assert.ok(!Object.hasOwn(partial,'sounds'),'Analysis no longer runs a sound classifier');
        assert.equal(partial.status,'partial');
        const token=randomUUID();
        assert.equal(await catalogue.analyzing.change(await inspect(),id,'claim',token,'',id+'.source.mp4'),false);
        finish(); finish=undefined;
        await until(shot=>shot.analysisTasks.shot==='error');
        assert.equal((await refresh()).mediaReadiness.state,'unavailable');
        const priorRC = JSON.parse(await readFile(file('insights.json'),'utf8'));
        assert.equal(priorRC.visual.result.sampling, 'adaptive-2hz-1-per-second-max-15s-v3');
        priorRC.visual.result.sampling = 'adaptive-2hz-v1';
        delete priorRC.visual.result.frames[0].shotType;
        await fs.writeFile(file('insights.json'), JSON.stringify(priorRC));
        fail=false; await catalogue.refresh(false, id);
        await until(()=>finish);
        await catalogue.update([id],{field:'notes',operation:'set',value:'Pending review note'});
        await catalogue.update([id],{field:'tags',operation:'remove',value:'audio'});
        await writeMeta({...await readMeta(),tags:['manual','audio']});
        finish();finish=undefined;
        const done=await until(shot=>shot.analysisTasks.shot==='complete');
        assert.equal(done.mediaReadiness.state,'filled'); assert.equal(frames,2,'Retry replaces a visual checkpoint without shot types');
        assert.deepEqual((await readMeta()).tags,['manual','audio','interface']);
        assert.equal((await readMeta()).metadata.frameRate.average,metadata.metadata.frameRate.average);
        assert.deepEqual((await readMeta()).extra,{keep:true});
        assert.deepEqual(done.organization.tags,['manual','interface'], 'Analysis additions survive alongside an unsaved edit and an explicit tag removal');
        const completeReport = JSON.parse(await fs.readFile(file('insights.json'), 'utf8'));
        assert.deepEqual(completeReport.visual.result.frames,partial.visual.result.frames);
        for (const corrupt of [
            report => { report.visual.result.frames[0].shotType = 'wide'; },
            report => { report.visual.result.frames[0].timeMs = report.durationMs + 1; },
            report => { report.visual.result.frames[0].sampleSpanMs = [500,0]; },
            report => { report.synthesis.result.findings = [{source:'visual', index:10, description:'Interface', importance:5, suggestions:['interface']}]; },
            report => { report.sounds = {status:'complete', model:'google/yamnet/1', result:{outcome:'findings', windows:[{startMs:340,endMs:200,labels:[{label:'Chime',score:0.9}]}]}}; },
            report => { report.sounds = {status:'failed', model:'google/yamnet/1', error:'Earlier failure'}; },
        ]) {
            const report = structuredClone(completeReport);
            corrupt(report);
            await fs.writeFile(file('insights.json'), JSON.stringify(report));
            assert.equal((await refresh()).mediaReadiness.state, 'unavailable', 'Invalid timed evidence must block Export');
        }
        const legacySounds = structuredClone(completeReport);
        legacySounds.sounds = {status:'complete', model:'google/yamnet/1', result:{outcome:'findings', windows:[{startMs:0,endMs:400,labels:[{label:'Chime',score:0.9}]}]}};
        legacySounds.synthesis.result.findings = [{source:'sounds', index:0, description:'Chime', importance:3, suggestions:['chime']}];
        await fs.writeFile(file('insights.json'), JSON.stringify(legacySounds));
        assert.equal((await refresh()).mediaReadiness.state, 'filled', 'Completed shots analysed with sound evidence stay ready');
        await fs.writeFile(file('insights.json'), JSON.stringify(completeReport));
        assert.equal((await refresh()).mediaReadiness.state, 'filled');
        const doneOn013 = structuredClone(completeReport);
        doneOn013.visual.result.frames = doneOn013.visual.result.frames.map(({shotType, ...frame}) => ({...frame, framing:'Tight detail of the controls.', angle:null}));
        await fs.writeFile(file('insights.json'), JSON.stringify(doneOn013));
        assert.equal((await refresh()).mediaReadiness.state, 'filled', 'Completed shots with free-text framing and angle stay ready');
        const doneOnRC26 = structuredClone(completeReport);
        doneOnRC26.visual.result.sampling = 'adaptive-2hz-1-per-second-v1';
        await fs.writeFile(file('insights.json'), JSON.stringify(doneOnRC26));
        assert.equal((await refresh()).mediaReadiness.state, 'filled', 'Completed RC26 shots stay ready');
        const edits = await catalogue.preview([id]);
        await writeMeta({...await readMeta(),tags:[...(await readMeta()).tags,'peer']});
        await catalogue.submit(edits.token,[id]);
        for(let i=0;i<200 && (await queue.status()).active;i++) await sleep(25);
        assert.deepEqual((await queue.status()).errors,[]);
        assert.deepEqual((await readMeta()).tags,['manual','interface','peer'], 'Commit keeps tags published after review');
        assert.equal((await readMeta()).notes,'Pending review note');
        await worker.setWorkerEnabled(false);
        await fs.unlink(file('transcript.json'));
        assert.equal((await refresh()).analysisTasks.shot,'error');
        await catalogue.refresh(false, id);
        worker.analyzer.summarize = async () => ({findings:[],tags:['repair']});
        await worker.setWorkerEnabled(true);
        await refresh();
        // Observe publication before a Library refresh can reconcile the draft.
        let repaired;
        for (let i=0; i<200; i++) {
            repaired=(await catalogue.snapshot()).shots[0];
            if (repaired.mediaReadiness.state==='filled') break;
            await sleep(25);
        }
        assert.equal(repaired.mediaReadiness.state,'filled');
        assert.ok((await readMeta()).tags.includes('repair'));
        assert.equal(repaired.ingestState,undefined,'Background tag publication keeps a clean card neutral');
        assert.ok((await refresh()).organization.tags.includes('repair'));
        assert.equal(frames,2, 'Repairing a missing transcript retains the completed frame analysis');
        await worker.setWorkerEnabled(false);
        await fs.unlink(file('insights.json'));
        assert.equal((await refresh()).analysisTasks.shot,'error');
        await catalogue.refresh(false, id);
        assert.equal((await refresh()).analysisTasks.shot,'pending','Retry queues Analysis when a completed result is missing');
        const review=await catalogue.previewReprocess([id]); await catalogue.submitReprocess(review.token,[id]);
        for(const suffix of ['proxy.mov','transcript.json','insights.json'])
            await assert.rejects(fs.stat(file(suffix)),{code:'ENOENT'});
        assert.deepEqual((await readMeta()).tags,['manual','interface','peer','repair']);
        const video = join(root,'six-seconds.mov'), samples = await fs.mkdtemp(join(root,'samples-'));
        await require('node:util').promisify(require('node:child_process').execFile)('ffmpeg',
            ['-v','error','-f','lavfi','-i','color=c=white:s=32x32:r=2','-vf',
                "drawbox=c=black:t=fill:enable='lt(t,3)'",'-t','6',video]);
        const vision = new mod.exports.TranscriptAnalyzer();
        vision.describeFrame = async path => { if(path.endsWith('000001.jpg')) throw Error('Unreadable sample'); return {description:'White field',shotType:'detail'}; };
        vision.summarize = async () => ({findings:[],tags:[]});
        const warningsOnly = await mod.exports.analyzeShot({input:video,id,identity:await mod.exports.proxyIdentity(video),
            scratch:samples,analyzer:vision,whisperx:{python:'unused',script:'unused',home:'unused'},signal:new AbortController().signal,
            publish:async()=>{},progress:()=>{}});
        assert.equal(warningsOnly.status,'complete-with-warnings');
        assert.match(warningsOnly.warnings[0],/1500 ms: Unreadable sample/);
        assert.deepEqual(warningsOnly.visual.result.frames,[{timeMs:4500,sampleSpanMs:[3000,5500],description:'White field',shotType:'detail'}]);
        const rc26 = structuredClone(warningsOnly);
        rc26.status = 'partial';
        rc26.visual.result.sampling = 'adaptive-2hz-1-per-second-v1';
        const savedVisual = structuredClone(rc26.visual);
        delete rc26.synthesis;
        const resumed = await mod.exports.analyzeShot({input:video,id,identity:rc26.proxyIdentity,
            scratch:await fs.mkdtemp(join(root,'rc26-resume-')),previous:rc26,analyzer:vision,
            whisperx:{python:'unused',script:'unused',home:'unused'},signal:new AbortController().signal,publish:async()=>{},progress:()=>{}});
        assert.deepEqual(resumed.visual, savedVisual,
            'RC26 visual evidence is retained with its original sampling method');
        // A partial checkpoint may parse correctly but contain unusable timed evidence.
        const broken = structuredClone(warningsOnly);
        broken.status = 'partial';
        broken.visual.result.frames[0].sampleSpanMs = [5000,3000];
        delete broken.synthesis;
        const retry = await mod.exports.analyzeShot({input:video,id,identity:broken.proxyIdentity,
            scratch:await fs.mkdtemp(join(root,'retry-samples-')),previous:broken,analyzer:vision,
            whisperx:{python:'unused',script:'unused',home:'unused'},signal:new AbortController().signal,publish:async()=>{},progress:()=>{}});
        assert.deepEqual(retry.visual.result.frames, warningsOnly.visual.result.frames,
            'Retry replaces a visual checkpoint that would fail export validation');
        // A 14-minute proxy exceeds the old FFmpeg expression depth. Hold the
        // frame at 3s across several grid points to also exercise variable-rate timing.
        const longVideo = join(root, 'long.mov');
        const longScratch = await fs.mkdtemp(join(root, 'long-samples-'));
        const ffmpeg = require('node:util').promisify(require('node:child_process').execFile);
        // A modest exposure change (~18 RGB levels across the frame) used to split
        // a run. A subsequent jump of ~80 levels should still start a new sample.
        const exposureVideo = join(root, 'exposure.mov');
        await ffmpeg('ffmpeg', ['-v','error','-f','lavfi','-i',
            "nullsrc=s=32x32:r=2:d=3,geq=lum='64+16*gte(T,1)+64*gte(T,2)':cb=128:cr=128",
            '-c:v','libx264',exposureVideo]);
        const exposureReport = await mod.exports.analyzeShot({input:exposureVideo,id,identity:await mod.exports.proxyIdentity(exposureVideo),
            scratch:await fs.mkdtemp(join(root,'exposure-')),analyzer:{modelIdentity:()=> 'fixture',
                describeFrame:async()=>({description:'Grey field',shotType:'detail'}),summarize:async()=>({findings:[],tags:[]})},
            whisperx:{python:'unused',script:'unused',home:'unused'},signal:new AbortController().signal,publish:async()=>{},progress:()=>{}});
        assert.deepEqual(exposureReport.visual.result.frames.map(frame=>frame.sampleSpanMs), [[0,1500],[2000,2500]]);
        // A pan begins between whole seconds, then changes on every half-second check.
        const panVideo = join(root, 'pan.mov'), panScratch = await fs.mkdtemp(join(root, 'pan-'));
        await ffmpeg('ffmpeg', ['-v','error','-f','lavfi','-i',
            "nullsrc=s=256x64:r=2:d=4,geq=lum='X':cb=128:cr=128,crop=64:64:x='min(192,max(0,(t-1)*96))':y=0",
            '-c:v','libx264',panVideo]);
        vision.describeFrame = async () => ({description:'Pan fixture',shotType:'detail'});
        const panReport = await mod.exports.analyzeShot({input:panVideo,id,identity:await mod.exports.proxyIdentity(panVideo),
            scratch:panScratch,analyzer:vision,whisperx:{python:'unused',script:'unused',home:'unused'},signal:new AbortController().signal,
            publish:async()=>{},progress:()=>{}});
        assert.deepEqual(panReport.visual.result.frames.map(frame => [frame.timeMs,frame.sampleSpanMs]),
            [[500,[0,1000]],[1500,[1500,1500]],[2000,[2000,2000]],[3500,[3000,3500]]]);
        assert.equal((await fs.readdir(panScratch)).filter(name => name.endsWith('.jpg')).length, 4);
        await ffmpeg('ffmpeg', ['-v','error','-f','lavfi','-i','color=white:s=32x32:r=1:d=847',
            '-vf',"drawbox=c=black:t=fill:enable='mod(n,2)',select='not(between(n,4,5))'",'-fps_mode','vfr','-c:v','libx264','-bf','0',longVideo]);
        vision.describeFrame = async path => {
            assert.ok((await fs.stat(path)).size > 0);
            return {description:'Test frame',shotType:'detail'};
        };
        const longReport = await mod.exports.analyzeShot({input:longVideo,id,identity:await mod.exports.proxyIdentity(longVideo),
            scratch:longScratch,analyzer:vision,whisperx:{python:'unused',script:'unused',home:'unused'},signal:new AbortController().signal,
            publish:async()=>{},progress:()=>{}});
        assert.equal(longReport.status, 'complete');
        assert.deepEqual(longReport.visual.result.frames.map(frame => frame.timeMs),
            Array.from({length:847}, (_, i) => i * 1000).filter(ms => ms !== 4000 && ms !== 5000));
        // Independently seek the held frame and compare it to the corresponding output image.
        const reference = join(root, 'reference.jpg');
        await ffmpeg('ffmpeg', ['-v','error','-ss','3','-i',longVideo,'-frames:v','1','-q:v','3',reference]);
        assert.deepEqual(await fs.readFile(join(longScratch, 'frame-000004.jpg')), await fs.readFile(reference));
        // A static half-hour shot requires 3,600 cheap checks but only one JPEG every 15 seconds.
        const staticClip = join(root, 'static.mov');
        const staticScratch = await fs.mkdtemp(join(root,'static-samples-'));
        await ffmpeg('ffmpeg', ['-v','error','-f','lavfi','-i','color=blue:s=32x32:r=2:d=1800',
            '-c:v','libx264',staticClip]);
        const staticReport = await mod.exports.analyzeShot({input:staticClip,id,identity:await mod.exports.proxyIdentity(staticClip),
            scratch:staticScratch,analyzer:vision,whisperx:{python:'unused',script:'unused',home:'unused'},signal:new AbortController().signal,
            publish:async()=>{},progress:()=>{}});
        assert.deepEqual(staticReport.visual.result.frames,Array.from({length:120}, (_, i) =>
            ({timeMs:i * 15000 + 7500,sampleSpanMs:[i * 15000,i * 15000 + 14500],description:'Test frame',shotType:'detail'})));
        assert.equal((await fs.readdir(staticScratch)).filter(name => name.endsWith('.jpg')).length, 120);
        const order=[];
        const fifo = new ProxyQueue(scanner,async()=>({}));
        const fakeStore={kind:'proxy',process:async (_location,shot,_signal,_progress,claimed)=>{claimed();order.push(shot.id);return true;}};
        const finishedPercent = [];
        fifo.onProcessed = () => { finishedPercent.push(fifo.status().current.percent); };
        fifo.inspectCapabilities = worker.inspectCapabilities;
        await fifo.setWorkerEnabled(true);
        fifo.setLibraryJobs([{shot:{id:'newer'},location:await inspect(),store:fakeStore,queuedAt:200,priority:true},
            {shot:{id:'older'},location:await inspect(),store:fakeStore,queuedAt:100,priority:false}]);
        for(let i=0;i<50 && order.length<2;i++) await sleep(10);
        assert.deepEqual(order,['older','newer'],'Requesting Export does not jump a shot ahead of older work');
        assert.deepEqual(finishedPercent, [100, 100], 'Published jobs report full progress before the Worker moves on');
        await fifo.close();
        console.log('PASS: capability snapshot, single claim, timed frames, no audio, checkpoint reuse, concurrent tags, failure gate and reprocess.');
    } finally {
        finish?.(); await worker?.close(); await queue?.close(); await catalogue?.close(); await scanner?.close();
        await fs.rm(root,{recursive:true,force:true});
    }
})().catch(error=>{console.error(error);process.exitCode=1;});
