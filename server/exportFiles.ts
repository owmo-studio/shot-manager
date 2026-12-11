import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { constants } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { within } from './library';
import type { LibraryLocation } from './library';
import { VIDEO_SAMPLE_BYTES, VIDEO_SAMPLE_SCHEME, videoSampleRanges } from './fingerprints';

// Parents come first: each directory is created without recursion, after its parent's identity is checked.
const exportDirectories = ['Context', 'Transcripts', 'Media', 'Media/Proxy', 'Media/Subtitles'] as const;
export const exportMetadataFilename = 'Context/resolve-import.csv';
export const exportDigestFilename = 'Context/digest.json';
export type ExportDirectories = Record<typeof exportDirectories[number], string | null>;
export function exportPath(root: string, name: string) {
    if (name.includes('\0') || isAbsolute(name) || name.split(/[\\/]/).some(part => !part || part === '.' || part === '..') || !within(root, resolve(root, name))) throw new Error('Invalid export filename.');
    return join(root, name);
}
async function directoryIdentity(path: string) {
    try {
        const info = await lstat(path, { bigint: true });
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Export folders must be real directories, without symlinks.');
        return `${info.dev}:${info.ino}`;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
export async function inspectExportDirectories(root: string): Promise<ExportDirectories> {
    return Object.fromEntries(await Promise.all(exportDirectories.map(async name => [name, await directoryIdentity(join(root, name))]))) as ExportDirectories;
}
export async function checkExportDirectories(root: string, expected: ExportDirectories, create = false, beforeCreate?: () => Promise<void>, subtitles = false) {
    for (const name of exportDirectories) {
        const path = join(root, name);
        let identity = await directoryIdentity(path);
        if (expected[name] && identity !== expected[name]) throw new Error('Export folder changed. Review Export again.');
        const createDirectory = create && (name !== 'Media/Subtitles' || subtitles);
        if (!identity && createDirectory) {
            await beforeCreate?.();
            try { await mkdir(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
            identity = await directoryIdentity(path);
        }
        if (createDirectory && !identity) throw new Error('Export folder is unavailable.');
        if (identity) expected[name] = identity;
    }
}
function fileIdentity(info: BigIntStats, smbMedia = false) {
    const fields = [info.dev, info.ino, info.size, info.mtimeNs];
    // SMB can change its reported creation/status times on a read-only open.
    if (!smbMedia) fields.push(info.birthtimeNs, info.ctimeNs);
    return fields.join(':');
}
export async function exportFileIdentity(path: string, sourceLibrary?: LibraryLocation, destination?: LibraryLocation) {
    const smbMedia = (sourceLibrary ?? destination)?.mount.endsWith(':smbfs') ?? false;
    let handle;
    try {
        // A proxy is published by rename. For SMB inputs, review and recheck
        // the object opened at that name instead of cached directory attributes.
        if (smbMedia) handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const info = handle ? await handle.stat({ bigint: true }) : await lstat(path, { bigint: true });
        if (!info.isFile()) throw new Error(`Export requires a regular file: ${path}`);
        if (!sourceLibrary && info.nlink !== 1n) throw new Error('Destination is a linked file. Choose another destination.');
        return fileIdentity(info, smbMedia);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
    } finally { await handle?.close(); }
}

export function checkReviewedMedia(path: string, expected: string, actual: string | null) {
    if (expected === actual) return;
    const role = path.endsWith('.proxy.mov') ? 'proxy' : 'original';
    if (!actual) throw new Error(`The reviewed Library ${role} is no longer present. Review Export again.`);
    const previous = expected.split(':');
    const current = actual.split(':');
    const fields = ['volume', 'file ID', 'size', 'modification time', 'creation time', 'status change time'];
    const changed = fields.flatMap((field, index) => {
        if (previous[index] === current[index]) return [];
        if (index < 3) return [field];
        const difference = BigInt(current[index]) - BigInt(previous[index]);
        return [`${field} shifted by ${difference} ns`];
    });
    throw new Error(`The reviewed Library ${role} changed (${changed.join(', ')}). Review Export again.`);
}

export async function readExportDocument(root: string, name: string, location?: LibraryLocation, sizeLimit = 16 * 1024 * 1024) {
    const path = exportPath(root, name), identity = await exportFileIdentity(path, undefined, location);
    if (!identity) return { identity, content: undefined };
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
        const info = await file.stat({ bigint: true });
        if (!info.isFile() || info.nlink !== 1n || info.size > BigInt(sizeLimit) ||
            fileIdentity(info, location?.mount.endsWith(':smbfs')) !== identity) throw new Error('Invalid export metadata file.');
        const content = new TextDecoder('utf-8', { fatal: true }).decode(await file.readFile());
        if (await exportFileIdentity(path, undefined, location) !== identity) throw new Error('Export metadata changed while reading.');
        return { identity, content };
    } catch (cause) { throw new Error('Existing export metadata could not be read. The file has been preserved.', { cause }); }
    finally { await file.close(); }
}
// Digest validation only asks whether a referenced export file is still present.
// A path outside the export folder never counts as present.
export async function exportFilePresent(root: string, name: string) {
    let path;
    try { path = exportPath(root, name); } catch { return false; }
    try { return (await lstat(path)).isFile(); }
    catch (error) { if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false; throw error; }
}
export async function readExportOwner(path: string, location?: LibraryLocation) {
    // Match the app's sampled clip ID; this is filename ownership, not transfer verification.
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
        const info = await file.stat({ bigint: true });
        if (!info.isFile() || info.nlink !== 1n) throw new Error('Invalid exported source.');
        const identity = fileIdentity(info, location?.mount.endsWith(':smbfs'));
        const fileSize = Number(info.size);
        const ranges = videoSampleRanges(fileSize);
        const hash = createHash('sha256').update(JSON.stringify({ scheme: VIDEO_SAMPLE_SCHEME, fileSize, ranges }));
        const bytes = Buffer.alloc(VIDEO_SAMPLE_BYTES);
        for (const range of ranges) {
            let consumed = 0;
            while (consumed < range.length) {
                const next = await file.read(bytes, 0, Math.min(bytes.length, range.length - consumed), range.offset + consumed);
                if (!next.bytesRead) throw new Error('Exported source was truncated.');
                hash.update(bytes.subarray(0, next.bytesRead));
                consumed += next.bytesRead;
            }
        }
        if (identity !== await exportFileIdentity(path, undefined, location)) throw new Error('Exported source changed while reading.');
        return hash.digest('hex');
    } catch (cause) { throw new Error('Existing exported source is unreadable. It has been preserved.', { cause }); }
    finally { await file.close(); }
}
export async function publishExportFile(root: string, name: string, content: string | Uint8Array, expected: string | null, signal: AbortSignal,
    guard: () => Promise<void>, location?: LibraryLocation) {
    const path = exportPath(root, name), staging = join(dirname(path), `.${randomUUID()}.partial`);
    let created = false;
    try {
        signal.throwIfAborted(); await guard();
        const file = await open(staging, 'wx', 0o600); created = true;
        try { await file.writeFile(content); } finally { await file.close(); }
        await guard(); signal.throwIfAborted();
        if (await exportFileIdentity(path, undefined, location) !== expected) throw new Error('Export file changed after review. Review Export again.');
        await rename(staging, path); created = false;
        return await exportFileIdentity(path, undefined, location);
    } finally {
        // Never follow a replaced parent when cleaning up a staging file.
        if (created) { try { await guard(); await unlink(staging); } catch { /* Ignore safely orphaned partials. */ } }
    }
}
