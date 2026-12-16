// Identity codes, Series and Project links: suggestions, slugs, the stored links, migration, pickers and the digest.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');

(async () => {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'shot-hierarchy-check-')));
    try {
        const entry = join(root, 'fixture.ts');
        await fs.writeFile(entry, ['shared/organization.ts', 'server/organization.ts', 'server/agentDigest.ts']
            .map(file => `export * from ${JSON.stringify(join(__dirname, '..', file))};`).join('\n'));
        const { build } = await import('vite');
        const bundle = await build({ configFile: false, logLevel: 'silent', build: { ssr: true, write: false,
            rollupOptions: { input: entry, output: { format: 'cjs' } } } });
        const Module = require('node:module');
        const loaded = new Module(__filename, module); loaded.paths = module.paths;
        loaded._compile(bundle.output.find(item => item.type === 'chunk' && item.isEntry).code, __filename);
        const { OrganizationStore, organizationKey, emptyOrganization, suggestIdentityCode, optionSlug, normalizeIdentityCode, suggestPrimary,
            validateClipAttributes, digestClip, mergeDigest, recordFailure } = loaded.exports;

        // Codes come from the name's letters and avoid codes already taken. Slugs are for folder names.
        assert.equal(suggestIdentityCode('OWMO Studio LTD'), 'OWMO');
        assert.equal(suggestIdentityCode('CM Shorts'), 'CMSH');
        assert.equal(suggestIdentityCode('Jo'), 'JOXX');
        assert.equal(suggestIdentityCode('Emma Lee', ['EMMA']), 'EMML');
        assert.equal(normalizeIdentityCode(' owmo '), 'OWMO');
        for (const bad of ['OWM', 'OWMOS', 'OW_O', 'OW1O']) assert.throws(() => normalizeIdentityCode(bad));
        assert.equal(optionSlug('New Studio Space'), 'new-studio-space');
        assert.equal(optionSlug('  Jam #003 — Zoë & Friends! '), 'jam-003-zoe-and-friends');
        assert.equal(optionSlug('***'), null);
        // Series is stored only when set, so records without it keep their shape.
        assert.equal('series' in validateClipAttributes(emptyOrganization()), false);
        assert.equal(validateClipAttributes({ ...emptyOrganization(), series: 'Tutorials' }).series, 'Tutorials');

        const now = Date.now();
        const signal = new AbortController().signal;
        const fp = value => ({ algorithm: 'sha256', scheme: 'sampled-sha256-v2', value: value.repeat(64), fileSize: 10, sampleBytes: 262144, sampledBytes: 10 });
        const [a, b, c] = [fp('a'), fp('b'), fp('c')];

        // A version 9 store gains Series and links inferred from its clips. Mixed Projects are flagged, not guessed.
        const legacyFile = join(root, 'legacy.json');
        const draft = data => ({ data: { ...emptyOrganization(), ...data }, lastScannedAt: now, lastEditedAt: now });
        await fs.writeFile(legacyFile, JSON.stringify({ version: 9, vocabulary: { identity: ['OWMO Studio LTD', 'Client'], project: ['New Studio Space', 'Shared'], tags: [] }, drafts: {
            [organizationKey(a)]: draft({ identity: 'OWMO Studio LTD', project: 'New Studio Space' }),
            [organizationKey(b)]: draft({ identity: 'OWMO Studio LTD', project: 'Shared' }),
            [organizationKey(c)]: draft({ identity: 'Client', project: 'Shared' }),
        } }));
        const legacy = new OrganizationStore(legacyFile, () => now);
        let options = await legacy.vocabulary();
        assert.deepEqual(options.series, []);
        assert.deepEqual(options.links.identities, { 'OWMO Studio LTD': { code: 'OWMO' }, Client: { code: 'CLIE' } });
        assert.deepEqual(options.links.projects['New Studio Space'], { identity: 'OWMO Studio LTD', series: null });
        assert.deepEqual(options.links.projects.Shared, { identity: null, series: null });
        assert.deepEqual(options.links.mixedProjects, ['Shared']);

        // Picking options follows the links: a new Series or Project is linked to the shots' Identity and Series,
        // a Project brings its Identity and Series, and an Identity drops a Series or Project of another Identity.
        const file = join(root, 'organization.json');
        const store = new OrganizationStore(file, () => now);
        for (const shot of [a, b, c]) await store.scanned(shot, signal);
        const edit = (shots, field, operation, value) => store.update(shots, { field, operation, value }, () => true);
        await edit([a, b], 'identity', 'add', 'OWMO Studio LTD');
        await edit([a, b], 'series', 'add', 'Tutorials');
        let result = await edit([a, b], 'project', 'add', 'Pegboard');
        assert.deepEqual(result.vocabulary.links.series.Tutorials, { identity: 'OWMO Studio LTD' });
        assert.deepEqual(result.vocabulary.links.projects.Pegboard, { identity: 'OWMO Studio LTD', series: 'Tutorials' });
        result = await edit([c], 'project', 'add', 'Pegboard');
        assert.equal(result.drafts[organizationKey(c)].identity, 'OWMO Studio LTD');
        assert.equal(result.drafts[organizationKey(c)].series, 'Tutorials');
        result = await edit([c], 'identity', 'add', 'Client');
        assert.equal(result.drafts[organizationKey(c)].project, null);
        assert.equal('series' in result.drafts[organizationKey(c)], false);
        result = await edit([a], 'series', 'clear', '');
        assert.equal('series' in result.drafts[organizationKey(a)], false, 'Clearing Series removes the key');

        // Configuration sets codes and parents. Codes must be four letters and unique; a Series decides its Project's Identity.
        await assert.rejects(store.setLinks({ identities: { Client: 'OWMO' } }), /code OWMO/);
        await assert.rejects(store.setLinks({ identities: { Client: 'CL' } }), /four letters/);
        await assert.rejects(store.setLinks({ projects: { Pegboard: { identity: 'Client', series: 'Tutorials' } } }), /belongs to OWMO Studio LTD/);
        await assert.rejects(store.setLinks({ series: { Missing: null } }), /no longer an option/);
        options = await store.setLinks({ identities: { Client: 'cmsh' }, projects: { Pegboard: { identity: null, series: null } } });
        assert.equal(options.links.identities.Client.code, 'CMSH');
        assert.deepEqual(options.links.projects.Pegboard, { identity: null, series: null });
        options = await new OrganizationStore(file).vocabulary();
        assert.equal(options.links.identities.Client.code, 'CMSH', 'Links are saved');
        // Removing an Identity clears it from the links of its Series.
        const plan = await store.previewOptions({ identity: ['OWMO Studio LTD'], series: [], project: [], tags: [] });
        assert.deepEqual(plan.clips.map(clip => clip.removals.identity), [['OWMO Studio LTD'], ['OWMO Studio LTD']]);
        const removed = await store.removeOptions({ identity: ['OWMO Studio LTD'], series: [], project: [], tags: [] }, plan.reviewToken);
        assert.deepEqual(removed.vocabulary.links.series.Tutorials, { identity: null });
        assert.equal(removed.vocabulary.links.identities['OWMO Studio LTD'], undefined);

        // The export's primary: the Project with the most footage and its linked Identity and Series.
        const links = { identities: { O: { code: 'OWMO' }, C: { code: 'CMSH' } }, series: { S: { identity: 'O' } }, projects: { P: { identity: 'O', series: 'S' }, Q: { identity: 'C', series: null } } };
        assert.deepEqual(suggestPrimary([
            { attributes: { identity: 'O', project: 'P' }, seconds: 30 },
            { attributes: { identity: 'C', project: 'Q' }, seconds: 20 },
            { attributes: { identity: 'C', project: 'Q' }, seconds: 20 },
        ], links), { identity: 'C', series: null, project: 'Q' });
        assert.deepEqual(suggestPrimary([{ attributes: { identity: 'O', project: 'P' }, seconds: 90 }, { attributes: { identity: 'C', project: 'Q' }, seconds: 20 }], links),
            { identity: 'O', series: 'S', project: 'P' });
        assert.deepEqual(suggestPrimary([{ attributes: { identity: 'O', project: null, series: 'S' } }], links), { identity: 'O', series: 'S', project: null });

        // The digest names the primary and every Identity, Series and Project the clips use, with codes and slugs.
        const metadata = (id, attributes) => ({ id, originalFilename: `${id.slice(0, 4)}.MP4`, recordedAt: '2026-12-07T10:00:00Z', dateSource: 'camera', dateConfidence: 'declared',
            metadata: { device: { manufacturer: 'Sony', model: 'ZV-E10M2' }, frameRate: { nominal: 29.97, rational: '30000/1001', mode: 'constant' }, resolution: { width: 3840, height: 2160 } },
            ...emptyOrganization(), shot: 'S1', ...attributes });
        const insights = { status: 'complete', durationMs: 10000, warnings: [], audio: null, dialogue: { result: { outcome: 'speech' } } };
        const timing = { timecode: '00:00:59;29', timecodeRate: '30000/1001', unresolvedTimecode: false };
        const exportedAt = '2026-12-16T00:00:00Z';
        const clip = (id, attributes) => digestClip({ metadata: metadata(id, attributes), insights, timing, streams: null,
            paths: { media: null, proxy: null, subtitles: null, transcript: null, thumbnail: null }, exportedAt, warnings: [] });
        const folder = { present: async () => true, readLines: async () => [], frameFiles: async () => new Set(), dropClip: async () => {} };
        const hierarchy = { primary: { identity: 'OWMO Studio LTD', series: null, project: 'New Studio Space' },
            links: { identities: { 'OWMO Studio LTD': { code: 'OWMO' } }, series: {}, projects: { 'New Studio Space': { identity: 'OWMO Studio LTD', series: null } } } };
        const [x, y] = ['1'.repeat(64), '2'.repeat(64)];
        let digest = JSON.parse((await mergeDigest(undefined, x, clip(x, { identity: 'OWMO Studio LTD', project: 'New Studio Space', sequence: 'DIY Light Bracket' }),
            { lines: [] }, exportedAt, [], folder, 'context', [], hierarchy)).content);
        assert.equal(digest.schemaVersion, 2);
        assert.deepEqual(digest.primary, { identity: { name: 'OWMO Studio LTD', code: 'OWMO' }, series: null, project: { name: 'New Studio Space', slug: 'new-studio-space' } });
        assert.deepEqual(digest.identities, { 'OWMO Studio LTD': { code: 'OWMO' } });
        assert.deepEqual(digest.series, {});
        assert.deepEqual(digest.projects, { 'New Studio Space': { slug: 'new-studio-space', identity: 'OWMO Studio LTD', series: null } });
        assert.deepEqual(digest.scope, { identities: ['OWMO Studio LTD'], series: [], projects: ['New Studio Space'] });
        assert.equal(digest.clips[x].attributes.series, null);
        assert.equal(digest.clips[x].attributes.sequence, 'DIY Light Bracket');
        assert.deepEqual(digest.warnings, []);
        assert.match(digest.conventions.hierarchy, /Only Identity is guaranteed/);
        assert.match(digest.conventions.primary, /may be null/);
        // A clip without an Identity, or an Identity without a code, is a warning.
        digest = JSON.parse((await mergeDigest(digest, y, clip(y, { identity: 'Guest', series: 'Jams', project: null }),
            { lines: [] }, exportedAt, [], folder, 'context', [], hierarchy)).content);
        assert.deepEqual(digest.identities.Guest, { code: null });
        assert.deepEqual(digest.series, { Jams: { slug: 'jams', identity: null } });
        assert.ok(digest.warnings.some(warning => /Identity Guest has no code/.test(warning)));
        const failed = JSON.parse(recordFailure(undefined, { clip: x, originalFilename: 'x.MP4', error: 'Disk full' }, exportedAt, [], 'context'));
        assert.ok(failed.warnings.includes('No primary Identity was chosen for this export.'));
        console.log('Identity, Series and Project checks passed.');
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
})().catch(error => { console.error(error); process.exit(1); });
