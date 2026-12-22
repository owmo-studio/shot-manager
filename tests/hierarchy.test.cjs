// Brand keys, Series and Production links: suggestions, slugs, the stored links, migration, pickers and the digest.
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
        const { OrganizationStore, organizationKey, emptyOrganization, brandKey, normalizeBrand, optionSlug, suggestPrimary,
            validateClipAttributes, digestClip, mergeDigest, recordFailure, parseDigest, validateOptionRemovals } = loaded.exports;
        const copy = value => JSON.parse(JSON.stringify(value));

        // A Brand's key comes from its name: lowercase, one dash per run of spaces and dashes, none at the ends.
        assert.equal(brandKey('OWMO Studio LTD'), 'owmo-studio-ltd');
        assert.equal(brandKey('OWMO Studio'), 'owmo-studio');
        assert.equal(brandKey(' CM -- Shorts 2 - '), 'cm-shorts-2');
        assert.equal(brandKey('Zoë Films'), 'zoe-films');
        assert.equal(brandKey('Jam & Co'), null, 'A name with other characters has no key');
        assert.equal(normalizeBrand('  OWMO   Studio '), 'OWMO Studio', 'Spaces collapse to one');
        assert.equal(normalizeBrand('Studio-9'), 'Studio-9');
        for (const bad of ['Jam & Co', 'OWMO_Studio', 'A.B', '---', 'Studio!']) assert.throws(() => normalizeBrand(bad), /only letters, numbers, spaces and dashes/);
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

        // A version 9 store gains Series and links inferred from its clips. A Production used by two Brands belongs to both.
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
        assert.equal('brands' in options.links, false, 'Keys come from the names, so nothing is stored per Brand');
        assert.deepEqual(options.links.productions['New Studio Space'], { brands: ['OWMO Studio LTD'], series: null });
        assert.deepEqual(options.links.productions.Shared, { brands: ['Client', 'OWMO Studio LTD'], series: null });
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
        assert.equal('brands' in options.links, false, 'Version 11 codes are dropped');
        assert.deepEqual(options.links.series.Tutorials, { brands: ['OWMO Studio LTD'] }, 'A Brand becomes the first of its Brands');
        assert.deepEqual(options.links.productions.Pegboard, { brands: ['OWMO Studio LTD'], series: 'Tutorials' });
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
        assert.equal(saved.version, 12);
        assert.ok(!/identit|project/i.test(JSON.stringify(saved)), 'The saved store names no identity or project');

        // Library sidecars written before 0.18 name identity and project. They read as brand and production, and a rewrite keeps only those.
        const sidecar = { ...emptyOrganization(), identity: 'OWMO Studio LTD', project: 'New Studio Space' }; delete sidecar.brand; delete sidecar.production;
        assert.equal(validateClipAttributes(sidecar).brand, 'OWMO Studio LTD');
        assert.equal(validateClipAttributes(sidecar).production, 'New Studio Space');
        assert.equal('identity' in validateClipAttributes(sidecar) || 'project' in validateClipAttributes(sidecar), false);
        assert.equal(validateClipAttributes({ ...emptyOrganization(), brand: 'New', identity: 'Old' }).brand, 'New', 'brand wins over a stale identity');
        // Before 0.20 a Primary audio flag stood for Dialogue key audio. Sidecars and drafts read it as keyAudio dialogue, in its place,
        // and a receipt signed with the flag is re-signed; a stale one stays stale.
        assert.deepEqual(validateClipAttributes({ ...emptyOrganization(), primaryAudio: true }), { ...emptyOrganization(), keyAudio: 'dialogue' });
        assert.deepEqual(validateClipAttributes({ ...emptyOrganization(), primaryAudio: false }), emptyOrganization());
        assert.equal(validateClipAttributes({ ...emptyOrganization(), keyAudio: 'music', primaryAudio: true }).keyAudio, 'music', 'keyAudio wins over a stale primaryAudio');
        assert.throws(() => validateClipAttributes({ ...emptyOrganization(), keyAudio: 'speech' }), /Invalid Library attributes/);
        const flagged = { ...emptyOrganization(), role: 'a-roll', primaryAudio: true, series: 'Tutorials' };
        const keyFile = join(root, 'primary-audio.json');
        const receipt = signature => ({ libraryPath: '/Volumes/NAS/library', ingestedAt: new Date(now).toISOString(), thumbnailDigest, signature });
        await fs.writeFile(keyFile, JSON.stringify({ version: 12, vocabulary: { brand: [], series: ['Tutorials'], production: [], tags: [] }, links: { series: {}, productions: {} }, drafts: {
            [organizationKey(a)]: { data: flagged, libraryBaseline: flagged, lastScannedAt: now, lastEditedAt: now, ingestion: receipt(sign(flagged)) },
            [organizationKey(b)]: { data: flagged, libraryBaseline: flagged, lastScannedAt: now, lastEditedAt: now, ingestion: receipt('f'.repeat(64)) } } }));
        const keyStore = new OrganizationStore(keyFile, () => now);
        const keyDrafts = await keyStore.draftsFor([a, b]);
        const keyed = { ...emptyOrganization(), role: 'a-roll', keyAudio: 'dialogue', series: 'Tutorials' };
        assert.deepEqual(keyDrafts[organizationKey(a)].data, keyed);
        assert.deepEqual(keyDrafts[organizationKey(a)].libraryBaseline, keyed);
        assert.equal(keyDrafts[organizationKey(a)].ingestion.signature, sign(keyed), 'A receipt signed with primaryAudio is re-signed as keyAudio');
        assert.equal(keyDrafts[organizationKey(b)].ingestion.signature, 'f'.repeat(64), 'A stale receipt stays stale');
        await keyStore.update([a], { field: 'keyAudio', operation: 'set', value: 'music' }, () => true);
        assert.equal((await keyStore.draftsFor([a]))[organizationKey(a)].data.keyAudio, 'music');
        await keyStore.update([a], { field: 'keyAudio', operation: 'set', value: '' }, () => true);
        assert.equal('keyAudio' in (await keyStore.draftsFor([a]))[organizationKey(a)].data, false, 'Not key audio stores nothing');
        assert.ok(!JSON.stringify(JSON.parse(await fs.readFile(keyFile, 'utf8'))).includes('primaryAudio'), 'The saved store names no primaryAudio');
        assert.throws(() => validateClipAttributes({ ...emptyOrganization(), brand: undefined }), /Invalid Library attributes/, 'A sidecar must name its Brand, even as null');

        // Picking options follows the links: a clip's Series and Production belong to its Brand, a Production brings its
        // Series, and one of a single Brand brings that Brand. A new Brand keeps the clip's Series and Production and adds them to it.
        const file = join(root, 'organization.json');
        const store = new OrganizationStore(file, () => now);
        for (const shot of [a, b, c]) await store.scanned(shot, signal);
        const edit = (shots, field, operation, value) => store.update(shots, { field, operation, value }, () => true);
        await edit([a, b], 'brand', 'add', 'OWMO Studio LTD');
        await edit([a, b], 'series', 'add', 'Tutorials');
        let result = await edit([a, b], 'production', 'add', 'Pegboard');
        assert.deepEqual(result.vocabulary.links.series.Tutorials, { brands: ['OWMO Studio LTD'] });
        assert.deepEqual(result.vocabulary.links.productions.Pegboard, { brands: ['OWMO Studio LTD'], series: 'Tutorials' });
        result = await edit([c], 'production', 'add', 'Pegboard');
        assert.equal(result.drafts[organizationKey(c)].brand, 'OWMO Studio LTD');
        assert.equal(result.drafts[organizationKey(c)].series, 'Tutorials');
        result = await edit([c], 'brand', 'add', 'Client');
        assert.equal(result.drafts[organizationKey(c)].production, 'Pegboard', 'A new Brand keeps the Production');
        assert.equal(result.drafts[organizationKey(c)].series, 'Tutorials', 'and the Series');
        assert.deepEqual(result.vocabulary.links.productions.Pegboard, { brands: ['Client', 'OWMO Studio LTD'], series: 'Tutorials' }, 'They join the new Brand');
        assert.deepEqual(result.vocabulary.links.series.Tutorials, { brands: ['Client', 'OWMO Studio LTD'] });
        result = await edit([a], 'series', 'clear', '');
        assert.equal('series' in result.drafts[organizationKey(a)], false, 'Clearing Series removes the key');

        // A new Brand's name must give it a key, and no two Brands may share one. Existing names apply as they are.
        await assert.rejects(edit([c], 'brand', 'add', 'Jam & Co'), /only letters, numbers, spaces and dashes/);
        await assert.rejects(edit([c], 'brand', 'add', 'OWMO-Studio  LTD'), /same key as OWMO Studio LTD \(owmo-studio-ltd\)/);
        assert.equal((await edit([c], 'brand', 'add', 'owmo studio ltd')).drafts[organizationKey(c)].brand, 'OWMO Studio LTD', 'A different case picks the existing Brand');
        await edit([c], 'brand', 'add', 'Client');
        options = await new OrganizationStore(file).vocabulary();
        assert.deepEqual(options.links.productions.Pegboard, { brands: ['Client', 'OWMO Studio LTD'], series: 'Tutorials' }, 'Links are saved');

        // Configuration takes a Production out of one Brand: that Brand's clips lose it, the other Brand's keep it.
        let unlink = { brand: [], series: [], production: [], tags: [], unlinks: [{ brand: 'Client', field: 'production', name: 'Pegboard' }] };
        let plan = await store.previewOptions(unlink);
        assert.deepEqual(plan.clips.map(clip => [clip.key, clip.removals.production]), [[organizationKey(c), ['Pegboard']]]);
        let removed = await store.removeOptions(unlink, plan.reviewToken);
        assert.equal(removed.drafts[organizationKey(c)].production, null);
        assert.equal(removed.drafts[organizationKey(a)].production, 'Pegboard');
        assert.deepEqual(removed.vocabulary.links.productions.Pegboard, { brands: ['OWMO Studio LTD'], series: 'Tutorials' });
        // Out of its last Brand and named by no clip, a Series is gone.
        unlink = { brand: [], series: [], production: [], tags: [], unlinks: [{ brand: 'Client', field: 'series', name: 'Tutorials' }, { brand: 'OWMO Studio LTD', field: 'series', name: 'Tutorials' }] };
        plan = await store.previewOptions(unlink);
        removed = await store.removeOptions(unlink, plan.reviewToken);
        assert.equal(removed.vocabulary.series.includes('Tutorials'), false);
        assert.equal(removed.vocabulary.links.productions.Pegboard.series, null);
        assert.throws(() => validateOptionRemovals({ brand: [], production: [], tags: [], unlinks: [{ brand: 'X', field: 'tags', name: 'Y' }] }), /Invalid option lists/);
        // Removing a Brand takes it out of the links, and its Series and Productions stay with their other Brands.
        await edit([c], 'production', 'add', 'Pegboard');
        plan = await store.previewOptions({ brand: ['OWMO Studio LTD'], series: [], production: [], tags: [] });
        assert.deepEqual(plan.clips.map(clip => clip.removals.brand), [['OWMO Studio LTD'], ['OWMO Studio LTD']]);
        removed = await store.removeOptions({ brand: ['OWMO Studio LTD'], series: [], production: [], tags: [] }, plan.reviewToken);
        assert.deepEqual(removed.vocabulary.links.productions.Pegboard, { brands: ['Client'], series: null });
        // Configuration removes a Brand with its Series and Productions: its clips lose them.
        const brandRemoval = { brand: ['Client'], series: [], production: [], tags: [], unlinks: [{ brand: 'Client', field: 'production', name: 'Pegboard' }] };
        plan = await store.previewOptions(brandRemoval);
        assert.deepEqual(plan.clips.map(clip => [clip.removals.brand, clip.removals.production]), [[['Client'], ['Pegboard']]]);
        removed = await store.removeOptions(brandRemoval, plan.reviewToken);
        assert.deepEqual(removed.vocabulary.links.productions.Pegboard, { brands: [], series: null }, 'Clips of no Brand still name it, so it moves to No Brand');
        assert.deepEqual([removed.drafts[organizationKey(c)].brand, removed.drafts[organizationKey(c)].production], [null, null]);

        // The export's primary: the Production with the most footage and its linked Brand and Series.
        const links = { series: { S: { brands: ['O'] } }, productions: { P: { brands: ['O'], series: 'S' }, Q: { brands: ['C'], series: null } } };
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
            links: { series: {}, productions: { 'New Studio Space': { brands: ['OWMO Studio LTD'], series: null } } } };
        const [x, y] = ['1'.repeat(64), '2'.repeat(64)];
        let digest = copy((await mergeDigest(undefined, x, clip(x, { brand: 'OWMO Studio LTD', production: 'New Studio Space', sequence: 'DIY Light Bracket' }),
            { lines: [] }, exportedAt, [], folder, 'context', [], hierarchy)).digest);
        assert.equal(digest.schemaVersion, 6);
        assert.deepEqual(digest.primary, { brand: { name: 'OWMO Studio LTD', key: 'owmo-studio-ltd' }, series: null, production: { name: 'New Studio Space', slug: 'new-studio-space' } });
        assert.deepEqual(digest.brands, { 'OWMO Studio LTD': { key: 'owmo-studio-ltd' } });
        assert.match(digest.conventions.hierarchy, /brands gives each Brand its key/);
        assert.deepEqual(digest.series, {});
        assert.deepEqual(digest.productions, { 'New Studio Space': { slug: 'new-studio-space', brands: ['OWMO Studio LTD'], series: null } });
        assert.deepEqual(digest.scope, { brands: ['OWMO Studio LTD'], series: [], productions: ['New Studio Space'] });
        assert.equal(digest.clips[x].attributes.series, null);
        assert.equal(digest.clips[x].attributes.sequence, 'DIY Light Bracket');
        assert.deepEqual(digest.warnings, []);
        assert.match(digest.conventions.hierarchy, /Only Brand is guaranteed/);
        assert.match(digest.conventions.primary, /may be null/);
        // A clip without a Brand, or a Brand named before 0.19 that has no key, is a warning.
        digest = copy((await mergeDigest(digest, y, clip(y, { brand: 'Guest & Co', series: 'Jams', production: null }),
            { lines: [] }, exportedAt, [], folder, 'context', [], hierarchy)).digest);
        assert.deepEqual(digest.brands['Guest & Co'], { key: null });
        assert.deepEqual(digest.series, { Jams: { slug: 'jams', brands: [] } });
        assert.ok(digest.warnings.some(warning => /Brand Guest & Co has no key\. Rename it/.test(warning)));
        const failed = copy(recordFailure(undefined, { clip: x, originalFilename: 'x.MP4', error: 'Disk full' }, exportedAt, [], 'context'));
        assert.ok(failed.warnings.includes('No primary Brand was chosen for this export.'));
        // A schema version 2 export names Brand identity and Production project. Updating it keeps its clips, with brand in identity's place.
        const v2 = JSON.parse(JSON.stringify(digest).replace(/"brand"/g, '"identity"').replace(/"brands"/g, '"identities"')
            .replace(/"production"/g, '"project"').replace(/"productions"/g, '"projects"'));
        v2.schemaVersion = 2;
        for (const [key, entry] of Object.entries(v2.clips)) entry.paths.transcript = `Context/Transcripts/${key}.json`;
        const z = 'e'.repeat(64);
        digest = copy((await mergeDigest(parseDigest(JSON.stringify(v2)), z, clip(z, { brand: 'OWMO Studio LTD', production: 'New Studio Space' }),
            { lines: [] }, exportedAt, [], folder, 'context', [], hierarchy)).digest);
        assert.equal(digest.schemaVersion, 6);
        assert.deepEqual(Object.keys(digest.clips[y].attributes), Object.keys(digest.clips[z].attributes), 'A kept clip has the same attribute keys, in order');
        assert.equal(digest.clips[y].attributes.brand, 'Guest & Co');
        assert.deepEqual(digest.scope.brands, ['Guest & Co', 'OWMO Studio LTD']);
        assert.equal(digest.clips[y].attributes.production, null);
        assert.ok(!/identit|"project/i.test(JSON.stringify(digest)), 'The updated digest names no identity or project');
        // An Agent Context export at the top of its folder names its paths without Context/.
        const flat = copy((await mergeDigest(undefined, x, clip(x, { brand: 'OWMO Studio LTD' }), { lines: [] }, exportedAt, [], folder, 'context', [],
            { ...hierarchy, contextRoot: '' })).digest);
        assert.doesNotMatch(JSON.stringify([flat.readingOrder, flat.conventions]), /Context\//);
        assert.match(flat.readingOrder[0], /^Read digest\.json first/);
        assert.match(JSON.stringify(digest.conventions), /Context\//, 'Without a root, paths stay under Context/');
        console.log('Brand, Series and Production checks passed.');
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
})().catch(error => { console.error(error); process.exit(1); });
