// Brand codes, Series and Production links: suggestions, slugs, the stored links, migration, pickers and the digest.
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
        const { OrganizationStore, organizationKey, emptyOrganization, suggestBrandCode, optionSlug, normalizeBrandCode, suggestPrimary,
            validateClipAttributes, digestClip, mergeDigest, recordFailure, parseDigest } = loaded.exports;

        // Codes come from the name's letters and avoid codes already taken. Slugs are for folder names.
        assert.equal(suggestBrandCode('OWMO Studio LTD'), 'OWMO');
        assert.equal(suggestBrandCode('CM Shorts'), 'CMSH');
        assert.equal(suggestBrandCode('Jo'), 'JOXX');
        assert.equal(suggestBrandCode('Emma Lee', ['EMMA']), 'EMML');
        assert.equal(normalizeBrandCode(' owmo '), 'OWMO');
        for (const bad of ['OWM', 'OWMOS', 'OW_O', 'OW1O']) assert.throws(() => normalizeBrandCode(bad));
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

        // A version 9 store gains Series and links inferred from its clips. Mixed Productions are flagged, not guessed.
        const legacyFile = join(root, 'legacy.json');
        // Drafts written before 0.18 name identity and project, with no brand or production key.
        const draft = data => { const record = { ...emptyOrganization(), ...data }; if ('identity' in data) delete record.brand; if ('project' in data) delete record.production; return { data: record, lastScannedAt: now, lastEditedAt: now }; };
        await fs.writeFile(legacyFile, JSON.stringify({ version: 9, vocabulary: { identity: ['OWMO Studio LTD', 'Client'], project: ['New Studio Space', 'Shared'], tags: [] }, drafts: {
            [organizationKey(a)]: draft({ identity: 'OWMO Studio LTD', project: 'New Studio Space' }),
            [organizationKey(b)]: draft({ identity: 'OWMO Studio LTD', project: 'Shared' }),
            [organizationKey(c)]: draft({ identity: 'Client', project: 'Shared' }),
        } }));
        const legacy = new OrganizationStore(legacyFile, () => now);
        let options = await legacy.vocabulary();
        assert.deepEqual(options.series, []);
        assert.deepEqual(options.links.brands, { 'OWMO Studio LTD': { code: 'OWMO' }, Client: { code: 'CLIE' } });
        assert.deepEqual(options.links.productions['New Studio Space'], { brand: 'OWMO Studio LTD', series: null });
        assert.deepEqual(options.links.productions.Shared, { brand: null, series: null });
        assert.deepEqual(options.links.mixedProductions, ['Shared']);
        assert.deepEqual(options.brand, ['OWMO Studio LTD', 'Client'], 'Version 9 Identities become Brands');
        assert.equal((await legacy.draftsFor([a]))[organizationKey(a)].data.brand, 'OWMO Studio LTD', 'Drafts written with identity read as brand');

        // Version 10 named Brand identity and Production project: the lists, the codes, each Series' and Production's parent, and the drafts.
        const v10File = join(root, 'v10.json');
        // A receipt signed by 0.17 hashes the attributes under identity and project.
        const { createHash } = require('node:crypto');
        const thumbnailDigest = 'c'.repeat(64);
        const legacyBaseline = { identity: 'OWMO Studio LTD', project: 'Pegboard', scene: '', notes: '', tags: [], sequence: '', shot: '', take: null, camera: '', rank: null, series: 'Tutorials' };
        const sign = attributes => createHash('sha256').update(JSON.stringify([attributes, thumbnailDigest])).digest('hex');
        const legacySigned = sign(legacyBaseline);
        await fs.writeFile(v10File, JSON.stringify({ version: 10, vocabulary: { identity: ['OWMO Studio LTD'], series: ['Tutorials'], project: ['Pegboard'], tags: [] },
            links: { identities: { 'OWMO Studio LTD': { code: 'OWST' } }, series: { Tutorials: { identity: 'OWMO Studio LTD' } },
                projects: { Pegboard: { identity: 'OWMO Studio LTD', series: 'Tutorials' } } },
            drafts: { [organizationKey(a)]: { ...draft({ identity: 'OWMO Studio LTD', series: 'Tutorials', project: 'Pegboard' }), previousProjects: ['Old Edit'],
                libraryBaseline: legacyBaseline, ingestion: { libraryPath: '/Volumes/NAS/library', ingestedAt: new Date(now).toISOString(), thumbnailDigest, signature: legacySigned } },
                [organizationKey(b)]: { ...draft({ identity: 'OWMO Studio LTD' }), libraryBaseline: legacyBaseline,
                ingestion: { libraryPath: '/Volumes/NAS/library', ingestedAt: new Date(now).toISOString(), thumbnailDigest, signature: 'f'.repeat(64) } } } }));
        const v10 = new OrganizationStore(v10File, () => now);
        options = await v10.vocabulary();
        assert.deepEqual(options.brand, ['OWMO Studio LTD']);
        assert.deepEqual(options.production, ['Pegboard']);
        assert.deepEqual(options.links.brands, { 'OWMO Studio LTD': { code: 'OWST' } }, 'Codes survive the rename, including edited ones');
        assert.deepEqual(options.links.series.Tutorials, { brand: 'OWMO Studio LTD' });
        assert.deepEqual(options.links.productions.Pegboard, { brand: 'OWMO Studio LTD', series: 'Tutorials' });
        const migratedDraft = (await v10.draftsFor([a]))[organizationKey(a)];
        assert.equal(migratedDraft.data.brand, 'OWMO Studio LTD');
        assert.equal(migratedDraft.data.production, 'Pegboard');
        assert.deepEqual(migratedDraft.previousProductions, ['Old Edit']);
        const { brand, production, ...rest } = migratedDraft.libraryBaseline;
        assert.deepEqual([brand, production], ['OWMO Studio LTD', 'Pegboard']);
        assert.equal(migratedDraft.ingestion.signature, sign({ brand, production, ...rest }), 'A valid receipt is re-signed under the new names');
        assert.equal((await v10.draftsFor([b]))[organizationKey(b)].ingestion.signature, 'f'.repeat(64), 'A stale receipt stays stale');
        await v10.update([a], { field: 'notes', operation: 'set', value: 'Saved' }, () => true);
        const saved = JSON.parse(await fs.readFile(v10File, 'utf8'));
        assert.equal(saved.version, 11);
        assert.ok(!/identit|project/i.test(JSON.stringify(saved)), 'The saved store names no identity or project');

        // Library sidecars written before 0.18 name identity and project. They read as brand and production, and a rewrite keeps only those.
        const sidecar = { ...emptyOrganization(), identity: 'OWMO Studio LTD', project: 'New Studio Space' }; delete sidecar.brand; delete sidecar.production;
        assert.equal(validateClipAttributes(sidecar).brand, 'OWMO Studio LTD');
        assert.equal(validateClipAttributes(sidecar).production, 'New Studio Space');
        assert.equal('identity' in validateClipAttributes(sidecar) || 'project' in validateClipAttributes(sidecar), false);
        assert.equal(validateClipAttributes({ ...emptyOrganization(), brand: 'New', identity: 'Old' }).brand, 'New', 'brand wins over a stale identity');
        assert.throws(() => validateClipAttributes({ ...emptyOrganization(), brand: undefined }), /Invalid Library attributes/, 'A sidecar must name its Brand, even as null');

        // Picking options follows the links: a new Series or Production is linked to the shots' Brand and Series,
        // a Production brings its Brand and Series, and a Brand drops a Series or Production of another Brand.
        const file = join(root, 'organization.json');
        const store = new OrganizationStore(file, () => now);
        for (const shot of [a, b, c]) await store.scanned(shot, signal);
        const edit = (shots, field, operation, value) => store.update(shots, { field, operation, value }, () => true);
        await edit([a, b], 'brand', 'add', 'OWMO Studio LTD');
        await edit([a, b], 'series', 'add', 'Tutorials');
        let result = await edit([a, b], 'production', 'add', 'Pegboard');
        assert.deepEqual(result.vocabulary.links.series.Tutorials, { brand: 'OWMO Studio LTD' });
        assert.deepEqual(result.vocabulary.links.productions.Pegboard, { brand: 'OWMO Studio LTD', series: 'Tutorials' });
        result = await edit([c], 'production', 'add', 'Pegboard');
        assert.equal(result.drafts[organizationKey(c)].brand, 'OWMO Studio LTD');
        assert.equal(result.drafts[organizationKey(c)].series, 'Tutorials');
        result = await edit([c], 'brand', 'add', 'Client');
        assert.equal(result.drafts[organizationKey(c)].production, null);
        assert.equal('series' in result.drafts[organizationKey(c)], false);
        result = await edit([a], 'series', 'clear', '');
        assert.equal('series' in result.drafts[organizationKey(a)], false, 'Clearing Series removes the key');

        // Configuration sets codes and parents. Codes must be four letters and unique; a Series decides its Production's Brand.
        await assert.rejects(store.setLinks({ brands: { Client: 'OWMO' } }), /code OWMO/);
        await assert.rejects(store.setLinks({ brands: { Client: 'CL' } }), /four letters/);
        await assert.rejects(store.setLinks({ productions: { Pegboard: { brand: 'Client', series: 'Tutorials' } } }), /belongs to OWMO Studio LTD/);
        await assert.rejects(store.setLinks({ series: { Missing: null } }), /no longer an option/);
        options = await store.setLinks({ brands: { Client: 'cmsh' }, productions: { Pegboard: { brand: null, series: null } } });
        assert.equal(options.links.brands.Client.code, 'CMSH');
        assert.deepEqual(options.links.productions.Pegboard, { brand: null, series: null });
        options = await new OrganizationStore(file).vocabulary();
        assert.equal(options.links.brands.Client.code, 'CMSH', 'Links are saved');
        // Removing a Brand clears it from the links of its Series.
        const plan = await store.previewOptions({ brand: ['OWMO Studio LTD'], series: [], production: [], tags: [] });
        assert.deepEqual(plan.clips.map(clip => clip.removals.brand), [['OWMO Studio LTD'], ['OWMO Studio LTD']]);
        const removed = await store.removeOptions({ brand: ['OWMO Studio LTD'], series: [], production: [], tags: [] }, plan.reviewToken);
        assert.deepEqual(removed.vocabulary.links.series.Tutorials, { brand: null });
        assert.equal(removed.vocabulary.links.brands['OWMO Studio LTD'], undefined);

        // The export's primary: the Production with the most footage and its linked Brand and Series.
        const links = { brands: { O: { code: 'OWMO' }, C: { code: 'CMSH' } }, series: { S: { brand: 'O' } }, productions: { P: { brand: 'O', series: 'S' }, Q: { brand: 'C', series: null } } };
        assert.deepEqual(suggestPrimary([
            { attributes: { brand: 'O', production: 'P' }, seconds: 30 },
            { attributes: { brand: 'C', production: 'Q' }, seconds: 20 },
            { attributes: { brand: 'C', production: 'Q' }, seconds: 20 },
        ], links), { brand: 'C', series: null, production: 'Q' });
        assert.deepEqual(suggestPrimary([{ attributes: { brand: 'O', production: 'P' }, seconds: 90 }, { attributes: { brand: 'C', production: 'Q' }, seconds: 20 }], links),
            { brand: 'O', series: 'S', production: 'P' });
        assert.deepEqual(suggestPrimary([{ attributes: { brand: 'O', production: null, series: 'S' } }], links), { brand: 'O', series: 'S', production: null });

        // The digest names the primary and every Brand, Series and Production the clips use, with codes and slugs.
        const metadata = (id, attributes) => ({ id, originalFilename: `${id.slice(0, 4)}.MP4`, recordedAt: '2026-12-07T10:00:00Z', dateSource: 'camera', dateConfidence: 'declared',
            metadata: { device: { manufacturer: 'Sony', model: 'ZV-E10M2' }, frameRate: { nominal: 29.97, rational: '30000/1001', mode: 'constant' }, resolution: { width: 3840, height: 2160 } },
            ...emptyOrganization(), shot: 'S1', ...attributes });
        const insights = { status: 'complete', durationMs: 10000, warnings: [], audio: null, dialogue: { result: { outcome: 'speech' } } };
        const timing = { timecode: '00:00:59;29', timecodeRate: '30000/1001', unresolvedTimecode: false };
        const exportedAt = '2026-12-16T00:00:00Z';
        const clip = (id, attributes) => digestClip({ metadata: metadata(id, attributes), insights, timing, streams: null,
            paths: { media: null, proxy: null, subtitles: null, transcript: null, thumbnail: null }, exportedAt, warnings: [] });
        const folder = { present: async () => true, readLines: async () => [], frameFiles: async () => new Set(), dropClip: async () => {} };
        const hierarchy = { primary: { brand: 'OWMO Studio LTD', series: null, production: 'New Studio Space' },
            links: { brands: { 'OWMO Studio LTD': { code: 'OWMO' } }, series: {}, productions: { 'New Studio Space': { brand: 'OWMO Studio LTD', series: null } } } };
        const [x, y] = ['1'.repeat(64), '2'.repeat(64)];
        let digest = JSON.parse((await mergeDigest(undefined, x, clip(x, { brand: 'OWMO Studio LTD', production: 'New Studio Space', sequence: 'DIY Light Bracket' }),
            { lines: [] }, exportedAt, [], folder, 'context', [], hierarchy)).content);
        assert.equal(digest.schemaVersion, 3);
        assert.deepEqual(digest.primary, { brand: { name: 'OWMO Studio LTD', code: 'OWMO' }, series: null, production: { name: 'New Studio Space', slug: 'new-studio-space' } });
        assert.deepEqual(digest.brands, { 'OWMO Studio LTD': { code: 'OWMO' } });
        assert.deepEqual(digest.series, {});
        assert.deepEqual(digest.productions, { 'New Studio Space': { slug: 'new-studio-space', brand: 'OWMO Studio LTD', series: null } });
        assert.deepEqual(digest.scope, { brands: ['OWMO Studio LTD'], series: [], productions: ['New Studio Space'] });
        assert.equal(digest.clips[x].attributes.series, null);
        assert.equal(digest.clips[x].attributes.sequence, 'DIY Light Bracket');
        assert.deepEqual(digest.warnings, []);
        assert.match(digest.conventions.hierarchy, /Only Brand is guaranteed/);
        assert.match(digest.conventions.primary, /may be null/);
        // A clip without a Brand, or a Brand without a code, is a warning.
        digest = JSON.parse((await mergeDigest(digest, y, clip(y, { brand: 'Guest', series: 'Jams', production: null }),
            { lines: [] }, exportedAt, [], folder, 'context', [], hierarchy)).content);
        assert.deepEqual(digest.brands.Guest, { code: null });
        assert.deepEqual(digest.series, { Jams: { slug: 'jams', brand: null } });
        assert.ok(digest.warnings.some(warning => /Brand Guest has no code/.test(warning)));
        const failed = JSON.parse(recordFailure(undefined, { clip: x, originalFilename: 'x.MP4', error: 'Disk full' }, exportedAt, [], 'context'));
        assert.ok(failed.warnings.includes('No primary Brand was chosen for this export.'));
        // A schema version 2 export names Brand identity and Production project. Updating it keeps its clips, with brand in identity's place.
        const v2 = JSON.parse(JSON.stringify(digest).replace(/"brand"/g, '"identity"').replace(/"brands"/g, '"identities"')
            .replace(/"production"/g, '"project"').replace(/"productions"/g, '"projects"'));
        v2.schemaVersion = 2;
        for (const [key, entry] of Object.entries(v2.clips)) entry.paths.transcript = `Context/Transcripts/${key}.json`;
        const z = 'e'.repeat(64);
        digest = JSON.parse((await mergeDigest(parseDigest(JSON.stringify(v2)), z, clip(z, { brand: 'OWMO Studio LTD', production: 'New Studio Space' }),
            { lines: [] }, exportedAt, [], folder, 'context', [], hierarchy)).content);
        assert.equal(digest.schemaVersion, 3);
        assert.deepEqual(Object.keys(digest.clips[y].attributes), Object.keys(digest.clips[z].attributes), 'A kept clip has the same attribute keys, in order');
        assert.equal(digest.clips[y].attributes.brand, 'Guest');
        assert.deepEqual(digest.scope.brands, ['Guest', 'OWMO Studio LTD']);
        assert.equal(digest.clips[y].attributes.production, null);
        assert.ok(!/identit|"project/i.test(JSON.stringify(digest)), 'The updated digest names no identity or project');
        // An Agent Context export at the top of its folder names its paths without Context/.
        const flat = JSON.parse((await mergeDigest(undefined, x, clip(x, { brand: 'OWMO Studio LTD' }), { lines: [] }, exportedAt, [], folder, 'context', [],
            { ...hierarchy, contextRoot: '' })).content);
        assert.doesNotMatch(JSON.stringify([flat.readingOrder, flat.conventions]), /Context\//);
        assert.match(flat.readingOrder[0], /^Read digest\.json first/);
        assert.match(JSON.stringify(digest.conventions), /Context\//, 'Without a root, paths stay under Context/');
        console.log('Brand, Series and Production checks passed.');
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
})().catch(error => { console.error(error); process.exit(1); });
