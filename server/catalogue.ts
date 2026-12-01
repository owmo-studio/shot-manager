import { constants } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { LibraryCollection, LibraryMetadata, LibraryDeleteReview, LibraryDeleteResult, OrphanDataReview, OrphanDataResult } from '../shared/library';
import { libraryAssetName, parseLibraryAssetName, validateLibraryMetadata } from '../shared/library';
import type { IngestReview } from '../shared/ingestion';
import { ingestAttributes } from '../shared/ingestion';
import { organizationKey } from '../shared/organization';
import type { OrganizationAction } from '../shared/organization';
import type { ShotDetails, VideoShot } from '../shared/shots';
import { libraryFileIdentity, listLibrary, readLibraryAsset, readLibraryMetadata } from './library';
import type { LibraryLocation } from './library';
import type { ShotScanner } from './scanner';
import { ingestionSignature } from './scanner';
import type { IngestQueue } from './ingestion';
import { isJpeg } from './thumbnails';
import { rsyncFile } from './rsync';
import type { MediaReadiness } from '../shared/mediaReadiness';
import { ProcessingStore, readProcessing, type ProcessingRecord } from './libraryProcessing';
import { attributesChanged, receiptMatchesLibrary, thumbnailDraftChanged } from '../shared/clipState';
import { hasLibraryMetadata, listDeleteAssets, listOrphanAssets } from './libraryDeletion';
import type { DeleteAsset, OrphanAsset } from './libraryDeletion';
import { DEFAULT_STORAGE_WAIT_SECONDS, withStorageRecovery } from './storageRecovery';
import type { StorageRetryInfo } from './storageRecovery';

import type { ProxyQueue, Scratch } from './proxies';
import { checkReplacement, renamedFileKey, regularIdentity, replacementName, verifyPublishedProxy } from './proxyReplacements';
import type { StagedReplacement } from './proxyReplacements';
import { readExportOwner } from './exportFiles';
import { AppError } from '../shared/errors';

interface ReplacementCapture {
    name: string; source: string; sourceIdentity: string; targetIdentity: string | null;
    scratch: Scratch; path: string; identity: string; bytes: number;
}
interface CatalogueEntry { thumbnailIdentity?: string; metadata: LibraryMetadata; source: string | null; thumbnail: boolean; proxy: boolean; thumbnailRevision?: number; thumbnailDigest?: string }
interface CatalogueState { path: string | null; refreshedAt?: string; entries: CatalogueEntry[] }
interface CommitAttempt { publishedProxy?: string; metadataIdentity?: string; thumbnail?: { identity: string | null; transferred: boolean } }

export class LibraryCatalogue {
    private state: CatalogueState = { path: null, entries: [] };
    private loaded?: Promise<void>;
    private pending: Promise<unknown> = Promise.resolve();
    private refreshRun?: Promise<LibraryCollection>;
    private readonly scanShutdown = new AbortController();
    private refreshing = false;
    private revision = 0;
    private commitRevisions = new Map<string, number>();
    private error?: string;
    private warnings: string[] = [];
    private verified = new Map<string, { path: string; error?: string }>();
    private review?: { token: string; location: LibraryLocation; generation: number; created: number; entries: { id: string; attributes: ReturnType<typeof ingestAttributes>; thumbnailDigest?: string; proxy?: ReplacementCapture }[] };
    private pulledIdentities = new Map<string, string>();
    private metadataIdentities = new Map<string, string>();
    private records = new Map<string, ProcessingRecord>();
    readonly processing: ProcessingStore;
    private staged = new Map<string, StagedReplacement>();
    private stagedLibrary?: LibraryLocation;
    private reencodeReview?: { token: string; location: LibraryLocation; generation: number; created: number; entries: { shot: VideoShot; sourceIdentity: string }[] };
    private transfer = rsyncFile;
    private removeAsset = unlink;
    private deleteReview?: { token: string; location: LibraryLocation; generation: number; created: number;
        entries: { metadata: LibraryMetadata; assets: DeleteAsset[] }[] };
    private orphanReview?: { token: string; location: LibraryLocation; created: number; assets: OrphanAsset[] };
    onDiagnostic?: (operation: string, message: string, shot?: string) => void;
    onChange?: () => void;
    constructor(private scanner: ShotScanner, private configured: () => Promise<string | null>,
        private inspect: () => Promise<LibraryLocation>, private queue: IngestQueue, private file?: string,
        private thumbnails?: string, private assertWritable?: () => Promise<void>,
        private configuredStorageWait: () => Promise<number> = async () => DEFAULT_STORAGE_WAIT_SECONDS,
        private onStorageRetry: (info: StorageRetryInfo) => void = () => undefined, private proxies?: ProxyQueue, private workerEnabled = async () => false) {
        this.processing = new ProcessingStore(inspect);
        if (proxies) {
            proxies.onReplacementChanged = () => this.changed();
            proxies.onProcessed = (location, id, published) => this.serialize(async () => {
                if (this.state.path !== location.path) return;
                await this.processing.validate(location);
                const record = await readProcessing(location, id);
                if (record?.error) this.onDiagnostic?.('Processing', record.error, this.state.entries.find(entry => entry.metadata.id === id)?.metadata.originalFilename);
                if (record) this.records.set(id, record);
                if (published) {
                    const entry = this.state.entries.find(item => item.metadata.id === id);
                    if (entry) entry.proxy = true;
                }
                this.changed();
            });
        }
    }

    changed() { this.revision++; this.onChange?.(); }
    private serialize<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.pending.then(operation); this.pending = result.catch(() => undefined); return result;
    }
    private load() {
        if (!this.loaded) this.loaded = (async () => {
            if (!this.file) return;
            try {
                const handle = await open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW);
                let data: CatalogueState;
                try {
                    const info = await handle.stat();
                    if (!info.isFile() || info.size > 64 * 1024 * 1024) throw new Error('Invalid catalogue size.');
                    data = JSON.parse(await handle.readFile('utf8')) as CatalogueState;
                } finally { await handle.close(); }
                if (!data || !(data.path === null || typeof data.path === 'string' && data.path.startsWith('/')) || !Array.isArray(data.entries) ||
                    data.refreshedAt !== undefined && !Number.isFinite(Date.parse(data.refreshedAt))) throw new Error('Invalid catalogue.');
                const ids = new Set<string>();
                for (const entry of data.entries) {
                    const id = entry.metadata?.id;
                    entry.metadata = validateLibraryMetadata(entry.metadata, id);
                    const source = entry.source && parseLibraryAssetName(entry.source);
                    if (ids.has(id) || entry.thumbnailDigest !== undefined && !/^[a-f0-9]{64}$/.test(entry.thumbnailDigest) || entry.thumbnailRevision !== undefined && !Number.isFinite(entry.thumbnailRevision) || entry.source !== null && (!source || source.id !== id || source.role !== 'source') ||
                        typeof entry.thumbnail !== 'boolean' || typeof entry.proxy !== 'boolean') throw new Error('Invalid catalogue entry.');
                    ids.add(id);
                }
                this.state = data;
                if (data.path === await this.configured()) await this.scanner.organization.prepareLibraryCache(data.entries.map(entry => entry.metadata));
                await this.touchCache(this.file);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Could not read the Library catalogue. Cached data has been preserved. Clear the catalogue in Configuration to rebuild it.', { cause: error });
            }
        })();
        return this.loaded;
    }
    private async save(state: CatalogueState, committedId?: string) {
        if (this.file) {
            await this.assertWritable?.();
            await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
            const temporary = `${this.file}.${randomUUID()}.tmp`;
            try {
                await writeFile(temporary, JSON.stringify(state) + '\n', { flag: 'wx', mode: 0o600, flush: true });
                await this.assertWritable?.(); await rename(temporary, this.file);
            } finally { await unlink(temporary).catch(() => undefined); }
        }
        const revisions = this.state.path === state.path ? this.commitRevisions : new Map<string, number>();
        this.commitRevisions = new Map(state.entries.flatMap(({ metadata: { id } }) => {
            const revision = id === committedId ? this.revision + 1 : revisions.get(id);
            return revision === undefined ? [] : [[id, revision] as const];
        }));
        this.state = state; this.changed();
    }
    private async touchCache(path: string) {
        let file;
        try {
            await this.assertWritable?.();
            file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
            const info = await file.stat();
            if (info.isFile() && info.nlink === 1) { const used = new Date(); await file.utimes(used, used); }
        } catch { /* A failed usage timestamp must not discard readable cached data. */ }
        finally { await file?.close(); }
    }
    async snapshot(): Promise<LibraryCollection> {
        await this.load();
        const path = await this.configured();
        const entries = this.state.path === path ? this.state.entries : [];
        const revision = this.revision;
        const commitRevisions = this.commitRevisions;
        const drafts = await this.scanner.organization.draftsFor(entries.map(entry => entry.metadata.fingerprint));
        const currentProxy = this.proxies?.status().current;
        const shots: VideoShot[] = entries.map(entry => {
            const m = entry.metadata;
            const draft = drafts[organizationKey(m.fingerprint)];
            const organization = draft?.data ?? ingestAttributes(m);
            const lock = this.scanner.commitLock(m.id);
            const baselineDigest = entry.thumbnailDigest ?? (receiptMatchesLibrary(draft?.ingestion, path) ? draft?.ingestion?.thumbnailDigest : undefined);
            const pendingThumbnail = thumbnailDraftChanged(draft?.thumbnailDraft?.digest, entry.thumbnail, baselineDigest);
            const pendingProxy = this.stagedLibrary?.path === path && this.staged.has(m.id);
            const workKind = this.scanner.workKind(m.id);
            const replacement = workKind === 'proxy';
            const current = currentProxy?.id === m.id ? currentProxy : undefined;
            const changed = attributesChanged(organization, m) || pendingThumbnail || pendingProxy;
            const verification = this.verified.get(m.id);
            const checked = verification?.path === path;
            const record = this.records.get(m.id);
            const problem = this.error ?? verification?.error ?? (checked && (!entry.source || !entry.thumbnail) ? 'Library source or thumbnail unavailable.' : undefined);
            const processing = !!current || (record?.claim?.until ?? 0) > Date.now();
            let readiness: MediaReadiness;
            if (problem) readiness = { state: 'unavailable', detail: problem };
            else if (!checked) readiness = { state: 'none' };
            else if (entry.proxy) readiness = { state: 'filled' };
            else if (processing) readiness = { state: 'claimed' };
            else if (record?.error) readiness = { state: 'unavailable', detail: record.error };
            else readiness = { state: record ? 'empty' : 'none' };
            return {
                id: m.id, filePath: entry.source && path ? join(path, entry.source) : '', filename: m.originalFilename,
                relativePath: entry.source ?? '', bytes: m.bytes, timestamp: m.recordedAt, dateSource: m.dateSource,
                dateEvidence: m.dateEvidence, dateConfidence: m.dateConfidence, cameraModel: m.metadata.device.model,
                durationSeconds: m.durationSeconds, metadata: m.metadata, fingerprint: m.fingerprint,
                organization,
                libraryBaseline: draft?.libraryBaseline ?? ingestAttributes(m),
                libraryCommitRevision: commitRevisions.get(m.id),
                ingestion: draft?.ingestion,
                hasThumbnail: entry.thumbnail || !!draft?.thumbnailDraft,
                hasCustomThumbnail: pendingThumbnail,
                thumbnailStatus: entry.thumbnail || draft?.thumbnailDraft ? 'ready' : 'failed', thumbnailDigest: draft?.thumbnailDraft?.digest ?? baselineDigest,
                thumbnailRevision: draft?.thumbnailDraft?.revision ?? entry.thumbnailRevision ?? (Date.parse(this.state.refreshedAt ?? '') || 0),
                editable: !lock, available: !!entry.source && !this.error, warnings: m.warnings,
                ingestState: (replacement ? undefined : lock) ?? (changed ? 'changes-pending' : undefined),
                workKind, transferPercent: this.scanner.transferPercent(m.id),
                pendingProxy, proxyState: current || readiness.state === 'claimed' ? 'encoding' : replacement ? 'queued' : pendingProxy || entry.proxy ? 'ready' : 'missing',
                remoteProxy: !current && readiness.state === 'claimed',
                proxyPercent: current?.percent ?? (readiness.state === 'claimed' ? record?.claim?.percent : undefined),
                proxyLocation: pendingProxy ? 'cache' : entry.proxy ? 'library' : undefined,
                mediaReadiness: readiness,
            };
        });
        return { revision, shots, scans: [], libraryPath: path, refreshing: this.refreshing,
            refreshedAt: this.state.path === path ? this.state.refreshedAt : undefined, error: this.error, warnings: [...this.warnings] };
    }
    refresh(background = false): Promise<LibraryCollection> {
        if (this.refreshRun) return this.refreshRun;
        const { signal } = this.scanShutdown;
        if (signal.aborted) return this.snapshot();
        this.refreshing = !background;
        if (!background) this.changed();
        const run = this.serialize(async () => {
            await this.load();
            try {
                const location = await this.inspect();
                const staged = await this.proxies?.replacementInventory(location) ?? new Map<string, StagedReplacement>();
                const listing = await listLibrary(location, signal);
                const ids = [...listing.assets.keys()].filter(id => listing.assets.get(id)!.includes(libraryAssetName(id, 'metadata', 'json')));
                const entries = new Map<string, CatalogueEntry>();
                const verified = new Map<string, { path: string; error?: string }>();
                const old = new Map(this.state.path === location.path ? this.state.entries.map(entry => [entry.metadata.id, entry] as const) : []);
                const metadataIdentities = new Map<string, string>();
                const records = new Map<string, ProcessingRecord>();
                const enabled = !!this.proxies && await this.workerEnabled() && !this.proxies.status().paused;
                const warnings: string[] = [];
                let next = 0;
                // Small fixed pool: hundreds of JSON opens must not swamp an SMB share.
                await Promise.all(Array.from({ length: Math.min(4, ids.length) }, async () => {
                    while (!signal.aborted && next < ids.length) {
                        const id = ids[next++];
                        try {
                            const previous = old.get(id);
                            const identity = await libraryFileIdentity(join(location.path, libraryAssetName(id, 'metadata', 'json')));
                            const cached = previous && identity && this.metadataIdentities.get(id) === identity;
                            const { metadata, identity: verifiedIdentity } = cached ? { metadata: previous.metadata, identity }
                                : await readLibraryMetadata(location, id);
                            metadataIdentities.set(id, verifiedIdentity);
                            const names = listing.assets.get(id)!;
                            const sources = names.filter(name => parseLibraryAssetName(name)?.role === 'source');
                            const thumbIdentity = await libraryFileIdentity(join(location.path, libraryAssetName(id, 'thumb', 'jpg')));
                            const sameThumb = !!thumbIdentity && previous?.thumbnailIdentity === thumbIdentity;
                            entries.set(id, { metadata, source: sources.length === 1 && listing.regularAssets.has(sources[0]) ? sources[0] : null,
                                thumbnail: listing.regularAssets.has(libraryAssetName(id, 'thumb', 'jpg')), proxy: listing.proxies.has(id), thumbnailRevision: sameThumb ? previous.thumbnailRevision : Date.now(),
                                thumbnailIdentity: thumbIdentity ?? undefined, thumbnailDigest: sameThumb ? previous.thumbnailDigest : undefined });
                            const proxyName = libraryAssetName(id, 'proxy', 'mov');
                            if (names.includes(proxyName)) {
                                const proxy = await libraryFileIdentity(join(location.path, proxyName));
                                if (!proxy || !Number(proxy.split(':')[2])) throw new Error('Library proxy is empty or unavailable.');
                            } else {
                                let record = await readProcessing(location, id);
                                if (record?.error) this.onDiagnostic?.('Processing', record.error, metadata.originalFilename);
                                if (enabled && sources.length === 1 && thumbIdentity && (!record || record.error || record.claim && record.claim.until <= Date.now())) {
                                    signal.throwIfAborted();
                                    await this.processing.change(location, id, 'queue', randomUUID());
                                    record = await readProcessing(location, id);
                                }
                                if (record) records.set(id, record);
                            }
                            verified.set(id, { path: location.path });
                        } catch (error) {
                            if (old.has(id)) entries.set(id, old.get(id)!);
                            verified.set(id, { path: location.path, error: error instanceof Error ? error.message : String(error) });
                            this.onDiagnostic?.('Library refresh', error instanceof Error ? error.message : String(error), entries.get(id)?.metadata.originalFilename ?? id);
                            if (warnings.length < 100) warnings.push(`${entries.get(id)?.metadata.originalFilename ?? id.slice(0, 12)}: ${error instanceof Error ? error.message : String(error)}`);
                        }
                    }
                }));
                signal.throwIfAborted();
                await this.validateLocation(location, signal);
                signal.throwIfAborted();
                const state = { path: location.path, refreshedAt: new Date().toISOString(), entries: [...entries.values()].sort((a,b) => a.metadata.id.localeCompare(b.metadata.id)) };
                const canPull = (id: string) => !this.scanner.commitLock(id) || this.scanner.workKind(id) === 'sync';
                // An idle poll should not rewrite the whole catalogue and every
                // draft. Periodically touch clean records for normal cache retention.
                const renew = !background || this.state.path !== location.path || !this.state.refreshedAt ||
                    Date.now() - Date.parse(this.state.refreshedAt) >= 24 * 60 * 60_000;
                const pulled = new Map<string, string>();
                const changes = state.entries.flatMap(({ metadata }) => {
                    const identity = metadataIdentities.get(metadata.id);
                    if (!identity || !canPull(metadata.id)) return [];
                    pulled.set(metadata.id, identity);
                    return renew || this.pulledIdentities.get(metadata.id) !== identity ? [metadata] : [];
                });
                if (changes.length) {
                    await this.scanner.organization.syncLibrary(changes, () => changes.every(entry => canPull(entry.id)), location.path);
                    await this.scanner.reloadOrganizations();
                }
                this.pulledIdentities = pulled;
                if (renew || JSON.stringify(state.entries) !== JSON.stringify(this.state.entries)) await this.save(state);
                this.staged = staged; this.stagedLibrary = location;
                this.metadataIdentities = metadataIdentities; this.records = records; this.verified = verified;
                this.error = undefined; this.warnings = warnings;
                if (this.proxies) {
                    const shots = enabled ? (await this.snapshot()).shots : [];
                    this.proxies.setLibraryJobs(shots.filter(s => s.mediaReadiness?.state === 'empty').map(shot => ({
                        shot, location, store: this.processing,
                        priority: Object.values(records.get(shot.id)?.requests ?? {}).some(until => until > Date.now())
                    })), { cancelActive: !enabled });
                }
            } catch (error) {
                if (!signal.aborted) this.error = error instanceof Error ? error.message : String(error);
                if (!signal.aborted && this.error && this.error !== 'Library Not Configured') this.onDiagnostic?.('Library refresh', this.error);
                // A failed scan cannot schedule new work. The current Worker
                // checks its own Library and claim before renewal and publication.
                this.proxies?.setLibraryJobs([]);
            }
            finally { this.refreshing = false; this.changed(); }
            return this.snapshot();
        });
        this.refreshRun = run;
        void run.finally(() => { if (this.refreshRun === run) this.refreshRun = undefined; }).catch(() => undefined);
        return run;
    }
    private async validateLocation(expected: LibraryLocation, signal?: AbortSignal, configuredWait?: number) {
        const current = await withStorageRecovery(() => this.inspect(), configuredWait ?? await this.configuredStorageWait(), signal, this.onStorageRetry);
        if (JSON.stringify(current) !== JSON.stringify(expected)) throw new Error('The Library folder or mounted volume changed.');
    }

    async previewReencode(ids: string[]) {
        if (!this.proxies || !ids.length || new Set(ids).size !== ids.length) throw new Error('Select Library shots to re-encode.');
        const generation = this.queue.workRevision;
        const collection = await this.refresh();
        if (collection.error) throw new Error(collection.error);
        const location = await this.inspect();
        if (collection.libraryPath !== location.path || JSON.stringify(this.stagedLibrary) !== JSON.stringify(location)) throw new Error('The Library changed. Review again.');
        const scratch = await this.proxies.replacementScratch();
        if (scratch.directory === location.path) throw new Error('Choose a Cache proxy directory separate from the Library.');
        const selected = new Map(collection.shots.map(shot => [shot.id, shot]));
        const entries = [];
        for (const id of ids) {
            const shot = selected.get(id);
            if (!shot?.available || !shot.editable || !shot.relativePath || shot.filePath !== join(location.path, shot.relativePath) || shot.pendingProxy) throw new Error('Select available Library shots without a queued or staged proxy replacement.');
            const sourceIdentity = await regularIdentity(shot.filePath);
            if (!sourceIdentity || await readExportOwner(shot.filePath) !== id) throw new Error('The Library source does not match the selected shot.');
            entries.push({ shot, sourceIdentity });
        }
        await this.validateLocation(location);
        const token = randomUUID();
        this.reencodeReview = { token, location, entries, generation, created: Date.now() };
        return { token, clips: entries.map(({ shot }) => ({ id: shot.id, filename: shot.filename })) };
    }
    async submitReencode(token: string, ids: string[]) {
        const review = this.reencodeReview;
        const selected = new Set(ids);
        if (!this.proxies || !review || review.token !== token || Date.now() - review.created > 30 * 60_000 ||
            !ids.length || selected.size !== ids.length) throw new Error('Review the proxy selection again.');
        const entries = review.entries.filter(entry => selected.has(entry.shot.id));
        if (entries.length !== selected.size) throw new Error('Review the proxy selection again.');
        const jobs = entries.map(({ shot, sourceIdentity }) => {
            const validateSource = async () => {
                if (this.state.path !== review.location.path || this.staged.has(shot.id) || await regularIdentity(shot.filePath) !== sourceIdentity) {
                    throw new Error('The Library source or staged proxy changed. Review again.');
                }
            };
            const validate = async () => { await this.validateLocation(review.location); await validateSource(); };
            return { validateSource, taskKey: `replacement:${review.token}:${shot.id}`, shot, validate, stage: (temporary: string, scratch: Scratch, signal: AbortSignal) => this.serialize(async () => {
                await validate(); await this.proxies!.validateScratch(scratch);
                const identity = await regularIdentity(temporary);
                if (!identity) throw new Error('Encoded proxy is missing.');
                const name = replacementName(shot.id, review.location, shot.relativePath, sourceIdentity, identity);
                const target = join(scratch.directory, name);
                if (await libraryFileIdentity(target)) throw new Error('A staged proxy appeared while encoding.');
                signal.throwIfAborted();
                await rename(temporary, target);
                this.staged.set(shot.id, { name }); this.changed();
            }) };
        });
        await this.validateLocation(review.location);
        for (const job of jobs) await job.validateSource();
        const status = await this.queue.status();
        if (status.stopping || this.reencodeReview !== review || this.queue.workRevision !== review.generation) throw new Error('Review the proxy selection again.');
        this.proxies.enqueueReplacements(jobs);
        this.reencodeReview = undefined;
        if (this.proxies.status().paused && !status.pausedQueues?.proxy) this.proxies.resume();
        return { queued: jobs.length };
    }
    private async captureReplacement(shot: VideoShot, location: LibraryLocation): Promise<ReplacementCapture | undefined> {
        const staged = this.staged.get(shot.id);
        if (!staged) return;
        const scratch = await this.proxies!.replacementScratch();
        const sourceIdentity = await regularIdentity(shot.filePath);
        if (!sourceIdentity) throw new Error('Library source is unavailable.');
        const asset = await checkReplacement(scratch.directory, staged, shot.id, location, shot.relativePath, sourceIdentity);
        const targetIdentity = await regularIdentity(join(location.path, libraryAssetName(shot.id, 'proxy', 'mov')));
        return { ...asset, name: staged.name, source: shot.relativePath, sourceIdentity, targetIdentity, scratch };
    }
    private async validateReplacement(id: string, proxy: ReplacementCapture, location: LibraryLocation, targetIdentity: string | null, signal?: AbortSignal) {
        await this.validateLocation(location, signal);
        await this.proxies!.validateScratch(proxy.scratch);
        if (this.staged.get(id)?.name !== proxy.name || await regularIdentity(proxy.path) !== proxy.identity ||
            await regularIdentity(join(location.path, proxy.source)) !== proxy.sourceIdentity ||
            await regularIdentity(join(location.path, libraryAssetName(id, 'proxy', 'mov'))) !== targetIdentity) {
            throw new Error('The reviewed source, staged proxy or Library proxy changed. Review Commit again.');
        }
    }

    previewDelete(ids: string[]): Promise<LibraryDeleteReview> {
        return this.serialize(async () => {
            await this.load();
            if (!ids.length || new Set(ids).size !== ids.length || ids.some(id => !/^[a-f0-9]{64}$/.test(id))) throw new Error('Invalid Delete selection.');
            const entries = this.selected(ids);
            if (!this.scanner.canEditLibrary(ids)) throw new Error('Stop work on these shots before deleting them.');
            const generation = this.queue.workRevision;
            const location = await this.inspect();
            if (this.state.path !== location.path) throw new Error('Library changed. Refresh before deleting shots.');
            const assets = await listDeleteAssets(location, ids);
            await this.validateLocation(location);
            if (!this.scanner.canEditLibrary(ids) || generation !== this.queue.workRevision) throw new Error('Shots changed. Review Delete again.');
            this.deleteReview = { token: randomUUID(), location, generation, created: Date.now(),
                entries: entries.map(entry => ({ metadata: entry.metadata, assets: assets.get(entry.metadata.id)! })) };
            return { token: this.deleteReview.token, clips: entries.map(({ metadata }) => ({ id: metadata.id, filename: metadata.originalFilename })) };
        });
    }

    deleteClips(token: string, ids: string[]): Promise<LibraryDeleteResult> {
        return this.serialize(async () => {
            await this.load();
            const review = this.deleteReview;
            if (!review || review.token !== token || Date.now() - review.created > 30 * 60_000 || review.generation !== this.queue.workRevision) throw new Error('Review Delete again.');
            if (!ids.length || new Set(ids).size !== ids.length || ids.some(id => !review.entries.some(entry => entry.metadata.id === id))) throw new Error('Invalid reviewed Delete selection.');
            const entries = review.entries.filter(entry => ids.includes(entry.metadata.id));
            if (!this.scanner.canEditLibrary(ids)) throw new Error('Stop work on these shots before deleting them.');
            this.scanner.lockLibraryCommit(ids);
            try {
                await this.validateLocation(review.location);
                const current = await listDeleteAssets(review.location, ids);
                // Preflight the whole selection before deleting any files.
                if (this.state.path !== review.location.path || entries.some(entry => JSON.stringify(entry.assets) !== JSON.stringify(current.get(entry.metadata.id)))) throw new Error('Library files changed. Review Delete again.');
                await this.assertWritable?.(); // Local metadata must be writable too.
                this.deleteReview = undefined;
                const complete: typeof review.entries = [];
                const result: LibraryDeleteResult = { deleted: [], errors: [] };
                for (const entry of entries) {
                    const { id, originalFilename: filename } = entry.metadata;
                    try {
                        // Keep the catalogue's publication marker until media deletion succeeds.
                        const files = [...entry.assets].sort((a, b) => Number(a.name === `${id}.metadata.json`) - Number(b.name === `${id}.metadata.json`));
                        for (const asset of files) {
                            await this.validateLocation(review.location);
                            const path = join(review.location.path, asset.name);
                            if (await libraryFileIdentity(path) !== asset.identity) throw new Error('Library file changed. Review Delete again.');
                            await this.removeAsset(path);
                        }
                        complete.push(entry);
                    } catch (error) {
                        const message = error instanceof Error ? error.message : String(error);
                        this.verified.set(id, { path: review.location.path, error: `Delete incomplete: ${message}` });
                        result.errors.push({ id, filename, message });
                    }
                }
                if (complete.length) {
                    const deleted = complete.map(entry => entry.metadata.id);
                    try {
                        await this.scanner.markLibraryDeleted(complete.map(entry => entry.metadata.fingerprint));
                        await this.save({ ...this.state, entries: this.state.entries.filter(entry => !deleted.includes(entry.metadata.id)) });
                        for (const id of deleted) this.verified.delete(id);
                        result.deleted = deleted;
                    } catch (error) {
                        for (const entry of complete) {
                            const message = `Library files were deleted, but the local record could not be updated: ${error instanceof Error ? error.message : String(error)}`;
                            this.verified.set(entry.metadata.id, { path: review.location.path, error: message });
                            result.errors.push({ id: entry.metadata.id, filename: entry.metadata.originalFilename, message });
                        }
                    }
                    this.queue.libraryDeleted(review.location.path, deleted);
                }
                this.changed();
                return result;
            } finally { this.scanner.unlockIngest(ids); this.changed(); }
        });
    }

    private async validateOrphanLocation(location: LibraryLocation, signal?: AbortSignal) {
        await this.validateLocation(location, signal, 0);
        if (this.scanner.mediaDirectories().includes(location.path)) throw new Error('The Library folder is also in use as an Import source.');
    }

    previewOrphanedData(): Promise<OrphanDataReview> {
        return this.serialize(async () => {
            const { signal } = this.scanShutdown;
            signal.throwIfAborted();
            const location = await this.inspect();
            const unlocked = (id: string) => this.scanner.canEditLibrary([id]);
            const candidates = await listOrphanAssets(location, unlocked, signal);
            await this.validateOrphanLocation(location, signal);
            const assets = candidates.filter(asset => unlocked(asset.fingerprint));
            const token = randomUUID();
            this.orphanReview = { token, location, created: Date.now(), assets };
            return { token, files: assets.map((asset, id) => ({ id, filename: asset.name })) };
        });
    }

    deleteOrphanedData(token: string, ids: number[]): Promise<OrphanDataResult> {
        return this.serialize(async () => {
            const review = this.orphanReview;
            if (!review || review.token !== token || Date.now() - review.created > 30 * 60_000) {
                throw Object.assign(new Error('Review orphaned files again.'), { statusCode: 409 });
            }
            if (!ids.length || new Set(ids).size !== ids.length ||
                ids.some(id => !Number.isSafeInteger(id) || id < 0 || id >= review.assets.length)) {
                throw Object.assign(new Error('Invalid reviewed file selection.'), { statusCode: 400 });
            }
            this.orphanReview = undefined;
            const assets = ids.map(id => review.assets[id]);
            const fingerprints = [...new Set(assets.map(asset => asset.fingerprint))];
            const result: OrphanDataResult = { deleted: 0, errors: [] };
            const { location } = review;
            const checkedPath = async (asset: OrphanAsset) => {
                const path = join(location.path, asset.name);
                if (await libraryFileIdentity(path) !== asset.identity) throw new Error('The reviewed file changed. Review orphaned files again.');
                if (await hasLibraryMetadata(location, asset.fingerprint)) throw new Error('The shot now has Library metadata. Review orphaned files again.');
                return path;
            };
            if (!this.scanner.canEditLibrary(fingerprints)) return { ...result, stopped: 'Wait for work on the selected shots to finish, then review orphaned files again.' };
            this.scanner.lockLibraryCommit(fingerprints);
            try {
                // Verify the entire selection before deleting any files.
                try {
                    await this.validateOrphanLocation(location);
                    for (const asset of assets) await checkedPath(asset);
                } catch (error) {
                    return { ...result, stopped: error instanceof Error ? error.message : String(error) };
                }
                for (const asset of assets) {
                    try { await this.validateOrphanLocation(location); }
                    catch (error) {
                        result.stopped = error instanceof Error ? error.message : String(error);
                        break;
                    }
                    try {
                        await this.removeAsset(await checkedPath(asset));
                        result.deleted++;
                    } catch (error) {
                        result.errors.push({ filename: asset.name, message: error instanceof Error ? error.message : String(error) });
                    }
                }
                return result;
            } finally {
                this.scanner.unlockIngest(fingerprints);
                if (result.deleted || result.errors.length) await this.queue.refreshLibrary(true).catch(() => undefined);
            }
        });
    }

    async published(metadata: LibraryMetadata, location: LibraryLocation, names: string[]) {
        return this.serialize(async () => {
            await this.load();
            if (await this.configured() !== location.path) return;
            const entries = this.state.path === location.path ? this.state.entries.filter(entry => entry.metadata.id !== metadata.id) : [];
            entries.push({ metadata, source: names[0], thumbnail: true, proxy: !!await libraryFileIdentity(join(location.path, libraryAssetName(metadata.id, 'proxy', 'mov'))), thumbnailRevision: Date.now() });
            await this.save({ path: location.path, refreshedAt: new Date().toISOString(), entries }, metadata.id);
            this.verified.set(metadata.id, { path: location.path });
        });
    }
    async update(ids: string[], action: OrganizationAction) {
        await this.load();
        if (await this.configured() !== this.state.path) throw new Error('The Library changed. Refresh it first.');
        const entries = this.selected(ids);
        await this.scanner.organization.update(entries.map(entry => entry.metadata.fingerprint), action, () => this.scanner.canEditLibrary(ids));
        await this.scanner.reloadOrganizations(); this.changed();
        return { collection: await this.snapshot(), vocabulary: await this.vocabulary() };
    }
    private selected(ids: string[]) {
        const entries = ids.map(id => this.state.entries.find(entry => entry.metadata.id === id));
        if (!ids.length || entries.some(entry => !entry)) throw new Error('Refresh the Library before editing these shots.');
        return entries as CatalogueEntry[];
    }
    async setThumbnail(id: string, dataUrl: string) {
        if (!dataUrl.startsWith('data:image/jpeg;base64,')) throw new Error('Invalid thumbnail.');
        const bytes = Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
        if (bytes.length > 2 * 1024 * 1024 || !isJpeg(bytes)) throw new Error('Invalid thumbnail.');
        return this.serialize(async () => {
            const { entry, location } = await this.entry(id);
            if (!this.scanner.canEditLibrary([id])) throw new Error('Selected shot is locked.');
            const original = await readLibraryAsset(location, id, 'thumb', 'jpg', 2 * 1024 * 1024);
            const baseline = createHash('sha256').update(original.bytes).digest('hex');
            const digest = createHash('sha256').update(bytes).digest('hex');
            await this.validateLocation(location);
            await this.save({ ...this.state, entries: this.state.entries.map(current => current.metadata.id === id ? { ...current, thumbnailDigest: baseline } : current) });
            const before = (await this.scanner.organization.draftsFor([entry.metadata.fingerprint]))[organizationKey(entry.metadata.fingerprint)];
            const revision = Math.max(Date.now(), (before?.thumbnailDraft?.revision ?? 0) + 1);
            await this.scanner.replaceCachedThumbnails([{ id, metadata: entry.metadata.metadata, bytes }], valid =>
                this.scanner.organization.setThumbnailDraft(entry.metadata.fingerprint, digest === baseline ? undefined : { digest, revision }, valid));
            this.changed();
        });
    }
    async vocabulary() {
        const vocabulary = await this.scanner.organization.vocabulary();
        vocabulary.tags = [...new Set((await this.snapshot()).shots.flatMap(shot => shot.organization?.tags ?? []))].sort();
        return vocabulary;
    }
    async revert(ids: string[]) {
        await this.load();
        if (!this.scanner.canEditLibrary(ids)) throw new Error('Selected shots are locked.');
        const entries = this.selected(ids);
        const before = await this.scanner.organization.draftsFor(entries.map(entry => entry.metadata.fingerprint));
        const expected = Object.fromEntries(Object.entries(before).filter(([, record]) => record).map(([key, record]) => [key, record!.data]));
        const expectedThumbnails = Object.fromEntries(Object.entries(before).map(([key, record]) => [key, record?.thumbnailDraft]));
        const location = await this.inspect();
        if (location.path !== this.state.path) throw new Error('The Library changed. Refresh it first.');
        const staged = new Map<string, { name: string; identity: string; scratch: Scratch }>();
        for (const id of ids) {
            const name = this.staged.get(id)?.name;
            if (!name) continue;
            if (JSON.stringify(this.stagedLibrary) !== JSON.stringify(location)) throw new Error('The Library changed. Refresh and review Revert again.');
            const scratch = await this.proxies!.replacementScratch();
            const identity = await regularIdentity(join(scratch.directory, name));
            if (!identity || !name.endsWith(`.${renamedFileKey(identity)}.mov`)) throw new Error('Staged proxy changed. Refresh and review Revert again.');
            staged.set(id, { name, identity, scratch });
        }
        const fresh: { metadata: LibraryMetadata; thumbnail: Buffer }[] = [];
        for (const id of ids) {
            const { metadata, identity } = await readLibraryMetadata(location, id);
            const thumbnail = await readLibraryAsset(location, id, 'thumb', 'jpg', 2 * 1024 * 1024);
            if (!isJpeg(thumbnail.bytes)) throw new Error('Invalid Library thumbnail.');
            if (await libraryFileIdentity(join(location.path, libraryAssetName(id, 'metadata', 'json'))) !== identity) throw new Error('Library metadata changed while reading. Try Revert again.');
            fresh.push({ metadata, thumbnail: thumbnail.bytes });
        }
        await this.validateLocation(location);
        await this.scanner.replaceCachedThumbnails(fresh.map(({ metadata, thumbnail }) => ({ id: metadata.id, metadata: metadata.metadata, bytes: thumbnail })),
            valid => this.scanner.organization.restore(fresh.map(({ metadata }) => ({ fingerprint: metadata.fingerprint, attributes: metadata })), valid),
            () => this.scanner.organization.matchesDrafts(expected, expectedThumbnails));
        await this.serialize(async () => {
            for (const [id, file] of staged) {
                await this.validateLocation(location);
                await this.proxies!.validateScratch(file.scratch);
                const path = join(file.scratch.directory, file.name);
                if (!this.scanner.canEditLibrary([id]) || this.staged.get(id)?.name !== file.name || await regularIdentity(path) !== file.identity) {
                    throw new Error('Staged proxy changed. Refresh and review Revert again.');
                }
                await unlink(path); this.staged.delete(id);
            }
            const updated = new Map(fresh.map(entry => [entry.metadata.id, entry]));
            await this.save({ ...this.state, entries: this.state.entries.map(entry => {
                const fresh = updated.get(entry.metadata.id);
                return fresh ? { ...entry, metadata: fresh.metadata, thumbnail: true, thumbnailRevision: Date.now(),
                    thumbnailDigest: createHash('sha256').update(fresh.thumbnail).digest('hex') } : entry;
            }) });
        });
        this.error = undefined;
        await this.scanner.reloadOrganizations(); this.changed();
        return { collection: await this.snapshot(), vocabulary: await this.vocabulary() };
    }

    async preview(ids: string[]): Promise<IngestReview> {
        const generation = this.queue.workRevision;
        await this.refresh();
        if (this.error) throw new Error(this.error);
        const collection = await this.snapshot();
        const location = await this.inspect();
        if (collection.libraryPath !== location.path) throw new Error('The Library changed. Review Commit again.');
        const selected = new Set(ids);
        const shots = collection.shots.filter(shot => selected.has(shot.id) && shot.editable && shot.ingestState === 'changes-pending');
        if (!shots.length) throw new Error('No shots need committing.');
        const token = randomUUID();
        if (generation !== this.queue.workRevision) throw new Error('Work was stopped. Commit again when ready.');
        const entries = await Promise.all(shots.map(async shot => ({ id: shot.id, attributes: ingestAttributes(shot.organization!),
            thumbnailDigest: shot.hasCustomThumbnail ? shot.thumbnailDigest : undefined, proxy: await this.captureReplacement(shot, location) })));
        this.review = { token, location, generation, created: Date.now(), entries };
        return { token, libraryEdits: true, metadataOnly: !entries.some(entry => entry.thumbnailDigest || entry.proxy), libraryPath: location.path,
            clips: shots.map((shot, index) => ({ id: shot.id, filename: shot.filename, bytes: entries[index].proxy?.bytes ?? 0,
                mode: 'replace', proxyReady: !!entries[index].proxy, files: [
                    ...(entries[index].proxy ? [{ from: 'Replace proxy', to: join(location.path, libraryAssetName(shot.id, 'proxy', 'mov')) }] : []),
                    ...(shot.hasCustomThumbnail ? [{ from: 'Updated thumbnail', to: join(location.path, libraryAssetName(shot.id, 'thumb', 'jpg')) }] : []),
                    { from: 'Shot metadata', to: join(location.path, libraryAssetName(shot.id, 'metadata', 'json')) }] })) };
    }
    async submit(token: string, ids: string[]) {
        const review = this.review;
        if (!review || review.token !== token || Date.now() - review.created > 30 * 60_000 || ids.some(id => !review.entries.some(entry => entry.id === id))) throw new Error('Review these changes again.');
        await this.validateLocation(review.location);
        const current = await this.snapshot();
        const captures = await Promise.all(ids.map(async id => {
            const shot = current.shots.find(shot => shot.id === id);
            const entry = review.entries.find(entry => entry.id === id)!;
            if (entry.proxy) await this.validateReplacement(id, entry.proxy, review.location, entry.proxy.targetIdentity);
            if (this.staged.get(id)?.name !== entry.proxy?.name || !shot?.editable || attributesChanged(shot.organization, entry.attributes) ||
                (shot.hasCustomThumbnail ? shot.thumbnailDigest : undefined) !== entry.thumbnailDigest) throw new Error('Local edits changed. Review again.');
            const thumbnail = entry.thumbnailDigest ? await this.scanner.cachedThumbnail(id, shot.metadata) : null;
            if (entry.thumbnailDigest && (!thumbnail || createHash('sha256').update(thumbnail).digest('hex') !== entry.thumbnailDigest)) throw new Error('Pending thumbnail is missing or changed. Set Thumb again.');
            return { id, filename: shot.filename, proxy: entry.proxy, attributes: structuredClone(entry.attributes), thumbnail: thumbnail ? Buffer.from(thumbnail) : undefined };
        }));
        await this.queue.status();
        if (review.generation !== this.queue.workRevision) throw new Error('Work was stopped. Commit again when ready.');
        const storageWait = await this.configuredStorageWait();
        const result = this.queue.enqueueLibrary(captures.map(capture => {
            const attempt: CommitAttempt = {};
            return { ...capture, kind: capture.thumbnail || capture.proxy ? 'commit' as const : 'metadata' as const,
                execute: (signal, progress) => this.commit(capture, review.location, signal, progress, storageWait, attempt) };
        }), token);
        this.review = undefined; this.changed(); return result;
    }
    private async publishReplacement(id: string, proxy: ReplacementCapture, location: LibraryLocation, signal: AbortSignal, progress: (percent: number) => void) {
        const guard = () => this.validateReplacement(id, proxy, location, proxy.targetIdentity, signal);
        await guard();
        signal.throwIfAborted();
        const target = join(location.path, libraryAssetName(id, 'proxy', 'mov'));
        const part = join(location.path, `${id}.proxy.${randomUUID()}.partial`);
        const handle = await open(part, 'wx', 0o600);
        await handle.close();
        let owned = await regularIdentity(part);
        try {
            await this.transfer(proxy.path, part, signal, percent => progress(Math.min(98, percent)));
            await this.validateLocation(location, signal);
            // rsync can replace the temporary inode. Capture the transferred file before publication.
            owned = await regularIdentity(part);
            if (!owned || Number(owned.split(':')[2]) !== proxy.bytes) throw new Error('Staged Library transfer is incomplete.');
            await guard();
            if (await regularIdentity(part) !== owned) throw new Error('Staged Library transfer changed.');
            signal.throwIfAborted();
            try {
                await rename(part, target);
                const transferred = owned;
                owned = null;
                await this.validateLocation(location);
                return await verifyPublishedProxy(target, transferred, proxy);
            } catch (error) {
                throw new AppError(`Proxy publication could not be verified. Refresh the Library before retrying. ${error instanceof Error ? error.message : error}`,
                    'PROXY_PUBLICATION_UNKNOWN', 'unknown');
            }
        } finally {
            if (owned) await this.validateLocation(location).then(async () => {
                if (await regularIdentity(part) === owned) await unlink(part);
            }).catch(() => undefined);
        }
    }
    private async commit(capture: { id: string; attributes: ReturnType<typeof ingestAttributes>; thumbnail?: Buffer; proxy?: ReplacementCapture }, location: LibraryLocation, signal: AbortSignal, progress: (percent: number) => void, configuredWait: number, attempt: CommitAttempt = {}) {
        const { id, attributes } = capture;
        signal.throwIfAborted(); await this.validateLocation(location, signal, configuredWait);
        const { metadata, identity } = await readLibraryMetadata(location, id);
        const metadataOnly = !capture.proxy && !capture.thumbnail;
        if (!metadataOnly && attempt.metadataIdentity && identity !== attempt.metadataIdentity) throw new Error('Library metadata changed during Commit. Review again.');
        attempt.metadataIdentity = identity;
        const thumbnail = capture.thumbnail ?? (await readLibraryAsset(location, id, 'thumb', 'jpg', 2 * 1024 * 1024)).bytes;
        const digest = createHash('sha256').update(thumbnail).digest('hex');
        const updated = { ...metadata, ...attributes };
        const path = join(location.path, libraryAssetName(id, 'metadata', 'json'));
        const temporary = join(location.path, `${id}.metadata.${randomUUID()}.partial`);
        const staging = capture.thumbnail ? await mkdtemp(join(tmpdir(), 'shot-manager-library-thumb-')) : undefined;
        try {
            signal.throwIfAborted();
            if (staging && capture.thumbnail) {
                const target = join(location.path, libraryAssetName(id, 'thumb', 'jpg'));
                const previous = attempt.thumbnail ??= { identity: await libraryFileIdentity(target), transferred: false };
                const staged = join(staging, libraryAssetName(id, 'thumb', 'jpg'));
                await writeFile(staged, capture.thumbnail, { flag: 'wx', mode: 0o600 });
                await this.validateLocation(location, signal, configuredWait); signal.throwIfAborted();
                if (await libraryFileIdentity(target) !== previous.identity) throw new Error('Library thumbnail changed during Commit. Review again.');
                if (!previous.transferred) {
                    await this.transfer(staged, target, signal, percent => progress(Math.min(99, percent)), true);
                    await this.validateLocation(location, undefined, configuredWait);
                    previous.identity = await libraryFileIdentity(target);
                    previous.transferred = true;
                }
            }
            await this.validateLocation(location, signal, configuredWait);
            signal.throwIfAborted();
            await writeFile(temporary, JSON.stringify(updated, null, 2) + '\n', { flag: 'wx', flush: true });
            await this.validateLocation(location, signal, configuredWait); signal.throwIfAborted();
            if (await libraryFileIdentity(path) !== identity) {
                if (!metadataOnly) throw new Error('Library metadata changed during Commit. Commit again.');
                // Concurrent descriptive edits use the last Commit. Re-read the
                // same clip to retain other tools' fields and verify its identity.
                const latest = await readLibraryMetadata(location, id);
                if (JSON.stringify({ ...latest.metadata, ...attributes }) !== JSON.stringify(updated))
                    throw new Error('Library source metadata changed during Commit. Review again.');
            }
            if (capture.proxy) {
                attempt.publishedProxy = await this.publishReplacement(id, capture.proxy, location, signal, progress);
                // Once the replacement is published, finish metadata and receipt even if Stop races it.
                await this.validateReplacement(id, capture.proxy, location, attempt.publishedProxy);
                if (await libraryFileIdentity(path) !== identity) throw new Error('Library metadata changed during proxy publication.');
            } else signal.throwIfAborted();
            progress(99);
            await rename(temporary, path);
            // Publication won a possible Stop race; persist that success without an abort check.
            await this.scanner.organization.markIngested(metadata.fingerprint, { libraryPath: location.path,
                signature: ingestionSignature(attributes, digest), thumbnailDigest: digest, ingestedAt: new Date().toISOString() });
            await this.serialize(async () => {
                if (capture.proxy) {
                    await this.validateReplacement(id, capture.proxy, location, attempt.publishedProxy!);
                    await unlink(capture.proxy.path);
                    this.staged.delete(id);
                }
                const entries = this.state.entries.map(entry => entry.metadata.id === id ? { ...entry, metadata: updated, proxy: !!capture.proxy || entry.proxy, thumbnail: true, thumbnailDigest: digest, thumbnailRevision: capture.thumbnail ? Date.now() : entry.thumbnailRevision } : entry);
                await this.save({ ...this.state, entries }, id);
            });
        } catch (error) {
            if (attempt.publishedProxy) throw new AppError(
                `The Library proxy was replaced, but Commit could not finish. Refresh the Library before retrying. ${error instanceof Error ? error.message : error}`,
                'PROXY_COMMIT_INCOMPLETE', 'unknown');
            throw error;
        } finally {
            await this.validateLocation(location, undefined, configuredWait).then(() => unlink(temporary)).catch(() => undefined);
            if (staging) await rm(staging, { recursive: true, force: true });
        }
    }
    private async entry(id: string) {
        await this.load();
        const entry = this.selected([id])[0];
        const location = await this.inspect();
        if (this.state.path !== location.path) throw new Error('The Library changed. Refresh it first.');
        return { entry, location };
    }
    async thumbnail(id: string) {
        await this.load();
        if (await this.configured() !== this.state.path) throw new Error('The Library changed. Refresh it first.');
        const entry = this.selected([id])[0];
        const record = (await this.scanner.organization.draftsFor([entry.metadata.fingerprint]))[organizationKey(entry.metadata.fingerprint)];
        if (record?.thumbnailDraft) {
            const bytes = await this.scanner.cachedThumbnail(id, entry.metadata.metadata);
            if (!bytes || createHash('sha256').update(bytes).digest('hex') !== record.thumbnailDraft.digest) throw new Error('Pending thumbnail is missing or changed. Set Thumb again.');
            return `data:image/jpeg;base64,${bytes.toString('base64')}`;
        }
        const key = createHash('sha256').update(JSON.stringify([this.state.path, id, entry.thumbnailRevision ?? this.state.refreshedAt])).digest('hex');
        const cached = this.thumbnails && join(this.thumbnails, `${key}.jpg`);
        if (this.thumbnails) {
            await this.assertWritable?.();
            const parent = dirname(this.thumbnails);
            await mkdir(parent, { recursive: true, mode: 0o700 });
            if (!(await lstat(parent)).isDirectory() || await realpath(parent) !== parent) throw new Error('Library thumbnail Cache must be a regular folder.');
            await mkdir(this.thumbnails, { recursive: true, mode: 0o700 });
            if (!(await lstat(this.thumbnails)).isDirectory() || await realpath(this.thumbnails) !== this.thumbnails) throw new Error('Library thumbnail Cache must be a regular folder.');
        }
        try {
            const { location } = await this.entry(id);
            const image = await readLibraryAsset(location, id, 'thumb', 'jpg', 2 * 1024 * 1024);
            if (cached) {
                await this.assertWritable?.();
                const temporary = `${cached}.${randomUUID()}.tmp`;
                try { await writeFile(temporary, image.bytes, { flag: 'wx', mode: 0o600 }); await rename(temporary, cached); }
                finally { await unlink(temporary).catch(() => undefined); }
            }
            return `data:image/jpeg;base64,${image.bytes.toString('base64')}`;
        } catch (error) {
            if (cached) {
                try {
                    const file = await open(cached, constants.O_RDONLY | constants.O_NOFOLLOW);
                    try {
                        const info = await file.stat();
                        if (!info.isFile() || info.size > 2 * 1024 * 1024) throw new Error('Invalid cached thumbnail.');
                        const image = await file.readFile();
                        if (info.nlink === 1) { const used = new Date(); await file.utimes(used, used).catch(() => undefined); }
                        return `data:image/jpeg;base64,${image.toString('base64')}`;
                    } finally { await file.close(); }
                }
                catch (cacheError) { if ((cacheError as NodeJS.ErrnoException).code !== 'ENOENT') throw cacheError; }
            }
            throw error;
        }
    }
    async openVideo(id: string) {
        const { entry, location } = await this.entry(id);
        if (!entry.source) throw new Error('Library source is missing.');
        const path = join(location.path, entry.source);
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try { if (!(await file.stat()).isFile()) throw new Error('Library source is not a regular file.'); }
        catch (error) { await file.close(); throw error; }
        return { file, path };
    }
    async details(id: string): Promise<ShotDetails> {
        await this.load(); const { metadata: m, source } = this.selected([id])[0];
        return { file: { filename: m.originalFilename, path: join(this.state.path!, source ?? ''), bytes: m.bytes },
            metadata: m.metadata, fingerprint: m.fingerprint, embeddedMetadata: [{ label: 'Library metadata', format: 'json', text: JSON.stringify(m, null, 2) }], mediaInfo: null, errors: [] };
    }
    stopRefreshing() { this.scanShutdown.abort(); }
    async close() { this.stopRefreshing(); await this.refreshRun; await this.pending; }
}
