// Local drafts and authenticated API checks against temporary dummy sources only.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');

(async () => {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'shot-organize-check-')));
    let server;
    try {
        const entry = join(root, 'fixture.ts');
        await fs.writeFile(entry, [
            `export * from ${JSON.stringify(join(__dirname, '../server/organization.ts'))};`,
            `export * from ${JSON.stringify(join(__dirname, '../server/processingState.ts'))};`,
            `export * from ${JSON.stringify(join(__dirname, '../shared/organization.ts'))};`,
            `export * from ${JSON.stringify(join(__dirname, '../server/app.ts'))};`,
            `export * from ${JSON.stringify(join(__dirname, '../server/scanner.ts'))};`,
            `export * from ${JSON.stringify(join(__dirname, '../server/thumbnails.ts'))};`,
            `export * from ${JSON.stringify(join(__dirname, '../desktop/writeQueue.ts'))};`,
        ].join('\n'));
        const { build } = await import('vite');
        const bundle = await build({ configFile: false, logLevel: 'silent', build: { ssr: true, write: false,
            rollupOptions: { input: entry, external: ['fastify'], output: { format: 'cjs' } } } });
        const Module = require('node:module');
        const loaded = new Module(__filename, module); loaded.paths = module.paths;
        loaded._compile(bundle.output.find(item => item.type === 'chunk' && item.isEntry).code, __filename);
        const { ShotScanner, OrganizationStore, normalizeTag, organizationKey, emptyOrganization, emptyVocabulary, normalizeOption, normalizeScene, SCENE_MAX_LENGTH, createServer, pruneThumbnailCache, DEFAULT_THUMBNAIL_CACHE_EXPIRY_DAYS, WriteQueue, DebouncedWrites, RetainedWrites, ingestionSignature } = loaded.exports;
        const file = join(root, 'state', 'organization.json');
        let now = Date.now();
        const day = 86400000;
        const fp = value => ({ algorithm: 'sha256', scheme: 'sampled-sha256-v2', value: value.repeat(64), fileSize: 10, sampleBytes: 262144, sampledBytes: 10 });
        const a = fp('a'), b = fp('b'), c = fp('c');
        const signal = new AbortController().signal;
        const store = new OrganizationStore(file, () => now);
        const edit = (targets, field, operation, value, valid = () => true) => store.update(targets, { field, operation, value }, valid);
        const groupingFile=join(root,'grouping.json'), grouping=new OrganizationStore(groupingFile,()=>now);
        await grouping.scanned(a,signal);await grouping.scanned(b,signal);
        for(const [field,value] of [['group','  TH_01/T02  '],['camera','A'],['rating','preferred']]) await grouping.update([a,b],{field,operation:'set',value},()=>true);
        let grouped=await new OrganizationStore(groupingFile).scanned(a,signal);
        assert.equal(grouped.group,'TH_01/T02');assert.equal(grouped.camera,'A');assert.equal(grouped.rating,'preferred');
        await grouping.update([a,b],{field:'rating',operation:'set',value:'low'},()=>true);
        assert.equal((await new OrganizationStore(groupingFile).scanned(a,signal)).rating,'low','Low quality persists and reloads');
        const beforeInvalidGrouping=await fs.readFile(groupingFile,'utf8');
        for(const [field,value] of [['group','bad\ncode'],['camera','x'.repeat(129)],['rating','reject']]) await assert.rejects(grouping.update([a,b],{field,operation:'set',value},()=>true));
        assert.equal(await fs.readFile(groupingFile,'utf8'),beforeInvalidGrouping,'Invalid grouping edits change no drafts');
        await grouping.update([a,b],{field:'rating',operation:'set',value:''},()=>true);
        assert.equal((await grouping.scanned(a,signal)).rating,null,'Blank rating is optional');
        const oldAttributes={identity:null,project:null,scene:'',notes:'',tags:[]};
        const legacySignature=require('node:crypto').createHash('sha256').update(JSON.stringify([oldAttributes,'thumbnail'])).digest('hex');
        assert.equal(ingestionSignature(emptyOrganization(),'thumbnail'),legacySignature,'Empty new fields retain existing synced signatures');
        assert.notEqual(ingestionSignature({...emptyOrganization(),camera:'A'},'thumbnail'),legacySignature);
        const legacyGrouping=JSON.parse(await fs.readFile(groupingFile,'utf8'));
        for(const draft of Object.values(legacyGrouping.drafts)) for(const field of ['group','camera','rating']) delete draft.data[field];
        const legacyGroupingFile=join(root,'old-grouping.json');await fs.writeFile(legacyGroupingFile,JSON.stringify(legacyGrouping));
        grouped=await new OrganizationStore(legacyGroupingFile).scanned(a,signal);
        assert.equal(grouped.group,'');assert.equal(grouped.camera,'');assert.equal(grouped.rating,null,'Older drafts open with blank fields');
        assert.equal(normalizeTag('MuSiC/EDM'), 'music/edm');
        assert.equal(normalizeScene("  Zoë’s   first take — walking home.  "), "Zoë's first take - walking home.");
        assert.equal(normalizeScene(''), '');
        assert.equal(normalizeScene('a'.repeat(SCENE_MAX_LENGTH)).length, SCENE_MAX_LENGTH);
        for (const invalid of ['a'.repeat(SCENE_MAX_LENGTH+1), 'scene/name', 'scene\\name', 'scene:name', 'scene?','scene*','scene"','scene|','scene<','scene>','scene\nname','scene\u0000','scene\u200b']) assert.throws(()=>normalizeScene(invalid));
        for (const invalid of ['music//rock', '/music', 'music/', 'two words', 'a'.repeat(65), '']) assert.throws(() => normalizeTag(invalid));
        await Promise.all([store.scanned(a, signal), store.scanned(b, signal), store.scanned(c, signal)]);
        await edit([a], 'project', 'add', 'ALPHA');
        await edit([b], 'project', 'add', 'beta');
        let result = await edit([a, b], 'project', 'add', 'shared');
        assert.deepEqual(result.drafts[organizationKey(a)].project, 'shared');
        assert.deepEqual(result.drafts[organizationKey(b)].project, 'shared');
        result = await edit([a, b], 'project', 'remove', 'shared');
        assert.deepEqual(result.drafts[organizationKey(a)].project, null);
        assert.deepEqual(result.drafts[organizationKey(b)].project, null);
        assert.ok(result.vocabulary.project.includes('shared'), 'Removing a chip never deletes vocabulary');
        await edit([a], 'identity', 'add', 'studio');
        result = await edit([a, b], 'identity', 'add', 'ACME');
        assert.equal(result.drafts[organizationKey(a)].identity, 'ACME');
        assert.equal(result.drafts[organizationKey(b)].identity, 'ACME');
        await Promise.all([edit([a], 'tags', 'add', 'music/rock'), edit([a], 'tags', 'add', 'studio')]);
        await edit([a], 'notes', 'set', 'Keep this take');
        await edit([a], 'scene', 'set', "Walking home, before sunset.");
        assert.equal((await new OrganizationStore(file,()=>now).scanned(a,signal)).scene,'Walking home, before sunset.');
        assert.deepEqual(Object.keys(await store.vocabulary()).sort(),['identity','project','tags'],'Scenes have no saved suggestion list');
        const beforeInvalidScene = await fs.readFile(file,'utf8');
        await assert.rejects(edit([a,b],'scene','set','bad/path'));
        assert.equal(await fs.readFile(file,'utf8'),beforeInvalidScene,'Invalid scenes change no drafts');
        const restarted = new OrganizationStore(file, () => now);
        assert.deepEqual((await restarted.vocabulary()).tags, [], 'Fresh sessions do not load saved Tag suggestions');
        assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).vocabulary.tags, [], 'Tags options are not persisted globally');
        const restored = await restarted.scanned(a, signal);
        assert.deepEqual((await restarted.vocabulary()).tags, [], 'The durable store never builds a global Tags list');
        assert.deepEqual(restored.tags, ['music/rock', 'studio']);
        assert.equal(restored.notes, 'Keep this take');
        // Field Clear is one edit for the whole selection, including mixed values.
        await edit([b], 'tags', 'add', 'only-on-b');
        result = await edit([a,b], 'tags', 'clear', '');
        for (const shot of [a,b]) assert.deepEqual(result.drafts[organizationKey(shot)].tags, []);
        assert.equal(result.drafts[organizationKey(a)].notes, 'Keep this take');
        await edit([b], 'identity', 'add', 'Different');
        await edit([a,b], 'project', 'add', 'Keep project');
        result = await edit([a,b], 'identity', 'clear', '');
        for (const shot of [a,b]) {
            assert.equal(result.drafts[organizationKey(shot)].identity, null);
            assert.equal(result.drafts[organizationKey(shot)].project, 'Keep project');
        }
        result = await edit([a,b], 'project', 'clear', '');
        assert.ok(result.vocabulary.project.includes('Keep project'));
        assert.equal(result.drafts[organizationKey(b)].project,null);
        await edit([a], 'all', 'clear', '');
        assert.equal((await store.scanned(a,signal)).scene,'','Clear removes Scene as well as the other attributes');
        await edit([a],'tags','add','music/rock'); await edit([a],'tags','add','studio');
        await edit([a],'notes','set','Keep this take');
        await edit([a],'identity','add','ACME');

        assert.equal(normalizeOption('  World   Building  '), 'World Building');
        await edit([b], 'identity', 'add', 'Client Name');
        await edit([b], 'project', 'add', 'World Building');
        assert.equal((await store.scanned(b, signal)).identity, 'Client Name');
        assert.deepEqual((await store.scanned(b, signal)).project, 'World Building');
        await edit([a], 'tags', 'add', 'accidental');
        await edit([a], 'tags', 'remove', 'accidental');
        const draftsBeforeRemoval = JSON.parse(await fs.readFile(file, 'utf8')).drafts;
        const removals={identity:['ACME'],project:['shared'],tags:[]};
        await store.scanned(a,signal,{name:'saved-clip.mp4',path:'/synthetic/saved-clip.mp4'});
        await store.flushScans();
        const removalPlan=await new OrganizationStore(file,()=>now).previewOptions(removals);
        assert.equal(removalPlan.clips[0].name,'saved-clip.mp4','Offline records retain their review label');
        assert.equal(removalPlan.clips.length,1);
        assert.equal(removalPlan.clips[0].status,'saved');
        const activePlan=await store.previewOptions(removals,new Set([organizationKey(a)]));
        assert.equal(activePlan.clips[0].status,'active');
        assert.notEqual(activePlan.reviewToken,removalPlan.reviewToken,'Session membership changes require fresh review');
        const mixed=await store.previewOptions({identity:['ACME','Client Name'],project:[],tags:[]},new Set([organizationKey(a)]));
        assert.deepEqual(mixed.clips.map(clip=>clip.status),['active','saved'],'One review distinguishes loaded and older drafts');
        await assert.rejects(store.removeOptions(removals,activePlan.reviewToken),/changed/,'A clip leaving the workspace invalidates its active review');
        await assert.rejects(store.previewOptions({identity:[],project:[],tags:['studio']}),/session-only/,'Configuration cannot remove per-clip Tags');
        await edit([a],'notes','set','Changed after review');
        await assert.rejects(store.removeOptions(removals,removalPlan.reviewToken),/changed/);
        assert.ok((await store.vocabulary()).identity.includes('ACME'),'A stale review changes no lists');
        await edit([a],'notes','set','Keep this take');
        const reviewed=await store.previewOptions(removals);
        const beforeLockedRemoval=await fs.readFile(file,'utf8');
        await assert.rejects(store.removeOptions(removals,reviewed.reviewToken,()=>false),/locked/);
        assert.equal(await fs.readFile(file,'utf8'),beforeLockedRemoval,'A failed validation preserves the whole batch');
        await store.removeOptions(removals,reviewed.reviewToken);
        const afterRemoval=JSON.parse(await fs.readFile(file,'utf8')).drafts;
        assert.deepEqual(afterRemoval[organizationKey(b)],draftsBeforeRemoval[organizationKey(b)],'Unrelated drafts are unchanged');
        assert.equal(afterRemoval[organizationKey(a)].data.identity,null);
        assert.deepEqual(afterRemoval[organizationKey(a)].data.tags,['music/rock','studio']);
        assert.equal(afterRemoval[organizationKey(a)].data.notes,'Keep this take');
        await store.scanned(a,signal);
        assert.deepEqual((await store.vocabulary()).tags,[]);
        assert.deepEqual((await store.vocabulary()).tags,[],'No unused Tags options are persisted');
        await edit([a],'tags','add','music/rock'); // Other independent checks use this value.
        const beforeInvalidRemoval = await fs.readFile(file, 'utf8');
        await assert.rejects(store.removeOptions({identity:[],project:[],tags:['bad//tag']},''));
        assert.equal(await fs.readFile(file, 'utf8'), beforeInvalidRemoval);
        const beforeOptionsClear = JSON.parse(await fs.readFile(file, 'utf8')).drafts;
        await store.clearOptions();
        assert.deepEqual(await store.vocabulary(), emptyVocabulary());
        assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).drafts, beforeOptionsClear, 'Local list clearing preserves every saved clip record');
        await store.scanned(a, signal);
        assert.deepEqual((await store.vocabulary()).tags, [], 'Suggestions are derived by the scanner from loaded clips');
        await store.scanned(b, signal);
        assert.ok((await store.vocabulary()).identity.includes('Client Name'));
        assert.ok((await store.vocabulary()).project.includes('World Building'));
        const oldFile = join(root, 'legacy-organization.json');
        const legacyData = {...emptyOrganization(), skipped:true, notes:'Retain existing notes.', projects:['alpha','beta'], context:['legacy-tag']};
        delete legacyData.project; delete legacyData.tags; delete legacyData.scene;
        await fs.writeFile(oldFile, JSON.stringify({ version:1, vocabulary:{identity:[],projects:['alpha','beta'],context:[],colors:{alpha:20,beta:20.001}},
            drafts:{[organizationKey(a)]:{data:legacyData,lastScannedAt:now,lastEditedAt:now}} }));
        assert.deepEqual((await new OrganizationStore(oldFile, () => now).scanned(a, signal)).project, 'alpha');
        const migrated = JSON.parse(await fs.readFile(oldFile, 'utf8'));
        assert.equal(migrated.version, 8);
        assert.equal(migrated.drafts[organizationKey(a)].data.skipped,undefined,'Migration retires the old Skip flag');
        assert.equal(migrated.drafts[organizationKey(a)].data.notes,'Retain existing notes.');
        assert.deepEqual(migrated.drafts[organizationKey(a)].data.tags,['legacy-tag']);
        assert.equal(Object.hasOwn(migrated.drafts[organizationKey(a)].data,'context'),false);
        assert.equal(Object.hasOwn(migrated.drafts[organizationKey(a)].data,'projects'),false);
        assert.equal(Object.hasOwn(migrated.vocabulary,'projects'),false);
        assert.equal(Object.hasOwn(migrated.vocabulary, 'colors'), false);
        assert.equal(Object.hasOwn(migrated.vocabulary, 'colorVersion'), false);
        assert.deepEqual(migrated.drafts[organizationKey(a)].previousProjects, ['alpha', 'beta'], 'Migration preserves prior project assignments in retained record');
        const lastReleaseFile = join(root, 'drafts-from-1.3.1.json');
        const baseline = { ...emptyOrganization(), notes: 'Committed note' };
        const draft = { ...baseline, notes: 'Uncommitted note', rating: 'preferred' };
        const savedDraftFields = {
            libraryBaseline: baseline, pendingAttributes: true, lastScannedAt: now, lastEditedAt: now,
            thumbnailDraft: { digest: 'c'.repeat(64), revision: 1 },
            ingestion: { libraryPath: root, signature: legacySignature, ingestedAt: new Date(now).toISOString() },
        };
        const key = organizationKey(a);
        await fs.writeFile(lastReleaseFile, JSON.stringify({ version: 7, vocabulary: emptyVocabulary(),
            drafts: { [key]: { ...savedDraftFields, data: { ...draft, skipped: true } } } }));
        assert.deepEqual(await new OrganizationStore(lastReleaseFile, () => now).scanned(a, signal), draft);
        const upgraded = JSON.parse(await fs.readFile(lastReleaseFile, 'utf8'));
        assert.equal(upgraded.version, 8);
        assert.deepEqual(upgraded.drafts[key], { ...savedDraftFields, data: draft }, 'Upgrading 1.3.1 keeps pending edits, thumbnail, baseline, and receipt');
        const noSkipFile=join(root,'legacy-no-skip.json');
        const oldData=emptyOrganization(); delete oldData.skipped;
        await fs.writeFile(noSkipFile,JSON.stringify({version:4,vocabulary:emptyVocabulary(),drafts:{[organizationKey(a)]:{data:oldData,lastScannedAt:now,lastEditedAt:now}}}));
        assert.equal((await new OrganizationStore(noSkipFile,()=>now).scanned(a,signal)).skipped,undefined,'Older drafts default to included');
        const invalidSkipFile=join(root,'invalid-skip.json');
        const invalidSkipState=JSON.stringify({version:5,vocabulary:emptyVocabulary(),drafts:{[organizationKey(a)]:{data:{...emptyOrganization(),skipped:'yes'},lastScannedAt:now,lastEditedAt:now}}});
        await fs.writeFile(invalidSkipFile,invalidSkipState);
        await assert.rejects(new OrganizationStore(invalidSkipFile).scanned(a,signal),/preserved/);
        assert.equal(await fs.readFile(invalidSkipFile,'utf8'),invalidSkipState,'Invalid Skip values preserve the original record');
        const batchedFile = join(root, 'batched-scans.json');
        const batched = new OrganizationStore(batchedFile, () => now);
        const originalSave = batched.save.bind(batched);
        let scanWrites = 0;
        batched.save = async (...args) => { scanWrites++; return originalSave(...args); };
        for (let i = 0; i < 1000; i++) await batched.scanned({...a,value:i.toString(16).padStart(64,'0')},signal);
        await batched.flushScans();
        assert.equal(Object.keys(JSON.parse(await fs.readFile(batchedFile,'utf8')).drafts).length,1000);
        assert.equal(scanWrites,16,'1,000 scan records require 16 atomic writes instead of 1,000');
        const optionsVersion = batched.vocabularyRevision;
        await batched.update([{...a,value:'0'.repeat(64)}],{field:'notes',operation:'set',value:'Immediately durable'},()=>true);
        assert.equal(JSON.parse(await fs.readFile(batchedFile,'utf8')).drafts[organizationKey({...a,value:'0'.repeat(64)})].data.notes,'Immediately durable');
        assert.equal(batched.vocabularyRevision,optionsVersion,'Notes saves do not invalidate vocabulary');

        const oldSceneFile = join(root,'legacy-no-scene.json');
        const sceneLegacyData = { ...emptyOrganization(), skipped: false }; delete sceneLegacyData.scene;
        await fs.writeFile(oldSceneFile,JSON.stringify({version:5,vocabulary:emptyVocabulary(),drafts:{[organizationKey(a)]:{data:sceneLegacyData,lastScannedAt:now,lastEditedAt:now}}}));
        const migratedScene = await new OrganizationStore(oldSceneFile,()=>now).scanned(a,signal);
        assert.equal(migratedScene.scene,'','Existing drafts migrate to an empty Scene');
        assert.equal(JSON.parse(await fs.readFile(oldSceneFile,'utf8')).version,8);
        const invalidSceneFile = join(root,'invalid-scene.json');
        const invalidSceneBytes = JSON.stringify({version:6,vocabulary:emptyVocabulary(),drafts:{[organizationKey(a)]:{data:{...emptyOrganization(),skipped:false,scene:'bad/path'},lastScannedAt:now,lastEditedAt:now}}});
        await fs.writeFile(invalidSceneFile,invalidSceneBytes);
        await assert.rejects(new OrganizationStore(invalidSceneFile).scanned(a,signal),/preserved/);
        assert.equal(await fs.readFile(invalidSceneFile,'utf8'),invalidSceneBytes);

        for (const conflicting of [{...emptyOrganization(),context:['legacy'],tags:['new']},{...emptyOrganization(),projects:['legacy'],project:'new'}]) {
            const conflictFile=join(root,'conflicting-attributes.json');
            const bytes=JSON.stringify({version:5,vocabulary:emptyVocabulary(),drafts:{[organizationKey(a)]:{data:{...conflicting, skipped:false},lastScannedAt:now,lastEditedAt:now}}});
            await fs.writeFile(conflictFile,bytes);
            await assert.rejects(new OrganizationStore(conflictFile).scanned(a,signal),/preserved/);
            assert.equal(await fs.readFile(conflictFile,'utf8'),bytes,'Conflicting old and new keys are preserved rather than silently discarded');
        }
        const acceptedWrites = new WriteQueue();
        const saves = ['K', 'Keep', 'Keep this take'].map(value => acceptedWrites.run(async () => {
            await new Promise(resolve => setTimeout(resolve, 2));
            return edit([a], 'notes', 'set', value);
        }));
        await acceptedWrites.drain();
        await Promise.all(saves);
        assert.equal((await new OrganizationStore(file, () => now).scanned(a, signal)).notes, 'Keep this take', 'Accepted keystrokes drain in order independently of the renderer');
        const debounced = new DebouncedWrites(acceptedWrites, 25);
        let noteSaves = 0;
        const bursts = ['K', 'Keep', 'Keep this take'].map(value => debounced.schedule('clip-a', async () => {
            noteSaves++;
            await edit([a], 'notes', 'set', value);
            return value;
        }));
        assert.equal(noteSaves, 0);
        await new Promise(resolve => setTimeout(resolve, 40));
        assert.deepEqual(await Promise.all(bursts), ['Keep this take','Keep this take','Keep this take']);
        assert.equal(noteSaves, 1, 'A typing burst produces one durable Notes save');
        const order = [];
        const firstSelection = debounced.schedule('clip-a', async () => { order.push('a'); return 1; });
        const secondSelection = debounced.schedule('clip-b', async () => { order.push('b'); return 2; });
        await debounced.flush();
        await Promise.all([firstSelection, secondSelection]);
        assert.deepEqual(order, ['a','b'], 'Selection changes and explicit flush retain pending notes in order');
        const failed = debounced.schedule('clip-a', async () => { throw new Error('Synthetic note write failure'); });
        const rejected = assert.rejects(failed, /Synthetic note write failure/);
        await assert.rejects(debounced.flush(), /Synthetic note write failure/); await rejected;
        const retry = debounced.schedule('clip-a', async () => 'retried');
        await debounced.flush(); assert.equal(await retry, 'retried');
        const retained = new RetainedWrites(new WriteQueue());
        let unavailable = true;
        const durableOrder = [];
        await assert.rejects(retained.run(async () => { if (unavailable) throw new Error('Disk unavailable'); durableOrder.push('old'); }), /Disk unavailable/);
        await assert.rejects(retained.run(async () => { durableOrder.push('new'); }), /earlier change/);
        assert.equal(retained.status().failed, 2, 'Failed and dependent changes survive outside the renderer');
        await assert.rejects(retained.drain(), /Unsaved/);
        assert.deepEqual(durableOrder, [], 'Newer edits do not overtake an unsaved edit');
        unavailable = false;
        await retained.retry();
        await retained.drain();
        assert.deepEqual(durableOrder, ['old', 'new'], 'Retry preserves accepted edit order');
        assert.equal(retained.status().failed, 0);
        let validationCalls = 0;
        const beforeFailure = await fs.readFile(file, 'utf8');
        await assert.rejects(edit([a, b], 'tags', 'add', 'must-not-save', () => ++validationCalls < 3), /locked/);
        assert.equal(await fs.readFile(file, 'utf8'), beforeFailure, 'Failed batch preserves all drafts and vocabulary');
        assert.deepEqual(await fs.readdir(join(root, 'state')), ['organization.json']);
        await assert.rejects(store.scanned(a, AbortSignal.abort()));
        assert.equal(await fs.readFile(file, 'utf8'), beforeFailure);
        now += 89 * day;
        await store.scanned(a, signal);
        now += 2 * day;
        await store.scanned(c, signal); // An expired returning source renews before cleanup.
        assert.equal(await store.prune(), 1);
        assert.equal((await store.scanned(a, signal)).notes, 'Keep this take');
        assert.deepEqual(await store.scanned(b, signal), emptyOrganization(), 'Unrenewed expired draft is removed');
        assert.ok((await store.vocabulary()).project.includes('World Building'), 'Options do not expire with clip drafts');
        let receiptNow = Date.now();
        const receiptStore = new OrganizationStore(join(root, 'receipt-state.json'), () => receiptNow);
        const receiptClip = fp('d');
        await receiptStore.scanned(receiptClip, signal);
        await receiptStore.markIngested(receiptClip, { libraryPath: join(root, 'library'), signature: '0'.repeat(64), ingestedAt: new Date(receiptNow).toISOString() });
        receiptNow += 91 * day;
        assert.equal(await receiptStore.prune(), 1, 'Inactive synced receipts expire with other clip drafts');
        assert.equal(await receiptStore.ingestion(receiptClip), undefined);
        const corruptPath = join(root, 'broken.json');
        await fs.writeFile(corruptPath, '{broken');
        await assert.rejects(new OrganizationStore(corruptPath).scanned(a, signal), /preserved/);
        assert.equal(await fs.readFile(corruptPath, 'utf8'), '{broken');

        const cache = join(root, 'thumbnails');
        await fs.mkdir(cache);
        const thumbnail = join(cache, `${'a'.repeat(64)}.jpg`);
        await fs.writeFile(thumbnail, 'image');
        const aged = new Date(Date.now() - 91 * day); await fs.utimes(thumbnail, aged, aged);
        assert.equal(DEFAULT_THUMBNAIL_CACHE_EXPIRY_DAYS, 90);
        assert.equal((await pruneThumbnailCache(cache)).removed, 1);

        const failureRoot=join(root,'fingerprint-failure'); await fs.mkdir(failureRoot);
        await fs.writeFile(join(failureRoot,'clip.mp4'),'synthetic failure fixture');
        const failureScanner=new ShotScanner();
        const failureSource={id:'failure-fixture',name:'Fixture',path:failureRoot,type:'folder',cameraModels:[],available:true};
        const identify=failureScanner.fingerprints.identify.bind(failureScanner.fingerprints);
        const finishFailureScan=async()=>{for(let i=0;i<250;i++){if(!failureScanner.isBusy(failureSource.id)) return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('Failure fixture timed out');};
        try {
            failureScanner.fingerprints.identify=async()=>{throw new Error('Synthetic fingerprint failure');};
            failureScanner.discover(failureSource); await finishFailureScan();
            assert.equal(failureScanner.snapshot().shots.length,0,'No path-based fallback shot is published');
            assert.ok(failureScanner.snapshot().scans[0].warnings.some(value=>value.includes('fingerprint')));
            failureScanner.fingerprints.identify=identify;
            const scanned=failureScanner.organization.scanned.bind(failureScanner.organization);
            failureScanner.organization.scanned=async()=>{throw new Error('Synthetic attribute failure');};
            failureScanner.discover(failureSource); await finishFailureScan();
            assert.equal(failureScanner.snapshot().shots.length,0,'Attribute failures do not publish incomplete clips');
            failureScanner.organization.scanned=scanned;
            failureScanner.discover(failureSource); await finishFailureScan();
            const ready=failureScanner.snapshot().shots[0];
            assert.ok(ready.organization);
            assert.equal(ready.id,ready.fingerprint.value,'Retry publishes the fingerprint identity');
            await fs.writeFile(join(failureRoot,'second.mp4'),'second synthetic rescan fixture');
            failureScanner.discover(failureSource); await finishFailureScan();
            assert.equal(failureScanner.snapshot().shots.length,2);
            let releaseRescan, rescanEntered;
            const rescanGate=new Promise(resolve=>{releaseRescan=resolve;});
            const secondEntered=new Promise(resolve=>{rescanEntered=resolve;});
            let processed=0;
            failureScanner.organization.scanned=async(...args)=>{
                if(++processed===2){rescanEntered();await rescanGate;}
                return scanned(...args);
            };
            failureScanner.discover(failureSource);
            assert.ok(failureScanner.snapshot().shots.every(shot=>shot.editable),'Additive discovery never locks existing workspace clips');
            await secondEntered;
            const partial=failureScanner.snapshot();
            assert.equal(partial.scans[0].state,'scanning');
            const confirmed=partial.shots[0];
            assert.ok(partial.shots.every(shot=>shot.editable),'All existing clips stay editable during repeat discovery');
            await failureScanner.updateOrganization([confirmed.id],{field:'notes',operation:'set',value:'Edited during rescan'});
            releaseRescan(); await finishFailureScan();
            assert.ok(failureScanner.snapshot().shots.every(shot=>shot.editable));
            assert.equal(failureScanner.snapshot().shots.find(shot=>shot.id===confirmed.id).organization.notes,'Edited during rescan','Finishing the scan preserves edits made after a clip unlocked');
            failureScanner.organization.scanned=scanned;

        } finally { await failureScanner.close(); }

        const source = join(root, 'source'); await fs.mkdir(source);
        await fs.writeFile(join(source, 'clip.mp4'), 'synthetic unreadable video');
        const apiFile = join(root, 'api-organization.json');
        const headers = { authorization: 'Bearer test-token' };
        server = createServer('test-token', undefined, cache, join(root, 'fingerprints'), apiFile);
        assert.equal((await server.inject({ method: 'PATCH', url: '/api/organization', payload: { shotIds: ['a'.repeat(64)], action: { field: 'identity', operation: 'add', value: 'studio' } } })).statusCode, 401);
        async function scan(serverInstance, path) {
            assert.equal((await serverInstance.inject({ method: 'POST', url: '/api/workspace/discover', headers, payload: { path } })).statusCode, 200);
            for (let i = 0; i < 250; i++) {
                const collection = (await serverInstance.inject({ method: 'GET', url: '/api/shots', headers })).json();
                // Thumbnail preparation can finish after discovery. Start editing only once the clip is ready.
                if (collection.shots[0]?.editable && collection.scans.every(scan => scan.state === 'complete')) return collection.shots[0];
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            throw new Error('Fixture scan did not finish');
        }
        const shot = await scan(server, source);
        assert.deepEqual(shot.organization, emptyOrganization());
        const invalid = await server.inject({ method: 'PATCH', url: '/api/organization', headers, payload: { shotIds: [shot.id], action: { field: 'tags', operation: 'add', value: 'music//rock' } } });
        assert.equal(invalid.statusCode, 400);
        const moved = join(root, 'source-moved'); await fs.rename(source, moved);
        for (let i = 0; i < 350; i++) {
            const state = (await server.inject({method:'GET',url:'/api/shots',headers})).json();
            if (!state.shots[0].available) break;
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        const response = await server.inject({ method: 'PATCH', url: '/api/organization', headers, payload: { shotIds: [shot.id], action: { field: 'tags', operation: 'add', value: 'Music/Rock' } } });
        assert.equal(response.statusCode, 200);
        assert.deepEqual(response.json().collection.shots[0].organization.tags, ['music/rock']);
        await server.close();
        server = createServer('test-token', undefined, cache, join(root, 'fingerprints'), apiFile);
        assert.deepEqual((await server.inject({method:'GET',url:'/api/organization/vocabulary',headers})).json().tags, [], 'Saved drafts do not contribute suggestions before sources are added');
        const rescanned = await scan(server, moved);
        assert.equal(rescanned.id, shot.id, 'Clip identity survives source/session changes');
        assert.equal(rescanned.id,rescanned.fingerprint.value);
        assert.equal(rescanned.fingerprint.value, shot.fingerprint.value);
        assert.deepEqual(rescanned.organization.tags, ['music/rock'], 'Fingerprint restores drafts after source/session changes');
        await server.inject({ method: 'PATCH', url: '/api/organization', headers, payload: { shotIds: [rescanned.id], action: { field: 'identity', operation: 'add', value: 'STUDIO Name' } } });
        await server.inject({ method: 'PATCH', url: '/api/organization', headers, payload: { shotIds: [rescanned.id], action: { field: 'project', operation: 'add', value: 'Test Project' } } });
        const invalidSkip=await server.inject({method:'PATCH',url:'/api/organization',headers,payload:{shotIds:[rescanned.id],action:{field:'skip',operation:'set',value:'yes'}}});
        assert.equal(invalidSkip.statusCode,400);
        const savedSkip=await server.inject({method:'PATCH',url:'/api/organization',headers,payload:{shotIds:[rescanned.id],action:{field:'skip',operation:'set',value:'true'}}});
        assert.equal(savedSkip.statusCode,400);
        const savedScene = await server.inject({method:'PATCH',url:'/api/organization',headers,payload:{shotIds:[rescanned.id],action:{field:'scene',operation:'set',value:'Walking home, before sunset.'}}});
        assert.equal(savedScene.statusCode,200);
        assert.equal(savedScene.json().collection.shots[0].organization.scene,'Walking home, before sunset.');
        const invalidSceneRequest = await server.inject({method:'PATCH',url:'/api/organization',headers,payload:{shotIds:[rescanned.id],action:{field:'scene',operation:'set',value:'bad/path'}}});
        assert.equal(invalidSceneRequest.statusCode,400);
        const beforeClear = await fs.readFile(apiFile, 'utf8');
        await server.inject({ method: 'DELETE', url: '/api/cache', headers });
        assert.equal(await fs.readFile(apiFile, 'utf8'), beforeClear, 'Clear Cache never removes organization drafts');
        await server.inject({ method: 'PATCH', url: '/api/organization', headers, payload: { shotIds: [rescanned.id], action: { field: 'tags', operation: 'add', value: 'unused-option' } } });
        await server.inject({ method: 'PATCH', url: '/api/organization', headers, payload: { shotIds: [rescanned.id], action: { field: 'tags', operation: 'remove', value: 'unused-option' } } });
        assert.deepEqual((await server.inject({method:'GET',url:'/api/organization/vocabulary',headers})).json().tags,['music/rock'],'Removing the last use prunes the suggestion');
        const optionRemoval = {identity:['STUDIO Name'],project:['Test Project'],tags:[]};
        assert.equal((await server.inject({method:'PATCH',url:'/api/organization/vocabulary',payload:optionRemoval})).statusCode,401);
        assert.equal((await server.inject({method:'PATCH',url:'/api/organization/vocabulary',headers,payload:{...optionRemoval,tags:['bad//tag']}})).statusCode,400);
        const beforeOptionSave = JSON.parse(await fs.readFile(apiFile,'utf8')).drafts;
        const previewRequest=()=>server.inject({method:'POST',url:'/api/organization/vocabulary/preview',headers,payload:optionRemoval});
        assert.equal((await server.inject({method:'POST',url:'/api/organization/vocabulary/preview',payload:optionRemoval})).statusCode,401);
        assert.equal((await server.inject({method:'POST',url:'/api/organization/vocabulary/preview',headers,payload:{...optionRemoval,tags:['bad//tag']}})).statusCode,400);
        const preview=(await previewRequest()).json();
        assert.equal(preview.clips.length,1);
        assert.equal(preview.clips[0].name,'clip.mp4');
        assert.equal(preview.clips[0].path,join(moved,'clip.mp4'));
        const optionResponse=await server.inject({method:'PATCH',url:'/api/organization/vocabulary',headers,payload:{...optionRemoval,reviewToken:preview.reviewToken}});
        assert.equal(optionResponse.statusCode,200);
        assert.equal(optionResponse.json().collection.shots[0].editable,true,'Save edits clips without rescanning');
        assert.ok(optionResponse.json().collection.scans.every(scan=>scan.state==='complete'));
        const removedData=optionResponse.json().collection.shots[0].organization;
        assert.deepEqual(removedData,{identity:null,project:null,scene:'Walking home, before sunset.',group:'',camera:'',rating:null,tags:['music/rock'],notes:beforeOptionSave[organizationKey(rescanned.fingerprint)].data.notes});
        assert.deepEqual((await new OrganizationStore(apiFile).scanned(rescanned.fingerprint,signal)).tags,['music/rock'],'Tags survives option removal and restart');
        const savedOptions=(await server.inject({method:'GET',url:'/api/organization/vocabulary',headers})).json();
        assert.deepEqual(savedOptions,{identity:[],project:[],tags:['music/rock']});
        assert.equal(preview.clips[0].status,'active');
        const rebuilt = savedOptions;
        const cleared = await server.inject({ method: 'PATCH', url: '/api/organization', headers, payload: { shotIds: [rescanned.id], action: { field: 'all', operation: 'clear', value: '' } } });
        assert.equal(cleared.statusCode, 200);
        assert.deepEqual(cleared.json().collection.shots[0].organization, emptyOrganization());
        assert.deepEqual(cleared.json().vocabulary, {...rebuilt,tags:[]}, 'Clearing the last tag removes its suggestion');
        await server.inject({method:'PATCH',url:'/api/organization',headers,payload:{shotIds:[rescanned.id],action:{field:'notes',operation:'set',value:'Discard this draft'}}});
        const tagServer=createServer('test-token',undefined,undefined,undefined,join(root,'tag-suggestions.json'));
        try {
            const loaded=await scan(tagServer,moved);
            await tagServer.inject({method:'PATCH',url:'/api/organization',headers,payload:{shotIds:[loaded.id],action:{field:'tags',operation:'add',value:'loaded-only'}}});
            assert.deepEqual((await tagServer.inject({method:'GET',url:'/api/organization/vocabulary',headers})).json().tags,['loaded-only']);
            await tagServer.inject({method:'POST',url:'/api/workspace/eject',headers,payload:{shotIds:[loaded.id]}});
            assert.deepEqual((await tagServer.inject({method:'GET',url:'/api/organization/vocabulary',headers})).json().tags,[],'Removing a source prunes tags even when its saved draft remains');
        } finally { await tagServer.close(); }
        const cachedFile=join(cache,`${'f'.repeat(64)}.jpg`);
        await fs.writeFile(cachedFile,'temporary thumbnail');
        const sentinel=join(root,'fingerprints','preserve-unrelated.txt');
        await fs.writeFile(sentinel,'unrelated data');
        const linkedRecord=join(root,'fingerprints',`${'e'.repeat(64)}.json`);
        await fs.symlink(join(moved,'clip.mp4'),linkedRecord);
        const beforeReset=(await server.inject({method:'GET',url:'/api/local-data',headers})).json();
        assert.equal(beforeReset.records,1);
        assert.ok(beforeReset.fingerprints>=1);
        assert.equal(beforeReset.clips,1);
        assert.equal((await server.inject({method:'DELETE',url:'/api/local-data',payload:{confirm:true}})).statusCode,401);
        assert.equal((await server.inject({method:'DELETE',url:'/api/local-data',headers})).statusCode,400);
        assert.equal((await server.inject({method:'DELETE',url:'/api/local-data',headers,payload:{confirm:false}})).statusCode,400);
        assert.equal(JSON.parse(await fs.readFile(apiFile,'utf8')).drafts[organizationKey(rescanned.fingerprint)].data.notes,'Discard this draft');
        const reset=await server.inject({method:'DELETE',url:'/api/local-data',headers,payload:{confirm:true}});
        assert.equal(reset.statusCode,200);
        assert.deepEqual(reset.json().collection.shots,[]);
        assert.deepEqual(reset.json().collection.scans,[]);
        assert.deepEqual(reset.json().summary,{bytes:0,files:0,options:0,identities:0,projects:0,tags:0,records:0,fingerprints:0,clips:0});
        await assert.rejects(fs.stat(cachedFile),{code:'ENOENT'});
        assert.equal(await fs.readFile(sentinel,'utf8'),'unrelated data');
        assert.ok((await fs.lstat(linkedRecord)).isSymbolicLink(),'Reset does not follow symlinks');
        assert.deepEqual(JSON.parse(await fs.readFile(apiFile,'utf8')).drafts,{});
        assert.deepEqual((await server.inject({method:'GET',url:'/api/shots',headers})).json().shots,[],'Reads do not restore ejected clips');
        await server.close();
        server=createServer('test-token',undefined,cache,join(root,'fingerprints'),apiFile);
        const fresh=await scan(server,moved);
        assert.deepEqual(fresh.organization,emptyOrganization(),'Re-adding after restart cannot restore deleted drafts');
        // Reset during a queued/active rescan must not let background work restore records.
        const refreshed=await server.inject({method:'POST',url:'/api/workspace/discover',headers,payload:{path:moved}});
        assert.equal(refreshed.statusCode,200);
        assert.equal((await server.inject({method:'DELETE',url:'/api/local-data',headers,payload:{confirm:true}})).statusCode,200);
        await new Promise(resolve=>setTimeout(resolve,100));
        assert.deepEqual((await server.inject({method:'GET',url:'/api/shots',headers})).json().shots,[]);
        assert.deepEqual(JSON.parse(await fs.readFile(apiFile,'utf8')).drafts,{});
        assert.equal(await fs.readFile(join(moved, 'clip.mp4'), 'utf8'), 'synthetic unreadable video');
        console.log('PASS: immediate atomic tag edits, bulk preservation/removal, lowercase hierarchy, persistent Identity/Project options, session Tag suggestions, active/saved reviews, restart/offline restoration, 90-day scan renewal/expiry, corruption and lock recovery.');
    } finally { await server?.close(); await fs.rm(root, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
