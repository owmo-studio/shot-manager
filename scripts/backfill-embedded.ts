// Run from the built checkout. No Library is selected implicitly.
import { join } from 'node:path';
import { inspectLibrary, libraryAssetName, libraryFileIdentity, listLibrary, readLibraryMetadata } from '../server/library';
import { parseLibraryAssetName } from '../shared/library';
import { readEmbeddedContainer } from '../server/embedded';
import { metadataSections, probeContainer } from '../server/discovery';
import { publishEmbeddedSnapshot, readEmbeddedSnapshot } from '../server/embeddedSnapshot';
import { VideoFingerprintStore } from '../server/fingerprints';
import { withMetadataPublication } from '../server/libraryProcessing';

async function main(args: string[]) {
    const apply = args[0] === '--apply';
    const paths = apply ? args.slice(1) : args;
    if (paths.length !== 1 || !paths[0].startsWith('/'))
        throw new Error('Usage: backfill-embedded [--apply] /absolute/path/to/library');
    const location = await inspectLibrary(paths[0]);
    const listing = await listLibrary(location);
    const fingerprints = new VideoFingerprintStore();
    const signal = new AbortController().signal;
    let skipped = 0, missing = 0, written = 0, failed = 0;
    for (const [id, names] of listing.assets) {
        if (!names.includes(libraryAssetName(id, 'metadata', 'json'))) continue;
        try {
            const snapshot = libraryAssetName(id, 'embedded', 'json');
            if (names.includes(snapshot)) {
                await readEmbeddedSnapshot(location, id);
                skipped++;
                continue;
            }
            missing++;
            const sources = names.filter(name => parseLibraryAssetName(name)?.role === 'source');
            if (sources.length !== 1 || !listing.regularAssets.has(sources[0])) throw new Error('Expected one regular Library original.');
            const {metadata, identity} = await readLibraryMetadata(location, id);
            if (!apply) { console.log('Missing:', metadata.originalFilename); continue; }
            const source = join(location.path, sources[0]);
            const before = await libraryFileIdentity(source);
            if (!before || (await fingerprints.identify(source, signal)).value !== id) throw new Error('Original does not match the published fingerprint.');
            const embedded = await readEmbeddedContainer(source, signal);
            const sections = metadataSections(embedded, await probeContainer(source, signal));
            for (const warning of embedded.warnings) console.warn(metadata.originalFilename + ': ' + warning);
            await withMetadataPublication(location, id, signal, async active => {
                const validate = async () => {
                    active.throwIfAborted();
                    const current = await inspectLibrary(location.path);
                    if (current.identity !== location.identity || current.mount !== location.mount ||
                        await libraryFileIdentity(source) !== before ||
                        await libraryFileIdentity(join(location.path, libraryAssetName(id,'metadata','json'))) !== identity)
                        throw new Error('Library, original or shot record changed. No replacement authorized.');
                };
                await validate();
                await publishEmbeddedSnapshot(location, id, sections, validate);
            });
            written++;
            console.log('Saved:', metadata.originalFilename);
        } catch (error) {
            failed++;
            console.error(id + ':', error instanceof Error ? error.message : error);
        }
    }
    console.log(`Existing: ${skipped}; missing: ${missing}; saved: ${written}; errors: ${failed}.`);
    if (failed) process.exitCode = 1;
}

main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
