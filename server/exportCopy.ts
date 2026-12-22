import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, rename, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { checkCopy } from './copyCheck';
import { closeReadOnly, closeWritten } from './fileHandles';

const chunkBytes = 8 * 1024 * 1024;
// Some drives keep modified times to the nearest two seconds.
const timeTolerance = 2000;
const abandonedAge = 24 * 60 * 60_000;
// A read from a share that has gone away can hang. Stop waiting for it, so that Cancel and Quit still work.
const stopGraceMs = 1500;
const partialSuffix = /^\.[0-9a-f-]{36}\.partial$/;

async function regularFile(path: string) {
    try {
        const info = await lstat(path);
        if (!info.isFile()) throw new Error(`Export requires a regular file: ${path}`);
        return info;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
}

// Reads the next chunk while the last one is written.
async function copyBytes(input: FileHandle, output: FileHandle, size: number, signal: AbortSignal, progress: (percent: number) => void) {
    const buffers = [Buffer.allocUnsafe(chunkBytes), Buffer.allocUnsafe(chunkBytes)];
    let position = 0, writing: Promise<void> = Promise.resolve();
    try {
        for (let turn = 0; ; turn ^= 1) {
            signal.throwIfAborted();
            const { bytesRead } = await input.read(buffers[turn], 0, chunkBytes, position);
            await writing;
            if (!bytesRead) break;
            const chunk = buffers[turn].subarray(0, bytesRead), start = position;
            position += bytesRead;
            writing = (async () => {
                for (let done = 0; done < chunk.length;) done += (await output.write(chunk, done, chunk.length - done, start + done)).bytesWritten;
            })();
            // The loop awaits this before the next write. Until then a failure must not count as unhandled.
            writing.catch(() => undefined);
            if (size) progress(Math.min(100, position / size * 100));
        }
    } finally { await writing.catch(() => undefined); }
    return position;
}

async function copy(source: string, destination: string, signal: AbortSignal, progress: (percent: number) => void) {
    const folder = dirname(destination), prefix = '.' + basename(destination);
    const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const reviewed = await input.stat();
        if (!reviewed.isFile()) throw new Error(`Export requires a regular file: ${source}`);
        const existing = await regularFile(destination);
        // Exporting again keeps media that is already there, once its contents are checked. A damaged file is replaced.
        if (existing && existing.size === reviewed.size && Math.abs(existing.mtimeMs - reviewed.mtimeMs) <= timeTolerance &&
            !await checkCopy(source, destination, reviewed.size, signal, 'exported copy')) return;
        // A drive that disconnected during a copy can hold what was written until then.
        for (const name of await readdir(folder)) {
            if (!name.startsWith(prefix) || !partialSuffix.test(name.slice(prefix.length))) continue;
            const left = await regularFile(join(folder, name)).catch(() => undefined);
            if (left && Date.now() - left.mtimeMs > abandonedAge) await unlink(join(folder, name)).catch(() => undefined);
        }
        signal.throwIfAborted();
        const partial = join(folder, `${prefix}.${randomUUID()}.partial`);
        const output = await open(partial, 'wx');
        try {
            try {
                const copied = await copyBytes(input, output, reviewed.size, signal, progress);
                const after = await input.stat();
                if (copied !== reviewed.size || after.size !== reviewed.size || after.mtimeMs !== reviewed.mtimeMs) throw new Error('The Library file changed while it was copied. Review Export again.');
                await output.sync();
            } catch (error) { await output.close().catch(() => undefined); throw error; }
            await closeWritten(output, basename(destination));
            const difference = await checkCopy(source, partial, reviewed.size, signal, 'exported copy');
            if (difference) throw new Error(`The exported copy does not match the Library: ${difference}. Export the shot again.`);
            // Set last, because a share can update the time when a written file is closed or read.
            const timed = await open(partial, constants.O_WRONLY | constants.O_NOFOLLOW);
            try { await timed.utimes(reviewed.atime, reviewed.mtime); } finally { await closeWritten(timed, basename(destination)); }
            signal.throwIfAborted();
            const current = await regularFile(destination);
            if (current?.ino !== existing?.ino || current?.size !== existing?.size || current?.mtimeMs !== existing?.mtimeMs)
                throw new Error('Destination files changed. Review Export again to approve replacement.');
            await rename(partial, destination);
        } catch (error) { await unlink(partial).catch(() => undefined); throw error; }
    } finally { await closeReadOnly(input); }
}

// Copies one Library file into an export. The copy is written beside its destination under a hidden name, flushed,
// compared with the Library by size and samples, and only then given its real name, replacing what was there.
export async function copyForExport(source: string, destination: string, signal: AbortSignal, progress: (percent: number) => void) {
    signal.throwIfAborted();
    let timer: ReturnType<typeof setTimeout> | undefined, stop: (() => void) | undefined;
    const stopped = new Promise<never>((_, reject) => {
        stop = () => { timer = setTimeout(() => reject(new Error('Export stopped.')), stopGraceMs); };
        signal.addEventListener('abort', stop, { once: true });
    });
    try {
        await Promise.race([copy(source, destination, signal, percent => { if (!signal.aborted) progress(percent); }), stopped]);
        progress(100);
    } finally { clearTimeout(timer); signal.removeEventListener('abort', stop!); }
}
