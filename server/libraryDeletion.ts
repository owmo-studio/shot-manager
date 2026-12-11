import { constants } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { libraryAssetName } from '../shared/library';
import { libraryFileIdentity } from './library';
import type { LibraryLocation } from './library';
import { leaseMs, readProcessing } from './libraryProcessing';

export interface DeleteAsset { name: string; identity: string }
// A staging file was reviewed beside a published clip rather than as part of an unpublished one.
export interface OrphanAsset extends DeleteAsset { fingerprint: string; staging?: boolean }

const fingerprintedName = /^([a-f0-9]{64})\.(.+)$/;
// rsync stages transfers under the destination name with a leading dot and a random suffix.
const rsyncTemporaryName = /^\.([a-f0-9]{64})\.(?:source\.[a-z0-9]+|thumb\.jpg|proxy\.mov)\.(?:[a-zA-Z0-9]{6}|[a-zA-Z0-9]{10})$/;
// Unfinished writes under a writer's random token: Worker proxy copies, analysis checkpoints and tag
// merges, proxy replacements and their rsync temporaries, metadata and embedded snapshot publication,
// and processing record staging.
const token = '[a-f0-9-]{36}';
const stagingSuffix = new RegExp(`^(?:(?:processing|transcribing|analyzing|proxy|metadata|embedded)\\.${token}\\.partial|` +
    `analyzing\\.${token}\\.(?:insights|transcript)\\.partial|(?:processing|transcribing|analyzing)\\.${token}\\.\\d+\\.tmp)$`);
const rsyncPartialName = new RegExp(`^\\.([a-f0-9]{64})\\.proxy\\.${token}\\.partial\\.(?:[a-zA-Z0-9]{6}|[a-zA-Z0-9]{10})$`);

// Over SMB each check waits on a round trip, so run a few at a time instead of one by one.
const checkLimit = 8;
export async function forEachLimited<T>(items: Iterable<T>, run: (item: T) => Promise<void>, limit = checkLimit) {
    const pending = [...items];
    let failure: { error: unknown } | undefined;
    const worker = async () => {
        while (pending.length && !failure) {
            try { await run(pending.shift()!); }
            catch (error) { failure ??= { error }; }
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, pending.length) }, worker));
    if (failure) throw failure.error;
}

// One pass over the flat folder, collecting names only. Never descend into folders (including NAS
// recycle folders).
export async function listClipNames(location: LibraryLocation, ids: string[]) {
    const names = new Map(ids.map(id => [id, [] as string[]]));
    for await (const entry of await opendir(location.path)) {
        const match = fingerprintedName.exec(entry.name);
        if (match) names.get(match[1])?.push(entry.name);
    }
    for (const list of names.values()) list.sort((a, b) => a.localeCompare(b));
    return names;
}

// Include other tools' derived assets and partials, but never follow an asset symlink.
export async function listDeleteAssets(location: LibraryLocation, ids: string[]) {
    const names = await listClipNames(location, ids);
    const identities = new Map<string, string>();
    await forEachLimited([...names.values()].flat(), async name => {
        const identity = await libraryFileIdentity(join(location.path, name));
        if (!identity) throw new Error('Library files changed. Review Delete again.');
        identities.set(name, identity);
    });
    return new Map([...names].map(([id, list]) => [id, list.map(name => ({ name, identity: identities.get(name)! }))]));
}

// A corrupt or non-regular publication marker still protects the clip's files.
export async function hasLibraryMetadata(location: LibraryLocation, fingerprint: string) {
    try {
        await lstat(join(location.path, libraryAssetName(fingerprint, 'metadata', 'json')));
        return true;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
    }
}

// Use the opened file's times, as SMB directory attributes can lag. A rename into place changes ctime.
async function changedWithin(path: string, period: number) {
    let handle;
    try { handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
    }
    try {
        const info = await handle.stat();
        return Date.now() - Math.max(info.mtimeMs, info.ctimeMs, info.birthtimeMs) < period;
    } finally { await handle.close(); }
}

// Another Mac reaches the Library only through a network volume. On a local Library, every Commit is
// this Mac's own and holds the lock that orphan cleanup checks.
const networkVolume = (location: LibraryLocation) => !/:(?:apfs|hfs)$/.test(location.mount);

// Rebuild Shot Outputs waits for the same claims and requests. An unreadable record keeps the files.
async function processingIdle(location: LibraryLocation, fingerprint: string) {
    try {
        const now = Date.now();
        for (const kind of ['proxy', 'analysis'] as const) {
            const record = await readProcessing(location, fingerprint, kind);
            if (record && ((record.claim?.until ?? 0) > now || Object.values(record.requests).some(until => until > now))) return false;
        }
        return true;
    } catch { return false; }
}

export async function listOrphanAssets(location: LibraryLocation, unlocked: (id: string) => boolean, signal: AbortSignal) {
    const names = new Map<string, string[]>();
    const staging = new Map<string, string[]>();
    const published = new Set<string>();
    const add = (files: Map<string, string[]>, fingerprint: string, name: string) => {
        const list = files.get(fingerprint) ?? [];
        list.push(name);
        files.set(fingerprint, list);
    };
    for await (const entry of await opendir(location.path)) {
        signal.throwIfAborted();
        const partial = rsyncPartialName.exec(entry.name);
        if (partial && entry.isFile()) add(staging, partial[1], entry.name);
        const match = fingerprintedName.exec(entry.name) ?? rsyncTemporaryName.exec(entry.name);
        if (!match) continue;
        const [, fingerprint, suffix] = match;
        if (suffix === 'metadata.json') published.add(fingerprint);
        else if (entry.isFile()) {
            add(names, fingerprint, entry.name);
            if (suffix === undefined || stagingSuffix.test(suffix)) add(staging, fingerprint, entry.name);
        }
    }
    const assets: OrphanAsset[] = [];
    // A write within the processing lease could be another Mac's Commit or staging write in progress.
    const changedRecently = async (files: string[]) => {
        for (const name of files) if (await changedWithin(join(location.path, name), leaseMs)) return true;
        return false;
    };
    const list = async (fingerprint: string, name: string, staged = false) => {
        signal.throwIfAborted();
        const identity = await libraryFileIdentity(join(location.path, name));
        if (identity) assets.push({ fingerprint, name, identity, ...(staged ? { staging: true } : {}) });
    };
    // Each shot's checks stay in order. Several shots are checked at a time.
    await forEachLimited(names, async ([fingerprint, files]) => {
        signal.throwIfAborted();
        if (published.has(fingerprint) || !unlocked(fingerprint) || await hasLibraryMetadata(location, fingerprint)) return;
        staging.delete(fingerprint);
        // A Commit publishes metadata last, so a clip without it can be mid-Commit on another Mac.
        if (networkVolume(location) && await changedRecently(files)) return;
        for (const name of files) await list(fingerprint, name);
    });
    // A published clip keeps its finished files and records. Its staging files are unfinished by definition.
    // List them once the clip has no local work or processing lease and none of them changed recently.
    await forEachLimited(staging, async ([fingerprint, files]) => {
        signal.throwIfAborted();
        if (!unlocked(fingerprint) || !(published.has(fingerprint) || await hasLibraryMetadata(location, fingerprint)) ||
            !await processingIdle(location, fingerprint) || await changedRecently(files)) return;
        for (const name of files) await list(fingerprint, name, true);
    });
    return assets.sort((a, b) => a.name.localeCompare(b.name));
}
