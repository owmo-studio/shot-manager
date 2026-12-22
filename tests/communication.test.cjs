// Communication contracts only; no live app data, cards, or Library access.
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
(async () => {
    const { build } = await import('vite');
    const entry = 'communication-fixture';
    const bundle = await build({ configFile: false, logLevel: 'silent', plugins: [{
        name: 'communication-fixture', resolveId(id) { if (id === entry) return '\0' + entry; },
        load(id) { if (id === '\0' + entry) return ['desktop/backendRequest.ts', 'desktop/diagnostics.ts', 'shared/errors.ts', 'client/src/desktop.ts', 'client/src/collectionUpdates.ts']
            .map(file => `export * from ${JSON.stringify(resolve(file))};`).join('\n'); }
    }], build: { ssr: true, write: false, rollupOptions: { input: entry, output: { format: 'cjs' } } } });
    const loaded = new (require('node:module'))(__filename, module);
    loaded._compile(bundle.output.find(item => item.type === 'chunk' && item.isEntry).code, __filename);
    const { requestBackend, AppError, errorDetails, initializeDesktop, CollectionUpdates, SessionDiagnostics } = loaded.exports;
    const request = (options, fetcher) => requestBackend('http://127.0.0.1:1234', 'dummy-token', '/fixture', options, fetcher, 5);
    await assert.rejects(request({method:'PATCH'}, async () => new Response(JSON.stringify({code:'STALE_REVIEW',message:'Review changed.'}), {status:409})),
        error => error instanceof AppError && error.status === 409 && error.code === 'STALE_REVIEW' && error.outcome === 'failed' && error.message === 'Review changed.');
    let writes = 0;
    await assert.rejects(request({method:'PATCH'}, async () => { writes++; throw new Error('Connection lost'); }),
        error => error.code === 'MUTATION_OUTCOME_UNKNOWN' && error.outcome === 'unknown');
    assert.equal(writes, 1);
    const reviewPath = '/api/library/reprocess/review';
    await assert.rejects(requestBackend('http://127.0.0.1:1234', 'dummy-token', reviewPath, {method:'POST'},
        async () => new Response('{"message":"Review unavailable"}', {status:500})),
        error => error.outcome === 'failed' && error.message === 'Review unavailable');
    let reviews = 0;
    await assert.rejects(requestBackend('http://127.0.0.1:1234', 'dummy-token', reviewPath, {method:'POST'},
        async () => { reviews++; throw new Error('Connection lost'); }), error => error.outcome === 'failed');
    assert.equal(reviews, 1);
    await assert.rejects(requestBackend('http://127.0.0.1:1234', 'dummy-token', '/api/sync/review', {method:'POST'},
        async () => new Response('{"message":"This folder holds an Export with media."}', {status:500})),
        error => error.outcome === 'failed' && error.message === 'This folder holds an Export with media.',
        'A refused Export review writes nothing, so its outcome is known');
    let attempts = 0;
    assert.deepEqual(await request({}, async () => {
        if (++attempts === 1) throw new TypeError('fetch failed');
        return new Response('{"ready":true}');
    }), {ready:true});
    const log = new SessionDiagnostics(() => {});
    const check = () => log.check('Backend unavailable', 'Connection lost', true);
    check(); log.check('Backend unavailable'); check();
    assert.deepEqual(log.snapshot(), [], 'A successful poll clears an isolated miss');
    check(); log.check('Backend unavailable', 'Read timed out', true);
    assert.equal(log.snapshot()[0].count, 1, 'A continuing outage is reported once');
    log.check('Backend unavailable'); check(); check();
    assert.equal(log.snapshot()[0].count, 2, 'Another confirmed outage is recorded after recovery');
    log.check('Application status', 'Invalid backend response');
    assert.equal(log.snapshot().at(-1).message, 'Invalid backend response');
    let changes = 0;
    const advice = new SessionDiagnostics(() => { changes++; });
    advice.note('Take', 'a', 'a.mov', 'Skipped'); advice.note('Take', 'a', 'a.mov', 'Skipped');
    assert.equal(advice.snapshot()[0].count, 1, 'Selecting a clip again does not repeat its advice');
    advice.note('Take', 'a', 'a.mov', 'Repeated'); advice.note('Take', 'b', 'b.mov', 'Skipped');
    advice.record('Export', 'Failed', 'a.mov', 'a');
    assert.deepEqual(advice.snapshot().map(entry => entry.message), ['Repeated', 'Skipped', 'Failed'], 'New advice replaces old');
    advice.note('Take', 'a', 'a.mov', null); advice.note('Take', 'a', 'a.mov', null);
    assert.deepEqual(advice.snapshot().map(entry => entry.message), ['Skipped', 'Failed'], 'Resolved advice goes, errors stay');
    assert.equal(changes, 5);
    await assert.rejects(request({method:'PATCH'}, async () => new Response('{"message":"Disk failure"}', {status:500})),
        error => error.outcome === 'unknown' && error.message.includes('Disk failure'));
    assert.deepEqual(await request({method:'PATCH'}, async (_url, options) => {
        assert.equal(options.signal, undefined, 'Mutations do not use a client deadline');
        assert.equal(options.headers.get('Authorization'), 'Bearer dummy-token');
        await new Promise(resolve => setTimeout(resolve, 20));
        return new Response('{"saved":true}');
    }), {saved:true}, 'A save can outlive the read deadline and still be acknowledged');
    await assert.rejects(request({}, async (_url, options) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(new Response('{}')), 50);
        options.signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, {once:true});
    })), error => error.code === 'READ_TIMEOUT' && error.outcome === 'failed');
    const details = errorDetails(new AppError('Review changed.', 'STALE_REVIEW', 'failed', 409));
    global.window = {desktopBridge: {getBackendStatus: async () => JSON.parse(JSON.stringify({ok:false,error:details}))}};
    try {
        initializeDesktop();
        await assert.rejects(window.desktop.getBackendStatus(), error => error instanceof AppError && error.code === 'STALE_REVIEW' && error.status === 409);
    } finally { delete global.window; }
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    let revision = 0, reads = 0, active = 0, maxActive = 0;
    const updates = new CollectionUpdates(async () => {
        reads++; active++; maxActive = Math.max(maxActive, active);
        const snapshotRevision = reads === 1 ? 100 : 200;
        await sleep(20); active--;
        return {revision:snapshotRevision,shots:[],scans:[]};
    }, collection => { revision = collection.revision; }, () => revision, 5);
    for (let i = 1; i <= 100; i++) updates.notify(i);
    await sleep(10);
    updates.notify(200);
    for (let i = 0; i < 100 && revision < 200; i++) await sleep(5);
    assert.equal(revision,200,'Notices arriving during a snapshot fetch are not lost');
    assert.equal(reads,2,'A burst of 101 notices needs two snapshot reads');
    assert.equal(maxActive,1,'Snapshot requests never overlap');
    revision = 300; updates.notify(300); await sleep(10);
    assert.equal(reads,2,'A mutation response that already supplied the revision needs no extra read');
    updates.notify(400); updates.dispose(); await sleep(10);
    assert.equal(reads,2,'Disposal cancels queued reads');
    console.log('PASS: structured IPC errors, read deadlines, acknowledged slow writes, and unknown mutation outcomes.');
})().catch(error => { console.error(error); process.exitCode = 1; });
