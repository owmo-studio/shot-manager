// A close that fails after a verified read (macOS SMB reports an invalidated server handle as EBADF)
// must not fail Export. A close that fails after a write still fails, naming the file. Temporary folders only.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join, resolve } = require('node:path');
(async () => {
    const root = await fs.realpath(await fs.mkdtemp(join(require('node:os').tmpdir(), 'shot-manager-handles-')));
    try {
        const entry = join(root, 'entry.ts');
        await fs.writeFile(entry, ['server/exportFiles.ts', 'server/library.ts', 'server/embedded.ts']
            .map(file => `export * from ${JSON.stringify(resolve(file))};`).join('\n'));
        const bundle = await (await import('vite')).build({ configFile: false, logLevel: 'silent', build: { ssr: true, write: false, rollupOptions: { input: entry, output: { format: 'cjs' } } } });
        const loaded = new (require('node:module'))(__filename, module); loaded.paths = module.paths;
        loaded._compile(bundle.output.find(item => item.type === 'chunk' && item.isEntry).code, __filename);
        const { exportFileIdentity, readExportDocument, readLibraryAsset, readEmbeddedContainer, publishExportFile, contextFiles } = loaded.exports;
        const exportDigestFilename = contextFiles('Context/').digest;

        const library = join(root, 'library'), destination = join(root, 'destination');
        await fs.mkdir(library); await fs.mkdir(join(destination, 'Context'), { recursive: true });
        const id = 'a'.repeat(64);
        await fs.writeFile(join(library, `${id}.insights.json`), '{"ok":true}');
        await fs.writeFile(join(destination, exportDigestFilename), '{"clips":{}}');
        await fs.writeFile(join(root, 'clip.mp4'), Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from('free'), Buffer.alloc(8)]));
        const location = path => ({ path, identity: 'fixture', mount: `//nas/share:${path}:smbfs` });

        // Every close releases the descriptor, then reports EBADF as SMB does.
        const promises = require('node:fs/promises'), open = promises.open;
        let failures = 0;
        promises.open = async (...args) => {
            const handle = await open(...args), close = handle.close.bind(handle);
            handle.close = async () => {
                await close();
                failures++;
                throw Object.assign(new Error('EBADF: bad file descriptor, close'), { code: 'EBADF', syscall: 'close' });
            };
            return handle;
        };
        try {
            assert.ok(await exportFileIdentity(join(library, `${id}.insights.json`), location(library)));
            assert.equal((await readExportDocument(destination, exportDigestFilename, location(destination))).content, '{"clips":{}}');
            assert.equal((await readLibraryAsset(location(library), id, 'insights', 'json', 1024)).bytes.toString(), '{"ok":true}');
            assert.deepEqual((await readEmbeddedContainer(join(root, 'clip.mp4'))).warnings, []);
            assert.ok(failures >= 5, 'reads closed their handles');

            // A failed close after writing may mean the data never reached the volume.
            await assert.rejects(publishExportFile(destination, exportDigestFilename, '{"clips":{"new":{}}}', await exportFileIdentity(join(destination, exportDigestFilename)),
                new AbortController().signal, async () => undefined, location(destination)), /Could not finish writing Context\/digest\.json: EBADF/);
        } finally { promises.open = open; }
        assert.equal(await fs.readFile(join(destination, exportDigestFilename), 'utf8'), '{"clips":{}}', 'the published digest is unchanged');
        assert.deepEqual((await fs.readdir(join(destination, 'Context'))).filter(name => name.endsWith('.partial')), [], 'the staging file is removed');
        console.log('File handle close checks passed.');
    } finally { await fs.rm(root, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exit(1); });
