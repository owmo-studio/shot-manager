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

        const metadata = (id, attributes) => ({ id, originalFilename: `${id.slice(0, 4)}.MP4`, recordedAt: '2026-12-07T15:03:06-07:00', dateSource: 'camera', dateConfidence: 'declared',
            mediaKind: attributes.mediaKind, metadata: { device: { manufacturer: 'Sony', model: 'FX30' }, frameRate: { nominal: 29.97, rational: '30000/1001', mode: 'constant' }, resolution: { width: 3840, height: 2160 } },
            identity: null, project: 'P', scene: 'Bench', notes: '', tags: [], sequence: '', shot: 'S1', take: 1, camera: 'A', rank: null, ...attributes });
        const insights = { status: 'complete', durationMs: 10000, warnings: [], audio: null, dialogue: { result: { outcome: 'speech' } } };
        const paths = id => ({ media: `Media/${id}.mp4`, proxy: null, subtitles: null, transcript: null, thumbnail: null });
        const clip = (id, attributes, share) => digestClip({ metadata: metadata(id, attributes), insights, streams: null, paths: paths(id), exportedAt: '2026-12-12T00:00:00Z', warnings: [], speechShare: share });
        const folder = { present: async () => true, readLines: async () => [], frameFiles: async () => new Set(), dropClip: async () => {} };
        const merge = async (existing, id, entry) => JSON.parse((await mergeDigest(existing, id, entry, { lines: [], visual: [] }, '2026-12-12T00:00:00Z', [], folder)).content);

        const a = 'a'.repeat(64), b = 'b'.repeat(64), c = 'c'.repeat(64), w = 'd'.repeat(64);
        const talking = clip(a, {}, 0.6);
        assert.deepEqual([talking.attributes.role, talking.attributes.roleSource], ['a-roll', 'suggested'], 'Mostly speech suggests A-roll');
        const set = clip(a, { role: 'establishing' }, 0.6);
        assert.deepEqual([set.attributes.role, set.attributes.roleSource], ['establishing', 'set'], 'A Role someone set wins over the suggestion');
        const unsure = clip(b, { camera: 'B' }, 0.15);
        assert.deepEqual([unsure.attributes.role, unsure.attributes.roleSource], [null, null], 'Some speech suggests nothing');
        const audio = clip(w, { camera: 'W', mediaKind: 'audio' }, 0.9);
        assert.equal(audio.attributes.role, null, 'Audio-only clips get no suggested Role');

        let digest = await merge(undefined, a, set);
        digest = await merge(digest, b, unsure);
        digest = await merge(digest, w, audio);
        digest = await merge(digest, c, clip(c, { shot: 'S2' }, 0));
        const take = digest.takes[digest.clips[a].take];
        assert.equal(take.role, 'establishing', "A take's role is its primary angle's");
        assert.deepEqual(Object.fromEntries(Object.entries(take.angles).map(([label, angle]) => [label, angle.role])), { A: 'establishing', B: null, W: null });
        assert.equal(digest.takes[digest.clips[c].take].role, 'b-roll', 'Silent picture suggests B-roll');
        assert.deepEqual(digest.roles, { 'a-roll': 0, 'b-roll': 1, establishing: 1, unassigned: 2 });
        assert.match(digest.conventions.roles, /a-roll carries the story/);
        assert.match(digest.conventions.roles, /suggested/);

        // Digests written before roles still merge; their clips count as unassigned.
        const older = structuredClone(digest);
        for (const entry of Object.values(older.clips)) { delete entry.attributes.role; delete entry.attributes.roleSource; }
        delete older.roles;
        const merged = await merge(older, c, clip(c, { shot: 'S2' }, 0));
        assert.deepEqual(merged.roles, { 'a-roll': 0, 'b-roll': 1, establishing: 0, unassigned: 3 });

        // Resolve gets a Role column, and a CSV written before it still merges by column name.
        const formatted = resolveFormatter.clip({ ...metadata(a, { role: 'b-roll' }) }, 'mp4');
        assert.equal(formatted.fields.Role, 'B-roll');
        const csv = resolveFormatter.manifest([formatted], '/export');
        const header = csv.split('\r\n')[0].split(',');
        assert.deepEqual(header.slice(-4), ['Rank', 'Role', 'Notes', 'Tags']);
        const beforeRole = csv.split('\r\n').map(line => line.split(',').filter((_, index) => index !== header.indexOf('Role')).join(',')).join('\r\n');
        const other = resolveFormatter.clip({ ...metadata(b, {}) }, 'mp4');
        const combined = resolveFormatter.manifest([other], '/export', beforeRole).split('\r\n');
        assert.deepEqual(combined[0].split(','), header);
        assert.equal(combined.length, 4, 'Both rows survive, plus the trailing line break');
        console.log('PASS: Role and roleSource in clips, take role from the primary angle, role counts, older digests, Resolve Role column and pre-Role CSVs.');
    } finally { await fs.rm(root, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exit(1); });
