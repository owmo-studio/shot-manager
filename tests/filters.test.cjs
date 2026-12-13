const assert = require('node:assert/strict');
const { resolve } = require('node:path');
(async () => {
    const bundle = await (await import('vite')).build({ configFile: false, logLevel: 'silent', build: {
        ssr: true, write: false, rollupOptions: { input: resolve('client/src/clipFilters.ts'), output: { format: 'cjs' } },
    } });
    const loaded = new (require('node:module'))(__filename, module); loaded.paths = module.paths;
    loaded._compile(bundle.output.find(item => item.type === 'chunk' && item.isEntry).code, __filename);
    const { emptyClipFilters, matchesClipFilters, filterOptions, UNASSIGNED_IDENTITY } = loaded.exports;
    const shot = (name, identity, project, model, tags, notes = '') => ({ filename: name,
        metadata: { device: { manufacturer: 'Sony', model } }, organization: { identity, project, tags, notes, scene: '', sequence: '', take: null, shot: '', camera: '' } });
    const shots = [shot('Intro.mp4', 'AGENCY', 'Tour', 'ILME-FX30', ['talk', 'studio'], 'Bright room'),
        shot('Desk.mp4', 'AGENCY', 'Build', 'ILME-FX30', ['studio']),
        shot('Outside.mp4', 'Other', 'Tour', 'ZV-E10M2', ['talk'])];
    const match = filters => shots.filter(shot => matchesClipFilters(shot, { ...emptyClipFilters(), ...filters })).map(shot => shot.filename);
    assert.deepEqual(match({ search: 'INTRO bright' }), [], 'Notes are not searchable');
    assert.deepEqual(match({ search: 'tour studio' }), ['Intro.mp4'], 'Search matches words across Project and Tags');
    assert.deepEqual(match({ search: 'AGENCY' }), [], 'Search does not duplicate Identity filtering');
    assert.deepEqual(match({ identity: 'AGENCY', projects: ['Tour'], tags: ['talk'] }), ['Intro.mp4']);
    assert.deepEqual(match({ projects: ['Tour', 'Build'], tags: ['studio'] }), ['Intro.mp4', 'Desk.mp4'], 'Choices within a facet use OR; facets use AND');
    assert.deepEqual(match({ tags: ['talk', 'studio'] }), shots.map(shot => shot.filename));
    const filters = { ...emptyClipFilters(), identity: 'Other', projects: ['Build'] };
    assert.deepEqual(filterOptions(shots, filters, 'projects'), [['Build', 0], ['Tour', 1]], 'Facet options ignore their own restriction and retain selected zero-count choices');
    assert.deepEqual(match(filters), []);
    assert.deepEqual(match(emptyClipFilters()), shots.map(shot => shot.filename), 'Reset restores every clip');
    assert.deepEqual(match({ tags: ['missing'] }), [], 'Typed unknown tags cannot silently broaden results');
    assert.deepEqual(filterOptions(shots, { ...emptyClipFilters(), search: 'no match anywhere' }, 'projects'), [['Build', 1], ['Tour', 2]], 'Search only affects results, never hierarchical options');
    assert.deepEqual(filterOptions(shots, { ...emptyClipFilters(), tags: ['talk'] }, 'tags'), [['studio', 2], ['talk', 2]], 'All workspace tags remain available');
    const tool = shot('Gear.mov', null, null, null, ['tool', 'studio']);
    const tools = shot('Gear.mov', null, null, null, ['tools']);
    const search = (item, query) => matchesClipFilters(item, { ...emptyClipFilters(), search: query });
    assert.ok(search(tool, 'STUDIO tools') && search(tools, 'tool'));
    assert.equal(search(tools, 'studio tools'), false);
    assert.equal(search(tool, 'stud'), true);
    assert.equal(search(shot('Gear.mov', null, null, null, []), 's'), false);
    assert.equal(search(shot('S.mov', null, null, null, []), 's'), true);
    const unassigned = shot('Unassigned.mp4', null, null, null, []);
    assert.equal(matchesClipFilters(unassigned, { ...emptyClipFilters(), identity: UNASSIGNED_IDENTITY }), true);
    assert.equal(matchesClipFilters(shots[0], { ...emptyClipFilters(), identity: UNASSIGNED_IDENTITY }), false);
    assert.deepEqual(filterOptions(shots, { ...emptyClipFilters(), devices: ['Sony ZV-E10 II'] }, 'projects'), [['Build', 1], ['Tour', 2]], 'Choosing Device first does not restrict earlier Project options');
    assert.deepEqual(filterOptions(shots, { ...emptyClipFilters(), identity: 'Other' }, 'tags'), [['talk', 1]], 'Identity cascades into Tags');
    assert.deepEqual(filterOptions(shots, { ...emptyClipFilters(), projects: ['Build'] }, 'devices'), [['Sony FX30', 1]], 'Project cascades into Device');
    assert.deepEqual(filterOptions(shots, { ...filters, tags: ['studio'] }, 'tags'), [['studio', 0]], 'Incompatible selected values remain removable');
    // Status is a facet too. It needs the view and the queue failures, which the shot alone does not carry.
    const base = { available: true, editable: true, warnings: [], mediaReadiness: { state: 'filled' }, analysisTasks: { shot: 'complete' } };
    const statusShots = [
        { ...shot('Ok.mp4', 'A', 'P', 'X', []), ...base, id: 'ok' },
        { ...shot('Pending.mp4', 'A', 'P', 'X', []), ...base, id: 'pending', ingestState: 'changes-pending' },
        { ...shot('Proxy.mp4', 'A', 'P', 'X', []), ...base, id: 'proxy', mediaReadiness: { state: 'unavailable', retryTask: 'proxy', reason: 'job' } },
        { ...shot('Commit.mp4', 'A', 'P', 'X', []), ...base, id: 'commit' },
    ];
    const context = { mode: 'library', transfers: new Map([['commit', { id: 'commit', filename: 'Commit.mp4', message: 'Disk full', eventId: 'e', kind: 'sync' }]]) };
    const byStatus = statuses => statusShots.filter(item => matchesClipFilters(item, { ...emptyClipFilters(), statuses }, undefined, context)).map(item => item.id);
    assert.deepEqual(byStatus(['failed']), ['proxy', 'commit'], 'Failed includes processing and Export failures');
    assert.deepEqual(byStatus(['failed', 'pending']), ['pending', 'proxy', 'commit'], 'Statuses combine with OR');
    assert.deepEqual(filterOptions(statusShots, emptyClipFilters(), 'statuses', context), [['failed', 2], ['pending', 1], ['idle', 1]], 'Status options keep severity order');
    assert.deepEqual(filterOptions(statusShots, emptyClipFilters(), 'statuses'), [], 'Without a view there are no status options');
    const mixed = [...statusShots, { ...shot('Other.mp4', 'A', 'P', 'ILME-FX30', []), ...base, id: 'other' }];
    assert.deepEqual(filterOptions(mixed, { ...emptyClipFilters(), statuses: ['idle'] }, 'devices', context), [['Sony FX30', 1], ['Sony X', 1]], 'Status cascades into Device');
    assert.deepEqual(filterOptions(mixed, { ...emptyClipFilters(), statuses: ['failed'] }, 'devices', context), [['Sony X', 2]], 'Device options show only the chosen Status');
    assert.deepEqual(filterOptions(mixed, { ...emptyClipFilters(), devices: ['Sony FX30'] }, 'statuses', context), [['failed', 2], ['pending', 1], ['idle', 2]], 'Choosing Device does not restrict the Status above it');
    console.log('PASS: cumulative filters, word search, facet counts, multi-choice matching, empty results and reset.');
})().catch(error => { console.error(error); process.exitCode = 1; });
