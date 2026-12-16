#!/usr/bin/env node
// Offline, one-time migration for 0.18: updates an Agent Context export's digest.json to schema version 3
// (identity → brand, project → production) and, when its Transcripts/, Frames/ and Visual/ folders already sit at
// the top of the export folder, points its paths there instead of Context/. Run from the repository after npm ci:
//   node scripts/migrate-brand-production-export.cjs --export <folder> [--apply --backup-parent <folder>]
// Without --apply nothing is written. With --apply, digest.json and every Visual/ file it changes are first copied
// into a new folder under --backup-parent and verified, then replaced through a staged copy and read back.
const fs = require('node:fs');
const { join, resolve } = require('node:path');
const { randomUUID } = require('node:crypto');

const args = process.argv.slice(2);
const option = name => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const folder = option('--export'), apply = args.includes('--apply'), backupParent = option('--backup-parent');
if (!folder || (apply && !backupParent)) { console.error('Usage: --export <folder> [--apply --backup-parent <folder>]'); process.exit(2); }

const realDirectory = path => {
    const info = fs.lstatSync(path);
    if (!info.isDirectory() || info.isSymbolicLink() || fs.realpathSync(path) !== resolve(path)) throw new Error(`Expected a real directory: ${path}`);
    return `${info.dev}:${info.ino}`;
};
const readFile = path => {
    const info = fs.lstatSync(path);
    if (!info.isFile() || info.nlink !== 1) throw new Error(`Not a single regular file: ${path}`);
    return { text: fs.readFileSync(path, 'utf8'), info };
};
// Each key renamed where it stands, so the rest of the object keeps its order.
const rename = (object, names) => object && typeof object === 'object' && !Array.isArray(object) && Object.keys(names).some(key => key in object)
    ? Object.fromEntries(Object.entries(object).flatMap(([key, value]) => key in names ? (names[key] in object ? [] : [[names[key], value]]) : [[key, value]]))
    : object;

(async () => {
    const root = resolve(folder), rootKey = realDirectory(root);
    const { build } = await import('vite');
    const bundle = await build({ configFile: false, logLevel: 'silent', build: { ssr: true, write: false,
        rollupOptions: { input: join(__dirname, '..', 'server', 'agentDigest.ts'), output: { format: 'cjs' } } } });
    const Module = require('node:module');
    const loaded = new Module(__filename, module); loaded.paths = module.paths;
    loaded._compile(bundle.output.find(item => item.type === 'chunk' && item.isEntry).code, __filename);
    const { parseDigest, digestText, digestSchemaVersion } = loaded.exports;

    const flat = ['Transcripts', 'Frames', 'Visual'].every(name => fs.existsSync(join(root, name))) && !fs.existsSync(join(root, 'Context'));
    const digestName = fs.existsSync(join(root, 'digest.json')) ? 'digest.json' : 'Context/digest.json';
    const before = readFile(join(root, digestName));
    const original = JSON.parse(before.text);
    if (original.schemaVersion !== 2 || original.contents !== 'context') throw new Error(`Expected a schema version 2 Agent Context digest, found ${original.schemaVersion} ${original.contents}.`);
    if (flat && digestName !== 'digest.json') throw new Error('The folders are at the top but the digest is in Context/.');

    // parseDigest renames each clip's attributes and each take's production, and moves the version to 3.
    let digest = parseDigest(before.text);
    const strip = path => flat && typeof path === 'string' && path.startsWith('Context/') ? path.slice('Context/'.length) : path;
    for (const clip of Object.values(digest.clips)) for (const key of Object.keys(clip.paths ?? {})) clip.paths[key] = strip(clip.paths[key]);
    digest.scope = rename(digest.scope, { identities: 'brands', projects: 'productions' });
    digest.primary = rename(digest.primary, { identity: 'brand', project: 'production' });
    for (const name of Object.keys(digest.series ?? {})) digest.series[name] = rename(digest.series[name], { identity: 'brand' });
    for (const name of Object.keys(digest.projects ?? {})) digest.projects[name] = rename(digest.projects[name], { identity: 'brand' });
    digest = rename(digest, { identities: 'brands', projects: 'productions' });
    Object.assign(digest, digestText('context', flat ? '' : 'Context/'));
    digest.warnings = (digest.warnings ?? []).map(text => text.replace(/\bIdentities\b/g, 'Brands').replace(/\bIdentity\b/g, 'Brand'));
    const content = JSON.stringify(digest, null, 2) + '\n';
    // Keys only: dialogue and tags may say "project" and stay as they are.
    const leftover = [];
    const walk = (value, path) => {
        if (Array.isArray(value)) value.forEach((item, index) => walk(item, `${path}[${index}]`));
        else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) {
            if (/^(identity|identities|project|projects)$/.test(key)) leftover.push(`${path}.${key}`);
            walk(item, `${path}.${key}`);
        }
    };
    walk(digest, 'digest');
    if (leftover.length) throw new Error(`The migrated digest still has old keys: ${leftover.slice(0, 10).join(', ')}`);
    if (/\bIdentit|\bProjects?\b/.test(JSON.stringify([digest.readingOrder, digest.conventions]))) throw new Error('The conventions still name Identity or Project.');
    if (digest.schemaVersion !== digestSchemaVersion) throw new Error('Unexpected schema version.');

    // Visual files name their frames by path, so they follow the digest.
    const visual = [];
    if (flat) for (const name of fs.readdirSync(join(root, 'Visual')).filter(name => /^[0-9a-f]{64}\.json$/.test(name)).sort()) {
        const file = readFile(join(root, 'Visual', name));
        const text = file.text.replaceAll('"frame": "Context/Frames/', '"frame": "Frames/');
        const parsed = JSON.parse(file.text);
        for (const span of parsed.spans ?? []) span.frame = strip(span.frame);
        if (JSON.stringify(JSON.parse(text)) !== JSON.stringify(parsed)) throw new Error(`Unexpected layout in Visual/${name}`);
        if (text !== file.text) visual.push({ name: `Visual/${name}`, before: file, content: text });
    }

    const paths = Object.values(digest.clips).flatMap(clip => Object.values(clip.paths ?? {}).filter(Boolean));
    const missing = paths.filter(path => !fs.existsSync(join(root, path)));
    const frames = visual.flatMap(file => (JSON.parse(file.content).spans ?? []).map(span => span.frame).filter(Boolean));
    const missingFrames = frames.filter(path => !fs.existsSync(join(root, path)));
    console.log(`${Object.keys(digest.clips).length} clips; layout ${flat ? 'flat' : 'Context/'}; ${paths.length} digest paths, ${missing.length} missing; ` +
        `${visual.length} Visual files to update, ${frames.length} frame paths, ${missingFrames.length} missing.`);
    console.log('primary:', JSON.stringify(digest.primary));
    for (const path of [...missing, ...missingFrames].slice(0, 10)) console.log('  missing:', path);
    if (!apply) return;

    const backupRoot = resolve(backupParent); realDirectory(backupRoot);
    if (backupRoot === root || backupRoot.startsWith(root + '/')) throw new Error('Keep backups outside the export folder.');
    const backup = fs.mkdtempSync(join(backupRoot, 'agent-context-pre-0.18-'));
    const writes = [{ name: digestName, before, content }, ...visual];
    for (const write of writes) {
        const target = join(backup, write.name);
        fs.mkdirSync(join(target, '..'), { recursive: true });
        fs.writeFileSync(target, write.before.text, { flag: 'wx', flush: true });
        if (fs.readFileSync(target, 'utf8') !== write.before.text) throw new Error('Backup verification failed.');
    }
    console.log('Verified backup:', backup);
    for (const write of writes) {
        if (realDirectory(root) !== rootKey) throw new Error('Export folder changed.');
        const target = join(root, write.name), staged = `${target}.${randomUUID()}.partial`;
        try {
            fs.writeFileSync(staged, write.content, { flag: 'wx', mode: write.before.info.mode & 0o777, flush: true });
            const current = readFile(target);
            if (current.text !== write.before.text || current.info.ino !== write.before.info.ino) throw new Error(`Changed before migration: ${write.name}`);
            if (fs.readFileSync(staged, 'utf8') !== write.content) throw new Error('Staged data did not verify.');
            fs.renameSync(staged, target);
            if (fs.readFileSync(target, 'utf8') !== write.content) throw new Error(`Published data did not verify: ${write.name}`);
        } finally { fs.rmSync(staged, { force: true }); }
    }
    console.log(`${writes.length} files migrated and verified.`);
})().catch(error => { console.error(error.message ?? error); process.exit(1); });
