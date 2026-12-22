import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { constants } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { within } from './library';
import type { LibraryLocation } from './library';
import { VIDEO_SAMPLE_BYTES, VIDEO_SAMPLE_SCHEME, videoSampleRanges } from './fingerprints';
import { closeReadOnly, closeWritten } from './fileHandles';

// Where agent files go in an export folder. An Export with media puts them in Context/, beside Media/.
// An Agent Context export puts them at the top of the chosen folder, except in a folder that 0.17 or
// earlier exported into, which keeps its Context/ folder so it can be updated in place.
export type ContextRoot = '' | 'Context/';
export const contextFiles = (root: ContextRoot) => ({
    digest: `${root}digest.json`,
    takes: `${root}Takes`,
    transcripts: `${root}Transcripts`,
    frames: (id: string) => `${root}Frames/${id}`,
    visual: (id: string) => `${root}Visual/${id}.json`,
});
// Context/ is for agents. Media/ holds the usable files, with editor-specific data about them in Media/Metadata/.
// Parents come first: each directory is created without recursion, after its parent's identity is checked.
const exportDirectories = (root: ContextRoot) =>
    [...(root ? ['Context'] : []), `${root}Takes`, `${root}Transcripts`, `${root}Frames`, `${root}Visual`, 'Media', 'Media/Proxy', 'Media/Subtitles', 'Media/Metadata'];
export const exportMetadataFilename = 'Media/Metadata/resolve-import.csv';
export type ExportDirectories = Record<string, string | null>;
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
export async function inspectExportDirectories(root: string, context: ContextRoot): Promise<ExportDirectories> {
    return Object.fromEntries(await Promise.all(exportDirectories(context).map(async name => [name, await directoryIdentity(join(root, name))])));
}
// A Context export creates only its agent folders. Media/ must stay absent there.
export async function checkExportDirectories(root: string, context: ContextRoot, expected: ExportDirectories, create = false, beforeCreate?: () => Promise<void>, subtitles = false, media = true) {
    for (const name of exportDirectories(context)) {
        const path = join(root, name);
        let identity = await directoryIdentity(path);
        if (expected[name] && identity !== expected[name]) throw new Error('Export folder changed. Review Export again.');
        if (!media && name.startsWith('Media') && identity) throw new Error('A Context export folder must not contain Media/. Choose another destination.');
        const createDirectory = create && (name !== 'Media/Subtitles' || subtitles) && (media || !name.startsWith('Media'));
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
    } finally { await closeReadOnly(handle); }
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

// Frames/<id>/, under the context root, holds the clip's thumbnail and one image per visual description, named by
// zero-padded milliseconds. Only these names are managed; other files there are left alone.
const frameImage = /^(?:thumb|\d{9})\.jpg$/;
export const frameImageName = (context: ContextRoot, id: string, timeMs: number | 'thumb') => `${contextFiles(context).frames(id)}/${timeMs === 'thumb' ? 'thumb' : String(timeMs).padStart(9, '0')}.jpg`;
export interface ExportFrames { directory: string | null; files: Record<string, string> }
export async function inspectExportFrames(root: string, context: ContextRoot, id: string, location?: LibraryLocation): Promise<ExportFrames> {
    const folder = contextFiles(context).frames(id), path = exportPath(root, folder), directory = await directoryIdentity(path);
    const files: Record<string, string> = {};
    if (!directory) return { directory, files };
    for (const name of (await readdir(path)).filter(name => frameImage.test(name)).sort()) {
        const identity = await exportFileIdentity(join(path, name), undefined, location);
        if (identity) files[`${folder}/${name}`] = identity;
    }
    if (await directoryIdentity(path) !== directory) throw new Error('Export folder changed. Review Export again.');
    return { directory, files };
}
// The first bytes of a reviewed export file, read only if it is still the file that was reviewed.
export async function readExportFileHead(root: string, name: string, expected: string, bytes: number, location?: LibraryLocation) {
    const path = exportPath(root, name);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
        const head = Buffer.alloc(bytes);
        const { bytesRead } = await file.read(head, 0, bytes, 0);
        if (await exportFileIdentity(path, undefined, location) !== expected) throw new Error('Export file changed after review. Review Export again.');
        return head.subarray(0, bytesRead);
    } finally { await closeReadOnly(file); }
}
// The digest only needs to know which frame images are still present.
export async function exportFrameNames(root: string, context: ContextRoot, id: string) {
    const folder = contextFiles(context).frames(id), path = exportPath(root, folder);
    if (!await directoryIdentity(path)) return null;
    return new Set((await readdir(path)).filter(name => frameImage.test(name)).map(name => `${folder}/${name}`));
}
// Take files are written before the digest that lists them. An export stopped in between leaves files that no digest
// lists. They are removed once they are a day old, by when no export that is still running can be about to list them.
const takeFileName = /^[a-z0-9-]*[a-f0-9]{16}\.json$/, unlistedTakeAge = 24 * 60 * 60_000;
export async function unlistedTakeFiles(root: string, context: ContextRoot, listed: Set<string>) {
    const folder = contextFiles(context).takes, path = exportPath(root, folder), names: string[] = [];
    if (!await directoryIdentity(path)) return names;
    for (const name of await readdir(path)) {
        if (!takeFileName.test(name) || listed.has(`${folder}/${name}`)) continue;
        const info = await lstat(join(path, name));
        if (info.isFile() && Date.now() - info.mtimeMs > unlistedTakeAge) names.push(`${folder}/${name}`);
    }
    return names;
}
// Confirm the clip's frames are as reviewed, creating the folder after its parent was checked.
export async function checkExportFrames(root: string, context: ContextRoot, id: string, expected: ExportFrames, location?: LibraryLocation, beforeCreate?: () => Promise<void>) {
    const current = await inspectExportFrames(root, context, id, location);
    // Images are extracted a few at a time, so the expected files can be listed in any order.
    if (current.directory !== expected.directory || !isDeepStrictEqual(current.files, expected.files))
        throw new Error('Exported frames changed after review. Review Export again.');
    if (!beforeCreate || current.directory) return;
    await beforeCreate();
    try { await mkdir(exportPath(root, contextFiles(context).frames(id))); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    expected.directory = await directoryIdentity(exportPath(root, contextFiles(context).frames(id)));
    if (!expected.directory) throw new Error('Export folder is unavailable.');
}
// Remove one managed export file only if it is still the file that was reviewed or written.
export async function removeExportFile(root: string, name: string, expected: string, guard: () => Promise<void>, location?: LibraryLocation) {
    await guard();
    const path = exportPath(root, name);
    if (await exportFileIdentity(path, undefined, location) !== expected) throw new Error('Export file changed after review. Review Export again.');
    await unlink(path);
}
// Remove a managed export file at its exact path, if it is still there.
export async function removeExportFileIfPresent(root: string, name: string, guard: () => Promise<void>, location?: LibraryLocation) {
    const identity = await exportFileIdentity(exportPath(root, name), undefined, location);
    if (identity) await removeExportFile(root, name, identity, guard, location);
}
// A clip dropped from the digest loses its frames. The folder is removed only once empty.
export async function removeExportFrames(root: string, context: ContextRoot, id: string, guard: () => Promise<void>, location?: LibraryLocation) {
    const frames = await inspectExportFrames(root, context, id, location);
    if (!frames.directory) return;
    for (const [name, identity] of Object.entries(frames.files)) await removeExportFile(root, name, identity, guard, location);
    await guard();
    if (await directoryIdentity(exportPath(root, contextFiles(context).frames(id))) !== frames.directory) throw new Error('Export folder changed.');
    try { await rmdir(exportPath(root, contextFiles(context).frames(id))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY' && (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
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
    finally { await closeReadOnly(file); }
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
    finally { await closeReadOnly(file); }
}
export async function publishExportFile(root: string, name: string, content: string | Uint8Array, expected: string | null, signal: AbortSignal,
    guard: () => Promise<void>, location?: LibraryLocation) {
    const path = exportPath(root, name), staging = join(dirname(path), `.${randomUUID()}.partial`);
    let created = false;
    try {
        signal.throwIfAborted(); await guard();
        const file = await open(staging, 'wx', 0o600); created = true;
        // A failed write is the error to report, not a close that follows it.
        try { await file.writeFile(content); } catch (error) { await file.close().catch(() => undefined); throw error; }
        await closeWritten(file, name);
        await guard(); signal.throwIfAborted();
        if (await exportFileIdentity(path, undefined, location) !== expected) throw new Error('Export file changed after review. Review Export again.');
        await rename(staging, path); created = false;
        return await exportFileIdentity(path, undefined, location);
    } finally {
        // Never follow a replaced parent when cleaning up a staging file.
        if (created) { try { await guard(); await unlink(staging); } catch { /* Ignore safely orphaned partials. */ } }
    }
}
