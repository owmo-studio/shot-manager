// The Take label's warnings: a Camera repeated in a take, skipped take numbers, and clips left unnumbered.
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
(async () => {
    const bundle = await (await import('vite')).build({ configFile: false, logLevel: 'silent', build: {
        ssr: true, write: false, rollupOptions: { input: resolve('client/src/takeIssues.ts'), output: { format: 'cjs' } },
    } });
    const loaded = new (require('node:module'))(__filename, module); loaded.paths = module.paths;
    loaded._compile(bundle.output.find(item => item.type === 'chunk' && item.isEntry).code, __filename);
    const { takeIssues } = loaded.exports;
    const clip = (id, take, camera = '', more = {}, model = null) => ({ id, filename: id + '.mov', metadata: { device: { manufacturer: null, model } },
        organization: { production: 'Tour', sequence: '', shot: 'INTRO', take, camera, ...more } });
    const issue = (one, ...others) => takeIssues([one], [one, ...others]).get(one.id);

    assert.match(issue(clip('b', 1, 'A'), clip('a', 1, 'A')), /Take 1 is already used by a\.mov \(Camera A\)/);
    assert.equal(issue(clip('b', 1, 'B'), clip('a', 1, 'A')), undefined, 'Two Cameras are angles of one take');
    assert.equal(issue(clip('b', 2, 'A'), clip('a', 1, 'A')), undefined);
    for (const other of [{ shot: 'OUTRO' }, { sequence: '2' }, { production: 'Build' }])
        assert.equal(issue(clip('b', 1, 'A'), clip('a', 1, 'A', other)), undefined, 'Only the same Production, Sequence and Shot is compared');
    assert.equal(issue(clip('b', 1, 'A', { shot: '' }), clip('a', 1, 'A', { shot: '' })), undefined, 'Clips with no Shot are unrelated');
    assert.match(issue(clip('b', 1, '', {}, 'ILME-FX30'), clip('a', 1, '', {}, 'ILME-FX30')), /FX30, no Camera set/);
    assert.equal(issue(clip('b', 1, '', {}, 'ZV-E10M2'), clip('a', 1, '', {}, 'ILME-FX30')), undefined);
    assert.equal(issue(clip('b', 1), clip('a', 1)), undefined, 'Unknown devices are not assumed to be the same camera');
    assert.equal(issue(clip('b', 1, 'W'), clip('a', 1, 'W')), undefined, 'A take can have several audio recorders');

    assert.match(issue(clip('b', 3, 'A'), clip('a', 1, 'A')), /no Take 2\./);
    assert.match(issue(clip('b', 5, 'A'), clip('a', 1, 'A')), /no Take 2 to 4\./);
    assert.match(issue(clip('a', 2, 'A')), /no Take 1\./);
    assert.equal(issue(clip('a', 1, 'A'), clip('b', 3, 'A')), undefined, 'The clip after the gap is flagged, not the one before');
    assert.match(issue(clip('b', null, 'A'), clip('a', 1, 'A')), /has no Take/);
    assert.equal(issue(clip('b', null, 'A'), clip('a', null, 'A')), undefined, 'A Shot need not be numbered at all');

    const draft = clip('a', 2, 'A'), published = clip('a', 1, 'A');
    assert.match(takeIssues([draft], [draft, published]).get('a'), /no Take 1/, 'A clip is never compared with its own copy in the other tab');
    const elsewhere = clip('b', 1, 'A', { shot: 'OUTRO' }), stale = clip('b', 1, 'A');
    assert.equal(takeIssues([published], [published, elsewhere, stale]).size, 0, 'The first copy of a clip has the current labels');
    assert.deepEqual([...takeIssues([clip('a', 1, 'A'), clip('b', 1, 'A')], []).keys()], ['a', 'b'], 'Selected clips are compared with each other');
    console.log('PASS: Take warnings cover repeated Cameras, skipped numbers and unnumbered clips.');
})().catch(error => { console.error(error); process.exitCode = 1; });
