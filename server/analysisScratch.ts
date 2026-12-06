import { lstat, mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function scratchRoot() {
    const root = join(await realpath(tmpdir()), 'shot-manager-analysis-' + process.getuid!());
    await mkdir(root, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    const info = await lstat(root);
    if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o077)) throw new Error('Unsafe analysis scratch folder.');
    return root;
}
export async function createAnalysisScratch() {
    return mkdtemp(join(await scratchRoot(), process.pid + '-'));
}
export async function clearAnalysisScratch(directory: string) {
    const root = await scratchRoot();
    if (!directory.startsWith(root + '/') || !/^\d+-[a-zA-Z0-9]{6}$/.test(directory.slice(root.length + 1)) ||
        await realpath(directory) !== directory || (await lstat(directory)).uid !== process.getuid!())
        throw new Error('Analysis scratch directory changed.');
    await rm(directory, { recursive: true });
}
export async function reclaimAnalysisScratch() {
    const root = await scratchRoot();
    for (const entry of await readdir(root, { withFileTypes: true })) {
        const match = /^(\d+)-[a-zA-Z0-9]{6}$/.exec(entry.name);
        if (!entry.isDirectory() || !match) continue;
        try { process.kill(Number(match[1]), 0); } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') await clearAnalysisScratch(join(root, entry.name));
        }
    }
}
