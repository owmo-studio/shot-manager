// Large immutable source declarations stay out of the catalogue and its frequently edited shot records.
import { randomUUID } from 'node:crypto';
import { lstat, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { libraryAssetName, libraryFileIdentity, readLibraryAsset, type LibraryLocation } from './library';
import type { EmbeddedMetadata } from '../shared/shots';

const snapshotLimit = 64 * 1024 * 1024;

export async function readEmbeddedSnapshot(location: LibraryLocation, id: string) {
    const asset = await readLibraryAsset(location, id, 'embedded', 'json', snapshotLimit);
    const record = JSON.parse(asset.bytes.toString('utf8'));
    if (record.version !== 1 || record.fingerprint !== id || !Array.isArray(record.sections) ||
        !record.sections.every((section: EmbeddedMetadata) => section && typeof section.label === 'string' &&
            ['json','xml','text'].includes(section.format) && typeof section.text === 'string'))
        throw new Error('Invalid embedded metadata snapshot.');
    return record.sections as EmbeddedMetadata[];
}

// Write the snapshot before taking the shot's metadata-publication lock, which Analysis also needs.
// The caller validates the Library first, then calls publish() while holding the lock and discard() afterwards.
export async function stageEmbeddedSnapshot(location: LibraryLocation, id: string, sections: EmbeddedMetadata[]) {
    const path = join(location.path, libraryAssetName(id, 'embedded', 'json'));
    const temporary = join(location.path, id + '.embedded.' + randomUUID() + '.partial');
    const json = JSON.stringify({version: 1, fingerprint: id, sections}) + '\n';
    if (Buffer.byteLength(json) > snapshotLimit) throw new Error('Embedded metadata snapshot exceeds the size limit.');
    const file = await open(temporary, 'wx', 0o600);
    const owned = await file.stat({bigint: true});
    async function isOwned() {
        const info = await lstat(temporary, {bigint: true});
        return info.isFile() && info.dev === owned.dev && info.ino === owned.ino && info.nlink === 1n;
    }
    let published = false;
    const discard = async () => {
        if (!published && await isOwned().catch(() => false)) await unlink(temporary).catch(() => undefined);
    };
    try {
        try { await file.writeFile(json); await file.sync(); }
        finally { await file.close(); }
    } catch (error) {
        await discard();
        throw error;
    }
    return {
        // Caller holds the lock. Publish only a missing snapshot.
        async publish() {
            if (!await isOwned() || await libraryFileIdentity(path) !== null) throw new Error('Embedded metadata changed after review.');
            await rename(temporary, path);
            published = true;
        },
        discard,
    };
}

// Caller holds the shot's metadata-publication lock. Publish only a missing snapshot.
export async function publishEmbeddedSnapshot(location: LibraryLocation, id: string, sections: EmbeddedMetadata[],
    validate: () => Promise<void>) {
    await validate();
    const snapshot = await stageEmbeddedSnapshot(location, id, sections);
    try {
        await validate();
        await snapshot.publish();
    } finally { await snapshot.discard(); }
}
