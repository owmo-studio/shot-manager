// The export copy on generated files: contents, replacement, interruption and small disk images. No real media.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { randomBytes } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const MB = 1024 * 1024;

(async () => {
    const root = await fs.realpath(await fs.mkdtemp(join(require('node:os').tmpdir(), 'shot-export-copy-')));
    const mounts = [];
    try {
        const bundle = await (await import('vite')).build({ configFile: false, logLevel: 'silent', build: { ssr: true, write: false, rollupOptions: { input: resolve('server/exportCopy.ts'), output: { format: 'cjs' } } } });
        const loaded = new (require('node:module'))(__filename, module); loaded.paths = module.paths;
        loaded._compile(bundle.output.find(item => item.type === 'chunk' && item.isEntry).code, __filename);
        const { copyForExport } = loaded.exports;
        const live = new AbortController().signal, none = () => undefined;
        const folder = join(root, 'export'); await fs.mkdir(folder);
        const source = join(root, 'source.mov'), target = join(folder, 'clip.mov'), bytes = randomBytes(40 * MB + 123);
        await fs.writeFile(source, bytes);
        const recorded = new Date('2026-11-01T10:00:00Z'); await fs.utimes(source, recorded, recorded);
        const only = async names => assert.deepEqual((await fs.readdir(folder)).sort(), names);

        const seen = [];
        await copyForExport(source, target, live, percent => seen.push(percent));
        assert.ok(bytes.equals(await fs.readFile(target)));
        assert.equal((await fs.stat(target)).mtimeMs, recorded.getTime(), 'The copy keeps the modified time');
        assert.ok(seen.length > 3 && seen.at(-1) === 100 && seen.every((value, index) => !index || value >= seen[index - 1]));
        await only(['clip.mov']);

        // Exporting again keeps a good file, and replaces a damaged one that has the same size and time.
        const first = (await fs.stat(target)).ino;
        await copyForExport(source, target, live, none);
        assert.equal((await fs.stat(target)).ino, first, 'An unchanged file is not copied again');
        const damaged = Buffer.from(bytes); damaged.fill(0, 10 * MB, 14 * MB);
        await fs.writeFile(target, damaged); await fs.utimes(target, recorded, recorded);
        await copyForExport(source, target, live, none);
        assert.ok(bytes.equals(await fs.readFile(target)), 'A damaged file is replaced');
        const small = join(root, 'small.mov'); await fs.writeFile(small, '');
        await copyForExport(small, join(folder, 'empty.mov'), live, none);
        assert.equal((await fs.stat(join(folder, 'empty.mov'))).size, 0); await fs.unlink(join(folder, 'empty.mov'));

        // Cancelling, a source that changes and a destination that changes all leave the existing file alone.
        const old = Buffer.from('previous export'); await fs.writeFile(target, old);
        const cancel = new AbortController();
        await assert.rejects(copyForExport(source, target, cancel.signal, () => cancel.abort(new Error('Stopped'))), /[Ss]topped/);
        let once = true;
        await assert.rejects(copyForExport(source, target, live, () => { if (once) { once = false; require('node:fs').appendFileSync(source, 'x'); } }), /Library file changed while it was copied/);
        assert.deepEqual(await fs.readFile(target), old); await only(['clip.mov']);
        await fs.writeFile(source, bytes); await fs.utimes(source, recorded, recorded);
        await assert.rejects(copyForExport(source, target, live, () => require('node:fs').writeFileSync(target, 'someone else')), /Destination files changed/);
        assert.equal(await fs.readFile(target, 'utf8'), 'someone else'); await only(['clip.mov']);

        // A copy that was stored wrongly never gets the real name.
        const probe = await fs.open(source), handle = Object.getPrototypeOf(probe); await probe.close();
        const write = handle.write;
        handle.write = function (buffer, offset, length, position) {
            if (position === 16 * MB) { const wrong = Buffer.alloc(length); return write.call(this, wrong, 0, length, position); }
            return write.call(this, buffer, offset, length, position);
        };
        try { await assert.rejects(copyForExport(source, target, live, none), /exported copy does not match the Library: its contents differ near byte/); }
        finally { handle.write = write; }
        assert.equal(await fs.readFile(target, 'utf8'), 'someone else'); await only(['clip.mov']);

        // Links are refused, and only this file's own old partials are cleared.
        const link = join(root, 'link.mov'); await fs.symlink(source, link);
        await assert.rejects(copyForExport(link, target, live, none));
        const uuid = '00000000-0000-4000-8000-000000000000', stale = `.clip.mov.${uuid}.partial`, recent = `.clip.mov.${uuid.replace('8', '9')}.partial`, other = `.other.mov.${uuid}.partial`;
        for (const name of [stale, recent, other]) await fs.writeFile(join(folder, name), 'x');
        const longAgo = new Date(Date.now() - 2 * 24 * 60 * 60_000);
        for (const name of [stale, other]) await fs.utimes(join(folder, name), longAgo, longAgo);
        await copyForExport(source, target, live, none);
        await only([recent, other, 'clip.mov'].sort());

        // A full disk, then a disk that disconnects mid-copy.
        const image = (name, size) => {
            const file = join(root, name + '.dmg'), mount = join(root, name);
            execFileSync('hdiutil', ['create', '-quiet', '-size', size, '-fs', 'APFS', '-volname', name, file]);
            const attach = () => { execFileSync('hdiutil', ['attach', '-quiet', '-nobrowse', '-mountpoint', mount, file]); mounts.push(mount); };
            const detach = () => { execFileSync('hdiutil', ['detach', '-quiet', '-force', mount]); mounts.splice(mounts.indexOf(mount), 1); };
            return { mount, attach, detach };
        };
        const files = async mount => (await fs.readdir(mount)).filter(name => name.includes('clip'));
        const full = image('full', '30m'); await fs.mkdir(full.mount); full.attach();
        await assert.rejects(copyForExport(source, join(full.mount, 'clip.mov'), live, none), /ENOSPC/);
        assert.deepEqual(await files(full.mount), [], 'A full disk is left as it was');
        full.detach();
        const lost = image('lost', '120m'); await fs.mkdir(lost.mount); lost.attach();
        let gone = false;
        await assert.rejects(copyForExport(source, join(lost.mount, 'clip.mov'), live, () => { if (!gone) { gone = true; lost.detach(); } }));
        assert.deepEqual(await fs.readdir(lost.mount), [], 'Nothing is written to the folder left behind by the disk');
        lost.attach();
        assert.ok(!(await files(lost.mount)).includes('clip.mov'), 'An interrupted copy never has the real name');
        lost.detach();
        console.log('PASS: exports are copied, checked and replaced whole, and an interrupted copy never takes the real name.');
    } finally {
        for (const mount of [...mounts]) try { execFileSync('hdiutil', ['detach', '-quiet', '-force', mount]); } catch {}
        await fs.rm(root, { recursive: true, force: true });
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
