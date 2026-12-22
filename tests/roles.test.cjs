// Shot Role in the agent digest and the Resolve CSV, from synthetic entries only.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');

(async () => {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'shot-roles-check-')));
    try {
        const entry = join(root, 'fixture.ts');
        await fs.writeFile(entry, [
            `export * from ${JSON.stringify(join(__dirname, '../server/agentDigest.ts'))};`,
            `export * from ${JSON.stringify(join(__dirname, '../server/resolveExport.ts'))};`,
        ].join('\n'));
        const { build } = await import('vite');
        const bundle = await build({ configFile: false, logLevel: 'silent', build: { ssr: true, write: false,
            rollupOptions: { input: entry, output: { format: 'cjs' } } } });
        const Module = require('node:module');
        const loaded = new Module(__filename, module); loaded.paths = module.paths;
        loaded._compile(bundle.output.find(item => item.type === 'chunk' && item.isEntry).code, __filename);
        const { digestClip, mergeDigest, resolveFormatter } = loaded.exports;
        const copy = value => JSON.parse(JSON.stringify(value));

        const metadata = (id, attributes) => ({ id, originalFilename: `${id.slice(0, 4)}.MP4`, recordedAt: '2026-12-07T15:03:06-07:00', dateSource: 'camera', dateConfidence: 'declared',
            mediaKind: attributes.mediaKind, metadata: { device: { manufacturer: 'Sony', model: 'FX30' }, frameRate: { nominal: 29.97, rational: '30000/1001', mode: 'constant' }, resolution: { width: 3840, height: 2160 } },
            brand: null, production: 'P', scene: 'Bench', notes: '', tags: [], sequence: '', shot: 'S1', take: 1, camera: 'A', rank: null, ...attributes });
        const insights = { status: 'complete', durationMs: 10000, warnings: [], audio: null, dialogue: { result: { outcome: 'speech' } } };
        const paths = id => ({ media: `Media/${id}.mp4`, proxy: null, subtitles: null, transcript: null, thumbnail: null });
        const clip = (id, attributes) => digestClip({ metadata: metadata(id, attributes), insights, streams: null, paths: paths(id), exportedAt: '2026-12-12T00:00:00Z', warnings: [] });
        const folder = { present: async () => true, readLines: async () => [], frameFiles: async () => new Set(), dropClip: async () => {} };
        const merge = async (existing, id, entry) => copy((await mergeDigest(existing, id, entry, { lines: [] }, '2026-12-12T00:00:00Z', [], folder)).digest);

        const a = 'a'.repeat(64), b = 'b'.repeat(64), c = 'c'.repeat(64), w = 'd'.repeat(64);
        const unset = clip(a, {});
        assert.equal(unset.attributes.role, null, 'A clip without a Role has none; Shot Manager never infers one');
        assert.equal('roleSource' in unset.attributes, false);
        const set = clip(a, { role: 'establishing' });
        assert.equal(set.attributes.role, 'establishing');
        const unsure = clip(b, { camera: 'B' });
        const audio = clip(w, { camera: 'W', mediaKind: 'audio' });

        let digest = await merge(undefined, a, set);
        digest = await merge(digest, b, unsure);
        digest = await merge(digest, w, audio);
        digest = await merge(digest, c, clip(c, { shot: 'S2', role: 'b-roll' }));
        const take = digest.takes[digest.clips[a].take];
        assert.equal(take.role, 'establishing', "A take's role is its primary angle's");
        assert.deepEqual(Object.fromEntries(Object.entries(take.angles).map(([label, angle]) => [label, angle.role])), { A: 'establishing', B: null, W: null });
        assert.equal(digest.takes[digest.clips[c].take].role, 'b-roll', 'A set B-roll role reaches its take');
        assert.deepEqual(digest.roles, { 'a-roll': 0, 'b-roll': 1, cutaway: 0, establishing: 1, transition: 0, unassigned: 2 });
        assert.match(digest.conventions.roles, /a-roll \(A — Narrative\) carries the story/);
        assert.deepEqual(Object.fromEntries(Object.entries(digest.roleLegend).map(([key, role]) => [key, `${role.letter} — ${role.name}`])),
            { 'a-roll': 'A — Narrative', 'b-roll': 'B — Illustrative', cutaway: 'C — Cutaway', establishing: 'E — Establishing', transition: 'T — Transition' });
        assert.match(digest.roleLegend.transition.definition, /bridge two separate moments/);
        for (const key of Object.keys(digest.roleLegend)) assert.match(digest.conventions.roles, new RegExp(`\\b${key} \\(`), `conventions.roles explains ${key}`);
        assert.doesNotMatch(digest.conventions.roles, /suggest/);
        assert.match(digest.conventions.cameras, /S \(Screen\)/, 'conventions.cameras names S as Screen');
        assert.match(digest.conventions.cameras, /screen or game capture/);

        // Digests written before roles still merge; their clips count as unassigned.
        const older = structuredClone(digest);
        for (const entry of Object.values(older.clips)) { delete entry.attributes.role; }
        delete older.roles;
        const merged = await merge(older, c, clip(c, { shot: 'S2', role: 'b-roll' }));
        assert.deepEqual(merged.roles, { 'a-roll': 0, 'b-roll': 1, cutaway: 0, establishing: 0, transition: 0, unassigned: 3 });

        // Resolve gets a Role column, and a CSV written before it still merges by column name.
        const formatted = resolveFormatter.clip({ ...metadata(a, { role: 'b-roll' }) }, 'mp4');
        assert.equal(formatted.fields.Role, 'B — Illustrative');
        assert.equal(resolveFormatter.clip({ ...metadata(a, { role: 'establishing' }) }, 'mp4').fields.Role, 'E — Establishing');
        const csv = resolveFormatter.manifest([formatted], '/export');
        const header = csv.split('\r\n')[0].split(',');
        assert.deepEqual(header.slice(-4), ['Rank', 'Role', 'Notes', 'Tags']);
        // The layout before Role had no Series or Key audio, and named Brand Identity and Production Project.
        const beforeRole = csv.split('\r\n').map((line, row) => line.split(',').filter((_, index) => !['Role', 'Series', 'Key audio'].includes(header[index]))
            .map(cell => row === 0 && cell === 'Brand' ? 'Identity' : row === 0 && cell === 'Production' ? 'Project' : cell).join(',')).join('\r\n');
        const other = resolveFormatter.clip({ ...metadata(b, {}) }, 'mp4');
        const combined = resolveFormatter.manifest([other], '/export', beforeRole).split('\r\n');
        assert.deepEqual(combined[0].split(','), header);
        assert.equal(combined.length, 4, 'Both rows survive, plus the trailing line break');
        console.log('PASS: five Role labels and their definitions, manual Role in clips, take role from the primary angle, role counts, older digests, Resolve Role column and pre-Role CSVs.');
    } finally { await fs.rm(root, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exit(1); });
