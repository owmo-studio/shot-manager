import { readEmbeddedSnapshot } from './embeddedSnapshot';
import { isDeepStrictEqual } from 'node:util';
import { constants } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { LibraryCollection, LibraryMetadata, LibraryDeleteReview, LibraryDeleteResult, OrphanDataReview, OrphanDataResult } from '../shared/library';
import { libraryAssetName, parseLibraryAssetName, processingKinds, type ProcessingKind, type ReprocessProgress, validateLibraryMetadata } from '../shared/library';
import type { IngestReview } from '../shared/ingestion';
import { ingestAttributes, withAttributes } from '../shared/ingestion';
import { organizationKey } from '../shared/organization';
import type { OrganizationAction } from '../shared/organization';
import type { ShotDetails, VideoShot } from '../shared/shots';
import { libraryFileIdentity, listLibrary, readLibraryAsset, readLibraryMetadata, readListedMetadata } from './library';
import type { LibraryLocation } from './library';
import type { ShotScanner } from './scanner';
import { ingestionSignature } from './scanner';
import type { IngestQueue } from './ingestion';
import { isJpeg } from './thumbnails';
import { rsyncFile } from './rsync';
import type { MediaReadiness } from '../shared/mediaReadiness';
import { completedInsights } from './libraryInsights';
import { analysisRecipe } from './shotAnalysis';
import { transcriptSizeLimit, validateTranscript } from './transcript';
import { ProcessingStore, withMetadataPublication, readProcessing, reviewProcessingReset, clearProcessingResults, withSourceInUse, type ProcessingRecord } from './libraryProcessing';
import { attributesChanged, mergeAddedTags, receiptMatchesLibrary, thumbnailDraftChanged } from '../shared/clipState';
import { transcriptLines } from './agentDigest';
import { forEachLimited, hasLibraryMetadata, listClipNames, listDeleteAssets, listOrphanAssets } from './libraryDeletion';
import type { DeleteAsset, OrphanAsset } from './libraryDeletion';
import { DEFAULT_STORAGE_WAIT_SECONDS, withStorageRecovery } from './storageRecovery';
import type { StorageRetryInfo } from './storageRecovery';

import type { ProxyQueue, Scratch } from './proxies';
import { checkReplacement, renamedFileKey, regularIdentity, verifyPublishedProxy } from './proxyReplacements';
import type { StagedReplacement } from './proxyReplacements';
import { checkReviewedMedia, exportFileIdentity, readExportOwner } from './exportFiles';
import { AppError } from '../shared/errors';
import type { ChangeReading, LibraryChanges } from './libraryChanges';

interface ReplacementCapture {
    name: string; source: string; sourceIdentity: string; targetIdentity: string | null;
    scratch: Scratch; path: string; identity: string; bytes: number;
}
interface CatalogueEntry { analysisInput?: string; insights?: string; transcript?: { identity: string; outcome: 'speech' | 'empty' }; thumbnailIdentity?: string; metadata: LibraryMetadata; source: string | null; thumbnail: boolean; proxy: boolean; thumbnailRevision?: number; thumbnailDigest?: string }
interface CatalogueState { path: string | null; refreshedAt?: string; entries: CatalogueEntry[] }
interface CommitAttempt { publishedProxy?: string; metadataIdentity?: string; thumbnail?: { identity: string | null; transferred: boolean } }
// Read failures that a later refresh resolves on its own: a record read that timed out, or a
// listed metadata file that was missing while another Mac replaced it.
function transientRead(error: unknown) {
    if (error instanceof AppError && error.code === 'PROCESSING_RECORD_TIMEOUT') return true;
    return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT' && /^Library metadata is missing for shot /.test(error.message);
}

// Refreshes run every 10 s, so a transient read is reported after about 2 minutes of failures.
const TRANSIENT_READ_LIMIT = 12;
// Between full checks, a check reads only the shots the change files list and those being processed.
const FULL_CHECK_INTERVAL = 10 * 60_000;
// SMB can serve a shot's old files for a while after a change is announced, so read it again until then.
const RECHECK_PERIOD = 30_000;
const REPROCESS_REVIEW_LIFETIME = 30 * 60_000;
type ReprocessEntry = { id: string; filename: string; source: string; path: string };
type ReprocessResult = { cleared: number; skipped: { filename: string; reason: string }[] };
const MAX_REPROCESS_REVIEWS = 8;

export class LibraryCatalogue {
    private state: CatalogueState = { path: null, entries: [] };
    private loaded?: Promise<void>;
    private pending: Promise<unknown> = Promise.resolve();
    private refreshRun?: { run: Promise<LibraryCollection>; light: boolean };
    private fullCheckAt = 0;
    private recheck = new Map<string, number>();
    private readonly scanShutdown = new AbortController();
    private refreshing = false;
    private revision = 0;
    private commitRevisions = new Map<string, number>();
    private error?: string;
    private warnings: string[] = [];
    private verified = new Map<string, { path: string; error?: string }>();
    private review?: { token: string; location: LibraryLocation; generation: number; created: number; entries: { id: string; attributes: ReturnType<typeof ingestAttributes>; baselineTags: string[]; thumbnailDigest?: string; proxy?: ReplacementCapture }[] };
    private pulledIdentities = new Map<string, string>();
    private metadataIdentities = new Map<string, string>();
    // Consecutive refreshes in which a shot's read failed transiently.
    private transientReads = new Map<string, number>();
    private records = new Map<string, ProcessingRecord>();
    private deferredQueuePublications = new Set<string>();
    readonly processing: ProcessingStore;
    readonly analyzing: ProcessingStore;
    private analysisRecords = new Map<string, ProcessingRecord & { requiresRebuild?: boolean }>();
    private staged = new Map<string, StagedReplacement>();
    private stagedLibrary?: LibraryLocation;
    // Keyed by token, so an overlapping review cannot replace the token another request returned.
    private reprocessReviews = new Map<string, { location: LibraryLocation; generation: number; created: number; entries: ReprocessEntry[] }>();
    private transfer = rsyncFile;
    private removeAsset = unlink;
    private deleteJobs = Promise.resolve();
    private deleteShutdown = new AbortController();
    private deletingShots = 0;
    private deleteReview?: { token: string; location: LibraryLocation; generation: number; created: number;
        entries: { metadata: LibraryMetadata; assets: DeleteAsset[] }[] };
    private orphanReview?: { token: string; location: LibraryLocation; created: number; assets: OrphanAsset[] };
    // Without it every check is a full check.
    changes?: LibraryChanges;
    onDiagnostic?: (operation: string, message: string, shot?: string, shotId?: string) => void;
    onChange?: () => void;
    constructor(private scanner: ShotScanner, private configured: () => Promise<string | null>,
        private inspect: () => Promise<LibraryLocation>, private queue: IngestQueue, private file?: string,
        private thumbnails?: string, private assertWritable?: () => Promise<void>,
        private configuredStorageWait: () => Promise<number> = async () => DEFAULT_STORAGE_WAIT_SECONDS,
        private onStorageRetry: (info: StorageRetryInfo) => void = () => undefined, private proxies?: ProxyQueue, private workerEnabled = async () => false) {
        const reportFailure = (message: string, filename: string, id: string) => this.onDiagnostic?.('Processing', message, filename, id);
        this.processing = new ProcessingStore(inspect, undefined, 'proxy', reportFailure);
        this.analyzing = new ProcessingStore(inspect, undefined, 'analysis', (message, filename, id) => {
            console.error('Shot Analysis:', filename, message);
            this.onDiagnostic?.('Shot Analysis', message, filename, id);
        });
        this.processing.onChanged = this.analyzing.onChanged = (location, id) => this.announce(location, [id]);
        if (proxies) {
            proxies.onProgressChanged = () => this.changed();
            proxies.onProcessed = (location, id, published, kind) => this.serialize(async () => {
                if (this.state.path !== location.path) return;
                await this.processing.validate(location);
                const record = await readProcessing(location, id, kind);
                const records = kind === 'analysis' ? this.analysisRecords : this.records;
                if (record) records.set(id, record);
                else records.delete(id);
                if (published) {
                    const entry = this.state.entries.find(item => item.metadata.id === id);
                    if (entry && kind === 'proxy') {
                        entry.proxy = true;
                        let analysis = await readProcessing(location, id, 'analysis');
                        if (!analysis) {
                            await this.analyzing.change(location, id, 'queue', randomUUID());
                            analysis = await readProcessing(location, id, 'analysis');
                        }
                        if (analysis) this.analysisRecords.set(id, analysis);
                    }
                    if (entry && kind === 'analysis') {
                        entry.transcript = await this.transcriptResult(location, id);
                        entry.insights = (await completedInsights(location, id))?.identity;
                        entry.metadata = (await readLibraryMetadata(location, id)).metadata;
                    }
                }
                this.updateProcessingCount();
                this.changed();
            });
        }
    }

    private async transcriptResult(location: LibraryLocation, id: string) {
        const file = await readLibraryAsset(location, id, 'transcript', 'json', transcriptSizeLimit);
        const data = JSON.parse(file.bytes.toString('utf8'));
        const cues = validateTranscript(data, id);
        return { identity: file.identity, outcome: cues.length ? 'speech' as const : 'empty' as const };
    }

    // A peer can clear or replace a derived result at any point during a scan.
    private async observeProcessingResult(location: LibraryLocation, entry: CatalogueEntry, kind: 'proxy' | 'transcript',
        cached?: CatalogueEntry['transcript']) {
        const id = entry.metadata.id;
        if (kind === 'proxy') {
            const identity = await libraryFileIdentity(join(location.path, libraryAssetName(id, 'proxy', 'mov')));
            if (identity && !Number(identity.split(':')[2])) throw new Error('Library proxy is empty or unavailable.');
            entry.proxy = !!identity;
            return entry.proxy;
        }
        const path = join(location.path, libraryAssetName(id, 'transcript', 'json'));
        let identity = await libraryFileIdentity(path);
        for (let attempt = 0; identity; attempt++) {
            try {
                entry.transcript = cached?.identity === identity ? cached : await this.transcriptResult(location, id);
                return true;
            } catch (error) {
                const current = await libraryFileIdentity(path);
                if (current === identity || (current && attempt > 0)) throw error;
                identity = current;
            }
        }
        entry.transcript = undefined;
        return false;
    }

    // A waiting Export can discover a remote publication before the next Library scan.
    // Serialize with scans and Reprocess so an older observation cannot restore a cleared result.
    observeExportResults(location: LibraryLocation, id: string, proxy: string | null, transcript: string | null, insights?: string) {
        return this.serialize(async () => {
            if (this.state.path !== location.path || this.stagedLibrary?.identity !== location.identity ||
                this.stagedLibrary.mount !== location.mount) return;
            const entry = this.state.entries.find(item => item.metadata.id === id);
            if (!entry) return;
            const updateProxy = !!proxy && !entry.proxy;
            const updateTranscript = !!transcript && entry.transcript?.identity !== transcript;
            if (!updateProxy && !updateTranscript && !insights) return;
            await this.processing.validate(location);
            if (updateProxy) {
                const path = join(location.path, libraryAssetName(id, 'proxy', 'mov'));
                checkReviewedMedia(path, proxy, await exportFileIdentity(path, location));
            }
            // A running Analysis may replace a checkpoint between the exporter's poll and this read.
            // Use the same retry-on-replacement as a Library refresh until completion pins the transcript.
            if (updateTranscript && !insights) await this.observeProcessingResult(location, entry, 'transcript', entry.transcript);
            const result = updateTranscript && insights ? await this.transcriptResult(location, id) : undefined;
            if (result && result.identity !== transcript) throw new Error('Transcript changed after review.');
            if (insights) {
                const ready = await completedInsights(location, id);
                const record = await readProcessing(location, id, 'analysis');
                if (ready?.identity !== insights || !record?.completed) throw new Error('Analysis changed after review.');
                entry.insights = insights;
                entry.metadata = (await readLibraryMetadata(location, id)).metadata;
                this.analysisRecords.set(id, record);
            }
            if (updateProxy) { entry.proxy = true; this.records.delete(id); }
            if (result) entry.transcript = result;
            this.updateProcessingCount();
            this.changed();
        });
    }

    private updateProcessingCount() {
        if (!this.proxies) return;
        let count = 0;
        for (const entry of this.state.entries) {
            const id = entry.metadata.id;
            const verified = this.verified.get(id);
            if (!verified || verified.error || !entry.source || !entry.thumbnail) continue;
            const job = entry.proxy ? this.analysisRecords.get(id) : this.records.get(id);
            if (job && !job.error && !job.completed) count++;
        }
        this.proxies.setLibraryProcessingCount(count);
    }

    changed() { this.revision++; this.onChange?.(); }
    // Every change this app makes to a shot's Library files goes through here: other Macs learn of it, and
    // this Mac's next check reads the shot again.
    announce(location: LibraryLocation, ids: string[]) {
        for (const id of ids) this.recheck.set(id, Date.now() + RECHECK_PERIOD);
        this.changes?.record(location, ids);
    }
    // What the window can see of a check's results. A claim's expiry matters only once it has passed.
    private visibleState() {
        const now = Date.now();
        const jobs = (records: Map<string, ProcessingRecord>) => [...records].sort(([a], [b]) => a < b ? -1 : 1)
            .map(([id, { claim, requests, ...record }]) => [id, record, claim && [claim.until > now, claim.stage, claim.percent]]);
        return JSON.stringify([this.state.path, this.state.entries, jobs(this.records), jobs(this.analysisRecords),
            [...this.verified].sort(([a], [b]) => a < b ? -1 : 1), [...this.staged], this.error, this.warnings]);
    }
    // The shots a check between full checks has to read, besides those other Macs changed.
    private unsettled() {
        const now = Date.now(), ids = new Set<string>(this.transientReads.keys());
        for (const [id, until] of this.recheck) if (until > now) ids.add(id); else this.recheck.delete(id);
        for (const records of [this.records, this.analysisRecords]) for (const [id, record] of records) if (record.claim) ids.add(id);
        for (const [id, { error }] of this.verified) if (error) ids.add(id);
        for (const key of this.deferredQueuePublications) ids.add(JSON.parse(key)[3]);
        return ids;
    }
    // The regular check, every 10 s: a full one at launch, when the Library comes back and every 10 minutes.
    check() { return this.refresh(true, undefined, !!this.changes); }
    // The names a listing would give for these shots, found without listing the Library. Undefined when one
    // is new or missing a file, which only a listing settles.
    private async namesOf(location: LibraryLocation, ids: Set<string>, old: Map<string, CatalogueEntry>) {
        const assets = new Map<string, string[]>(), regularAssets = new Set<string>();
        let complete = true;
        await forEachLimited(ids, async id => {
            const entry = old.get(id);
            if (!complete || !entry?.source) { complete = false; return; }
            const required = [libraryAssetName(id, 'metadata', 'json'), entry.source, libraryAssetName(id, 'thumb', 'jpg')];
            const names: string[] = [];
            for (const name of [...required, id + '.insights.json']) {
                if (await libraryFileIdentity(join(location.path, name)).catch(() => null)) { names.push(name); regularAssets.add(name); }
                else if (required.includes(name) || entry.insights) { complete = false; return; }
            }
            assets.set(id, names);
        }, 4);
        return complete ? { assets, regularAssets } : undefined;
    }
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
            const baseline = draft?.libraryBaseline ?? ingestAttributes(m);
            const lock = this.scanner.commitLock(m.id);
            const baselineDigest = entry.thumbnailDigest ?? (receiptMatchesLibrary(draft?.ingestion, path) ? draft?.ingestion?.thumbnailDigest : undefined);
            const pendingThumbnail = thumbnailDraftChanged(draft?.thumbnailDraft?.digest, entry.thumbnail, baselineDigest);
            const pendingProxy = this.stagedLibrary?.path === path && this.staged.has(m.id);
            const workKind = this.scanner.workKind(m.id);
            const current = currentProxy?.id === m.id ? currentProxy : undefined;
            // Analysis can publish tags between draft refreshes. Only edits relative to
            // the draft's own baseline belong in the interactive Commit state.
            const changed = attributesChanged(organization, baseline) || pendingThumbnail || pendingProxy;
            const verification = this.verified.get(m.id);
            const checked = verification?.path === path;
            const record = entry.proxy ? undefined : this.records.get(m.id);
            const now = Date.now();
            const localProxy = !entry.proxy && current?.kind === 'proxy';
            const analysis = this.analysisRecords.get(m.id);
            const analysisState = analysis?.error ? 'error' : entry.insights && analysis?.completed ? 'complete'
                : entry.proxy && (current?.kind === 'analysis' || (analysis?.claim?.until ?? 0) > now) ? 'processing' : 'pending';
            const processingProxy = localProxy || (record?.claim?.until ?? 0) > now;
            const jobError = record?.error || (entry.proxy ? analysis?.error : undefined);
            const problem = this.error ?? verification?.error ?? (checked && (!entry.source || !entry.thumbnail) ? 'Library source or thumbnail unavailable.' : undefined);
            let readiness: MediaReadiness;
            if (problem) readiness = { state: 'unavailable', detail: problem, reason: 'library' };
            else if (!checked) readiness = { state: 'none' };
            else if (entry.proxy && entry.transcript && analysisState === 'complete') readiness = { state: 'filled' };
            else if (jobError) readiness = { state: 'unavailable', detail: jobError, reason: 'job',
                retryTask: record?.error ? 'proxy' : entry.proxy && !analysis?.requiresRebuild ? 'analysis' : undefined };
            else if (processingProxy || analysisState === 'processing') readiness = { state: 'claimed' };
            else readiness = { state: 'empty' };
            return {
                id: m.id, filePath: entry.source && path ? join(path, entry.source) : '', filename: m.originalFilename,
                relativePath: entry.source ?? '', bytes: m.bytes, timestamp: m.recordedAt, dateSource: m.dateSource,
                dateEvidence: m.dateEvidence, dateConfidence: m.dateConfidence, cameraModel: m.metadata.device.model,
                durationSeconds: m.durationSeconds, metadata: m.metadata, fingerprint: m.fingerprint,
                ...(m.mediaKind === 'audio' ? { mediaKind: 'audio' as const } : {}),
                organization,
                libraryBaseline: baseline,
                libraryCommitRevision: commitRevisions.get(m.id),
                ingestion: draft?.ingestion,
                hasThumbnail: entry.thumbnail || !!draft?.thumbnailDraft,
                hasCustomThumbnail: pendingThumbnail,
                thumbnailStatus: entry.thumbnail || draft?.thumbnailDraft ? 'ready' : 'failed', thumbnailDigest: draft?.thumbnailDraft?.digest ?? baselineDigest,
                thumbnailRevision: draft?.thumbnailDraft?.revision ?? entry.thumbnailRevision ?? (Date.parse(this.state.refreshedAt ?? '') || 0),
                editable: !lock, available: !!entry.source && !this.error, warnings: m.warnings,
                ingestState: lock ?? (changed ? 'changes-pending' : undefined),
                workKind, transferPercent: this.scanner.transferPercent(m.id),
                pendingProxy, proxyState: processingProxy ? 'encoding' : pendingProxy || entry.proxy ? 'ready' : 'missing',
                libraryProxyReady: entry.proxy,
                transcriptState: entry.transcript?.outcome ?? 'missing',
                remoteProxy: processingProxy && !localProxy,
                proxyPercent: processingProxy ? (localProxy ? current.percent : record?.claim?.percent) : undefined,
                proxyLocation: pendingProxy ? 'cache' : entry.proxy ? 'library' : undefined,
                mediaReadiness: readiness, analysisTasks: { shot: analysisState },
                remoteAnalysis: analysisState === 'processing' && current?.kind !== 'analysis',
                analysisStage: current?.kind === 'analysis' ? current.stage : analysis?.claim?.stage,
                analysisPercent: current?.kind === 'analysis' ? current.percent : analysis?.claim?.percent,
                hasInsights: analysisState === 'complete' && analysis?.hasInsights === true,
            };
        });
        return { revision, shots, scans: [], libraryPath: path, refreshing: this.refreshing,
            refreshedAt: this.state.path === path ? this.state.refreshedAt : undefined, error: this.error, warnings: [...this.warnings] };
    }
    refresh(background = false, retry?: string | Set<string>, light = false): Promise<LibraryCollection> {
        // An explicit retry must run even if a read-only poll is already in flight.
        // Only a check may settle for the few shots another check is reading.
        if (this.refreshRun && !retry && (light || !this.refreshRun.light)) return this.refreshRun.run;
        const { signal } = this.scanShutdown;
        if (signal.aborted) return this.snapshot();
        this.refreshing = !background;
        if (!background) this.changed();
        const run = this.serialize(async () => {
            await this.load();
            if (!background && !this.refreshing) { this.refreshing = true; this.changed(); }
            const before = this.visibleState();
            try {
                const location = await this.inspect();
                await this.changes?.flush();
                // Read before any shot, so a change made during this check is seen by the next one.
                let reading: ChangeReading | undefined;
                try { reading = await this.changes?.read(location); }
                catch (error) { if (light) this.onDiagnostic?.('Library refresh', `Changes from other Macs could not be read: ${error instanceof Error ? error.message : error}`); }
                const announced = reading ? this.changes!.since(reading) : new Set<string>();
                // A full check too can be given a shot's old files, so later checks read these again.
                if (this.fullCheckAt) for (const id of announced ?? []) this.recheck.set(id, Date.now() + RECHECK_PERIOD);
                let only: Set<string> | undefined;
                if (light && announced && !this.error && Date.now() - this.fullCheckAt < FULL_CHECK_INTERVAL && this.state.path === location.path &&
                    JSON.stringify(this.stagedLibrary) === JSON.stringify(location)) {
                    only = this.unsettled();
                }
                const staged = await this.proxies?.replacementInventory(location) ?? new Map<string, StagedReplacement>();
                const known = new Map(this.state.path === location.path ? this.state.entries.map(entry => [entry.metadata.id, entry] as const) : []);
                const listing = only && await this.namesOf(location, only, known) || await listLibrary(location, signal);
                const ids = [...listing.assets.keys()].filter(id => (!only || only.has(id)) && listing.assets.get(id)!.includes(libraryAssetName(id, 'metadata', 'json')));
                // A check of a few shots keeps what is known about the rest.
                const others = <T,>(current: Map<string, T>) => new Map(only ? [...current].filter(([id]) => !only.has(id)) : []);
                const old = known;
                const entries = others(known), verified = others(this.verified), metadataIdentities = others(this.metadataIdentities);
                const records = others(this.records), analysisRecords = others(this.analysisRecords);
                const deferred = new Set<string>();
                const worker = !!this.proxies && await this.workerEnabled() && !this.proxies.status().paused;
                const enabled = worker && this.proxies!.canProcess();
                const present = new Set(ids);
                for (const id of [...this.transientReads.keys()]) if ((!only || only.has(id)) && !present.has(id)) this.transientReads.delete(id);
                let next = 0;
                // Small fixed pool: hundreds of JSON opens must not swamp an SMB share.
                await Promise.all(Array.from({ length: Math.min(4, ids.length) }, async () => {
                    while (!signal.aborted && next < ids.length) {
                        const id = ids[next++];
                        const retryFailed = retry instanceof Set ? retry.has(id) : retry === id || retry === 'all';
                        try {
                            const previous = old.get(id);
                            const identity = await libraryFileIdentity(join(location.path, libraryAssetName(id, 'metadata', 'json')));
                            const cached = previous && identity && this.metadataIdentities.get(id) === identity;
                            const { metadata, identity: verifiedIdentity } = cached ? { metadata: previous.metadata, identity }
                                : await readListedMetadata(location, id, signal);
                            metadataIdentities.set(id, verifiedIdentity);
                            const names = listing.assets.get(id)!;
                            const sources = names.filter(name => parseLibraryAssetName(name)?.role === 'source');
                            const thumbIdentity = await libraryFileIdentity(join(location.path, libraryAssetName(id, 'thumb', 'jpg')));
                            const sameThumb = !!thumbIdentity && previous?.thumbnailIdentity === thumbIdentity;
                            entries.set(id, { metadata, source: sources.length === 1 && listing.regularAssets.has(sources[0]) ? sources[0] : null,
                                thumbnail: listing.regularAssets.has(libraryAssetName(id, 'thumb', 'jpg')), proxy: false, thumbnailRevision: sameThumb ? previous.thumbnailRevision : Date.now(),
                                thumbnailIdentity: thumbIdentity ?? undefined, thumbnailDigest: sameThumb ? previous.thumbnailDigest : undefined });
                            const entry = entries.get(id)!;
                            const cachedTranscript = this.verified.get(id)?.path === location.path ? previous?.transcript : undefined;
                            await this.observeProcessingResult(location, entry, 'transcript', cachedTranscript);
                            if (!await this.observeProcessingResult(location, entry, 'proxy')) {
                                const key = JSON.stringify([location.path, location.mount, location.identity, id, 'proxy']);
                                const wasDeferred = this.deferredQueuePublications.has(key);
                                let record = await readProcessing(location, id, 'proxy');
                                if (record?.error && this.records.get(id)?.error !== record.error)
                                    this.onDiagnostic?.('Processing', record.error, metadata.originalFilename, metadata.id);
                                if (retryFailed && record?.error && entry.source && thumbIdentity) {
                                    await this.processing.change(location, id, 'retry', randomUUID(), '', entry.source);
                                    record = await readProcessing(location, id, 'proxy');
                                }
                                if (entry.source && thumbIdentity && (!record || !record.error && record.claim && record.claim.until <= Date.now())) {
                                    signal.throwIfAborted();
                                    let publicationError: AppError | undefined;
                                    try {
                                        await this.processing.change(location, id, 'queue', randomUUID(), String(Date.parse(metadata.ingestion.completedAt)));
                                    } catch (error) {
                                        if (!(error instanceof AppError && error.code === 'QUEUE_PUBLICATION_UNCONFIRMED')) throw error;
                                        publicationError = error;
                                    }
                                    record = await readProcessing(location, id, 'proxy');
                                    if (!record || publicationError) await this.observeProcessingResult(location, entry, 'proxy');
                                    if (!entry.proxy && publicationError && (!record || record.error || record.claim && record.claim.until <= Date.now())) {
                                        deferred.add(key);
                                        if (wasDeferred) throw publicationError;
                                    }
                                }
                                if (record && !entry.proxy) records.set(id, record);
                            }
                            if (entry.source && thumbIdentity) {
                                let missingCompletedOutput = false;
                                try {
                                    let record = await readProcessing(location, id, 'analysis');
                                    if (record?.error && this.analysisRecords.get(id)?.error !== record.error)
                                        this.onDiagnostic?.('Shot Analysis', record.error, metadata.originalFilename, metadata.id);
                                    missingCompletedOutput = !!record?.completed && (!entry.transcript || !names.includes(id + '.insights.json'));
                                    if (retryFailed && (record?.error || entry.proxy && missingCompletedOutput)) {
                                        await this.analyzing.change(location, id, 'retry', randomUUID(), '', entry.source);
                                        record = await readProcessing(location, id, 'analysis');
                                    }
                                    if (entry.proxy && (!record || record.completed && record.recipe !== analysisRecipe)) {
                                        await this.analyzing.change(location, id, 'queue', randomUUID());
                                        record = await readProcessing(location, id, 'analysis');
                                    }
                                    if (record?.completed && record.recipe === analysisRecipe) {
                                        if (!entry.transcript) throw new Error('Completed Analysis is missing its transcript. Rebuild Analysis for this shot.');
                                        const identity = await libraryFileIdentity(join(location.path, id + '.insights.json'));
                                        entry.insights = previous?.insights && previous.insights === identity && previous.analysisInput === record.inputIdentity
                                            ? previous.insights : (await completedInsights(location, id))?.identity;
                                        entry.analysisInput = record.inputIdentity;
                                    }
                                    if (record) analysisRecords.set(id, record);
                                } catch (error) {
                                    // A slow SMB read says nothing about the shot: keep what the last refresh saw
                                    // and read again next time, instead of reporting a failure that needs a rebuild.
                                    if (transientRead(error)) {
                                        const kept = this.analysisRecords.get(id);
                                        if (kept) analysisRecords.set(id, kept);
                                        throw error;
                                    }
                                    // Missing completed outputs can be requeued. Preserve corrupt files for a reviewed rebuild.
                                    const message = error instanceof Error ? error.message : String(error);
                                    analysisRecords.set(id, { version: 1, requests: {}, error: message,
                                        requiresRebuild: !missingCompletedOutput });
                                    if (this.analysisRecords.get(id)?.error !== message)
                                        this.onDiagnostic?.('Shot Analysis', message, entry.metadata.originalFilename, entry.metadata.id);
                                }
                            }
                            verified.set(id, { path: location.path });
                            this.transientReads.delete(id);
                        } catch (error) {
                            if (old.has(id)) entries.set(id, old.get(id)!);
                            const prior = this.verified.get(id);
                            // Over SMB a record read can time out, and a metadata file can briefly vanish while
                            // another Mac replaces it. For a shot this Library already showed, keep the last
                            // refresh's state and read again next time. Report it only when it keeps failing.
                            const strikes = transientRead(error) ? (this.transientReads.get(id) ?? 0) + 1 : 0;
                            if (strikes) this.transientReads.set(id, strikes); else this.transientReads.delete(id);
                            if (strikes && strikes < TRANSIENT_READ_LIMIT && old.has(id) && prior?.path === location.path) {
                                verified.set(id, prior);
                                if (this.records.has(id)) records.set(id, this.records.get(id)!);
                                if (!analysisRecords.has(id) && this.analysisRecords.has(id)) analysisRecords.set(id, this.analysisRecords.get(id)!);
                                if (this.metadataIdentities.has(id)) metadataIdentities.set(id, this.metadataIdentities.get(id)!);
                                continue;
                            }
                            const message = error instanceof Error ? error.message : String(error);
                            verified.set(id, { path: location.path, error: message });
                            if (prior?.path !== location.path || prior.error !== message)
                                this.onDiagnostic?.('Library refresh', message, entries.get(id)?.metadata.originalFilename ?? id, id);
                        }
                    }
                }));
                signal.throwIfAborted();
                await this.validateLocation(location, signal);
                signal.throwIfAborted();
                const warnings = [...verified].flatMap(([id, { error }]) => error ? [`${entries.get(id)?.metadata.originalFilename ?? id.slice(0, 12)}: ${error}`] : []).slice(0, 100);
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
                this.deferredQueuePublications = deferred;
                this.metadataIdentities = metadataIdentities; this.records = records; this.analysisRecords = analysisRecords; this.verified = verified;
                this.error = undefined; this.warnings = warnings;
                if (reading) this.changes!.accept(reading);
                if (!only) this.fullCheckAt = Date.now();
                if (this.proxies) {
                    this.updateProcessingCount();
                    const shots = enabled ? (await this.snapshot()).shots : [];
                    const jobs = shots.flatMap(shot => {
                        const readyToClaim = (record?: ProcessingRecord) => record && !record.error && (!record.claim || record.claim.until <= Date.now());
                        if (verified.get(shot.id)?.error || !shot.available) return [];
                        const jobs = [];
                        const proxy = records.get(shot.id);
                        if (readyToClaim(proxy)) jobs.push({ shot, location, store: this.processing,
                            queuedAt: proxy!.queuedAt ?? Date.parse(shot.timestamp) });
                        const analysis = analysisRecords.get(shot.id);
                        if (shot.libraryProxyReady && shot.analysisTasks?.shot === 'pending' && readyToClaim(analysis))
                            jobs.push({ shot, location, store: this.analyzing, queuedAt: analysis!.queuedAt ?? 0 });
                        return jobs;
                    });
                    this.proxies.setLibraryJobs(jobs, { cancelActive: !worker });
                }
            } catch (error) {
                if (!signal.aborted) this.error = error instanceof Error ? error.message : String(error);
                if (!signal.aborted && this.error && this.error !== 'Library Not Configured') this.onDiagnostic?.('Library refresh', this.error);
                // A failed scan cannot schedule new work. The current Worker
                // checks its own Library and claim before renewal and publication.
                this.proxies?.setLibraryProcessingCount(0);
                this.proxies?.setLibraryJobs([]);
            }
            finally {
                this.refreshing = false;
                // The window reloads the shot list on every change, so an uneventful check announces none.
                if (!background || this.visibleState() !== before) this.changed();
            }
            return this.snapshot();
        });
        this.refreshRun = { run, light };
        void run.finally(() => { if (this.refreshRun?.run === run) this.refreshRun = undefined; }).catch(() => undefined);
        return run;
    }
    private async validateLocation(expected: LibraryLocation, signal?: AbortSignal, configuredWait?: number) {
        const current = await withStorageRecovery(() => this.inspect(), configuredWait ?? await this.configuredStorageWait(), signal, this.onStorageRetry);
        if (JSON.stringify(current) !== JSON.stringify(expected)) throw new Error('The Library folder or mounted volume changed.');
    }

    // The review only checks app state, so a large selection opens at once. Each shot's files are
    // checked inside the background job, just before its outputs are cleared.
    async previewReprocess(ids: string[]) {
        if (!ids.length || new Set(ids).size !== ids.length) throw new Error('Select Library shots to reprocess.');
        const generation = this.queue.workRevision;
        const collection = await this.snapshot();
        const location = await this.inspect(); // One check that the Library volume is mounted.
        if (collection.error || collection.libraryPath !== location.path || JSON.stringify(this.stagedLibrary) !== JSON.stringify(location))
            throw new Error('Refresh the Library before reprocessing shots.');
        const shots = new Map(collection.shots.map(shot => [shot.id, shot]));
        const entries: ReprocessEntry[] = [], skipped: { id: string; filename: string; reason: string }[] = [];
        for (const id of ids) {
            const shot = shots.get(id);
            const reason = !shot ? 'Not in the Library.' : !shot.available || !shot.relativePath ? 'Source unavailable.'
                : !shot.editable || !this.scanner.canEditLibrary([id]) ? 'Busy with other work.'
                : shot.pendingProxy ? 'Commit or Revert its staged proxy first.' : null;
            if (reason) skipped.push({ id, filename: shot?.filename ?? id.slice(0, 8), reason });
            else entries.push({ id, filename: shot!.filename, source: shot!.relativePath!, path: shot!.filePath! });
        }
        if (!entries.length) throw new Error(`None of the selected shots can be rebuilt now. ${skipped[0]?.reason ?? ''}`.trim());
        const token = randomUUID(), created = Date.now();
        // Each dialog keeps the token it was given, even when two reviews overlap, as with React's
        // development double effect. Expired and surplus reviews are dropped; each still revalidates on submit.
        for (const [key, review] of this.reprocessReviews) if (created - review.created > REPROCESS_REVIEW_LIFETIME) this.reprocessReviews.delete(key);
        this.reprocessReviews.set(token, { location, entries, generation, created });
        for (const key of [...this.reprocessReviews.keys()].slice(0, -MAX_REPROCESS_REVIEWS)) this.reprocessReviews.delete(key);
        return { token, clips: entries.map(({ id, filename }) => ({ id, filename })), skipped: skipped.map(({ filename, reason }) => ({ filename, reason })) };
    }

    // Rebuild runs like Library Delete: the request returns once the shots are locked, and the
    // removal continues in the background, reported in Diagnostics.
    startReprocess(token: string, ids: string[], kinds: readonly ProcessingKind[] = processingKinds,
        onProgress?: (progress: ReprocessProgress) => void): Promise<{ shots: number; done: Promise<ReprocessResult> }> {
        if (!kinds.length || kinds.some(kind => !processingKinds.includes(kind)) || new Set(kinds).size !== kinds.length)
            return Promise.reject(new Error('Choose which outputs to rebuild.'));
        const review = this.reprocessReviews.get(token);
        if (!review || Date.now() - review.created > REPROCESS_REVIEW_LIFETIME ||
            !ids.length || new Set(ids).size !== ids.length) return Promise.reject(new Error('Nothing was changed. Review Rebuild Shot Outputs again.'));
        const selected = new Set(ids);
        const entries = review.entries.filter(entry => selected.has(entry.id));
        if (entries.length !== selected.size) return Promise.reject(new Error('Invalid reviewed shot selection.'));
        this.reprocessReviews.delete(token);
        return this.serialize(async () => {
            if (this.state.path !== review.location.path || review.generation !== this.queue.workRevision)
                throw new Error('Work was stopped or the Library changed. Review Rebuild Shot Outputs again.');
            if (this.deleteShutdown.signal.aborted) throw new Error('The app is closing.');
            // Shots that became busy since the review are left out, not the whole batch.
            const ready = entries.filter(entry => !this.staged.has(entry.id) && this.scanner.canEditLibrary([entry.id]));
            if (!ready.length) throw new Error('The selected shots are busy. Review Rebuild Shot Outputs again.');
            const readyIds = ready.map(entry => entry.id);
            this.scanner.lockLibraryCommit(readyIds, 'rebuild');
            this.changed();
            const busy = entries.filter(entry => !readyIds.includes(entry.id)).map(entry => ({ filename: entry.filename, reason: 'Busy with other work.' }));
            const done = this.deleteJobs.then(() => this.runReprocess(token, review, ready, readyIds, kinds, busy, onProgress));
            this.deleteJobs = done.then(() => undefined, () => undefined);
            return { shots: ready.length, done };
        });
    }

    // Waits for the background job, for callers that need its outcome.
    submitReprocess(token: string, ids: string[], kinds: readonly ProcessingKind[] = processingKinds,
        onProgress?: (progress: ReprocessProgress) => void) {
        return this.startReprocess(token, ids, kinds, onProgress).then(job => job.done);
    }

    // Each shot is checked and cleared on its own: its source must still be the shot's file, and the
    // exclusive source lock confirms no transfer or preview is reading it. A shot that fails is logged
    // and skipped; a busy one gets one more try after the rest.
    private async runReprocess(token: string, review: { location: LibraryLocation; generation: number }, entries: ReprocessEntry[],
        ids: string[], kinds: readonly ProcessingKind[], skipped: ReprocessResult['skipped'], onProgress?: (progress: ReprocessProgress) => void): Promise<ReprocessResult> {
        const log = (message: string) => this.onDiagnostic?.('Rebuild Shot Outputs', message);
        const text = (error: unknown) => error instanceof Error ? error.message : String(error);
        const total = entries.length + skipped.length, label = `${total} ${total === 1 ? 'shot' : 'shots'}`;
        let checked = 0, cleared = 0, stopped: string | undefined;
        const report = () => onProgress?.({ token, total: entries.length, checked, cleared });
        const busy = (error: unknown) => /source is busy|Shot is in use/i.test(text(error));
        const locked = new Set(ids);
        log(`Rebuild started: ${label} (${kinds.map(kind => kind === 'proxy' ? 'Proxy' : 'Analysis').join(', ')})`);
        for (const item of skipped) log(`Skipped ${item.filename}: ${item.reason}`);
        const clear = (entry: ReprocessEntry) => this.serialize(async () => {
            // Serialized with scans so an older observation cannot restore a cleared result.
            await this.validateLocation(review.location);
            if (await readExportOwner(entry.path) !== entry.id) throw new Error('The Library source does not match this shot.');
            const snapshot = await reviewProcessingReset(review.location, entry.id, entry.source);
            try { await clearProcessingResults(review.location, entry.id, entry.source, snapshot, kinds); }
            finally { this.announce(review.location, [entry.id]); }
            // Show the cleared outputs and release this shot now instead of after the whole batch.
            // If its records cannot be read, it stays locked until the final refresh observes it.
            if (await this.observeCleared(review.location, entry.id, kinds).catch(() => false)) {
                locked.delete(entry.id);
                this.scanner.unlockIngest([entry.id]);
                this.changed();
            }
        });
        const queue = entries.map(entry => ({ entry, retried: false }));
        try {
            for (let index = 0; index < queue.length; index++) {
                const { entry, retried } = queue[index];
                if (this.queue.workRevision !== review.generation) stopped = 'Work was stopped.';
                else if (this.deleteShutdown.signal.aborted) stopped = 'The app is closing.';
                if (stopped) {
                    for (const rest of queue.slice(index)) skipped.push({ filename: rest.entry.filename, reason: stopped });
                    break;
                }
                // A busy shot waits a moment before its second and last try.
                if (retried) await new Promise(resolve => setTimeout(resolve, 3000));
                try {
                    await clear(entry);
                    cleared++;
                    log(`Cleared ${entry.filename} (${cleared} of ${entries.length})`);
                } catch (error) {
                    if (!retried && busy(error)) { queue.push({ entry, retried: true }); continue; }
                    skipped.push({ filename: entry.filename, reason: text(error) });
                    log(`Skipped ${entry.filename}: ${text(error)}`);
                }
                checked++;
                report();
            }
            log(`Rebuild ${stopped ? 'stopped' : 'finished'}: ${cleared} of ${label} cleared and queued${skipped.length ? `, ${skipped.length} skipped` : ''}${stopped ? `. ${stopped}` : ''}`);
            return { cleared, skipped };
        } finally {
            // Shots not released above stay locked until the refresh has observed their outputs. The
            // inspector shows the preview again as soon as a shot unlocks. Released shots may already
            // be locked by newer work, so only the remaining ones are unlocked here.
            try { if (cleared) await this.refresh(true).catch(error => log(`Library refresh failed: ${text(error)}`)); }
            finally { if (locked.size) this.scanner.unlockIngest([...locked]); this.changed(); }
        }
    }

    // Applies a completed reset to the catalogue's view of one shot, as the next refresh would.
    // Runs inside the serialized clear so an older observation cannot restore a cleared result.
    private async observeCleared(location: LibraryLocation, id: string, kinds: readonly ProcessingKind[]) {
        const entry = this.state.path === location.path ? this.state.entries.find(item => item.metadata.id === id) : undefined;
        if (!entry) return false;
        const [proxy, analysis] = await Promise.all([readProcessing(location, id, 'proxy'), readProcessing(location, id, 'analysis')]);
        if (kinds.includes('proxy')) entry.proxy = false;
        if (kinds.includes('analysis')) { entry.transcript = undefined; entry.insights = undefined; entry.analysisInput = undefined; }
        if (proxy && !entry.proxy) this.records.set(id, proxy); else this.records.delete(id);
        if (analysis) this.analysisRecords.set(id, analysis); else this.analysisRecords.delete(id);
        this.updateProcessingCount();
        return true;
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

    // Confirmation validates and locks the shots, then their files are deleted in the background so the
    // rest of the app keeps working. Progress and per-shot failures go to Diagnostics. Jobs run one at a
    // time and the shots stay locked until their job finishes.
    startDelete(token: string, ids: string[]): Promise<{ shots: number; done: Promise<LibraryDeleteResult> }> {
        return this.serialize(async () => {
            await this.load();
            const review = this.deleteReview;
            if (!review || review.token !== token || Date.now() - review.created > 30 * 60_000 || review.generation !== this.queue.workRevision) throw new Error('Review Delete again.');
            if (!ids.length || new Set(ids).size !== ids.length || ids.some(id => !review.entries.some(entry => entry.metadata.id === id))) throw new Error('Invalid reviewed Delete selection.');
            const entries = review.entries.filter(entry => ids.includes(entry.metadata.id));
            if (!this.scanner.canEditLibrary(ids)) throw new Error('Stop work on these shots before deleting them.');
            if (this.deleteShutdown.signal.aborted) throw new Error('The app is closing.');
            this.scanner.lockLibraryCommit(ids, 'delete');
            try {
                await this.validateLocation(review.location);
                if (this.state.path !== review.location.path) throw new Error('Library changed. Review Delete again.');
                await this.assertWritable?.(); // Local metadata must be writable too.
            } catch (error) { this.scanner.unlockIngest(ids); this.changed(); throw error; }
            this.deleteReview = undefined;
            this.deletingShots += entries.length;
            const done = this.deleteJobs.then(() => this.runDelete(review.location, entries, ids));
            this.deleteJobs = done.then(() => undefined);
            this.changed();
            return { shots: entries.length, done };
        });
    }

    deleteClips(token: string, ids: string[]): Promise<LibraryDeleteResult> {
        return this.startDelete(token, ids).then(job => job.done);
    }

    get deleting() { return this.deletingShots; }

    private async runDelete(location: LibraryLocation, entries: NonNullable<typeof this.deleteReview>['entries'], ids: string[]) {
        const log = (message: string) => this.onDiagnostic?.('Library Delete', message);
        const text = (error: unknown) => error instanceof Error ? error.message : String(error);
        const total = entries.length;
        const result: LibraryDeleteResult = { deleted: [], errors: [] };
        const complete: typeof entries = [];
        const incomplete = new Map<string, string>(); // Shots that lost some files before failing.
        let notStarted = 0;
        log(`Delete started: ${total} ${total === 1 ? 'shot' : 'shots'}`);
        try {
            // One name-only listing per job. A file added or removed since the review means other work
            // touched the shot, so that shot is left alone.
            let listed: Map<string, string[]> | undefined, listingError = '';
            try { listed = await listClipNames(location, ids); }
            catch (error) { listingError = `Library files could not be listed: ${text(error)}`; }
            for (const [index, entry] of entries.entries()) {
                const { id, originalFilename: filename } = entry.metadata;
                if (this.deleteShutdown.signal.aborted) { notStarted = total - index; break; }
                let removed = 0;
                try {
                    if (!listed) throw new Error(listingError);
                    await this.validateLocation(location); // Once per shot.
                    if (JSON.stringify(listed.get(id)) !== JSON.stringify(entry.assets.map(asset => asset.name))) throw new Error('Library files changed. Review Delete again.');
                    const changed = () => new Error('Library file changed. Review Delete again.');
                    // Check every reviewed file before deleting any of this shot's files.
                    await forEachLimited(entry.assets, async asset => {
                        if (await libraryFileIdentity(join(location.path, asset.name)) !== asset.identity) throw changed();
                    });
                    // Keep the catalogue's publication marker until media deletion succeeds.
                    const files = [...entry.assets].sort((a, b) => Number(a.name === `${id}.metadata.json`) - Number(b.name === `${id}.metadata.json`));
                    for (const asset of files) {
                        const path = join(location.path, asset.name);
                        if (await libraryFileIdentity(path) !== asset.identity) throw changed();
                        await this.removeAsset(path);
                        removed++;
                    }
                    complete.push(entry);
                    log(`Deleted ${filename} (${index + 1} of ${total})`);
                } catch (error) {
                    result.errors.push({ id, filename, message: text(error) });
                    if (removed) incomplete.set(id, text(error));
                    log(`Delete failed for ${filename}: ${text(error)}`);
                }
            }
            this.announce(location, [...complete.map(entry => entry.metadata.id), ...incomplete.keys()]);
            await this.serialize(async () => {
                for (const [id, message] of incomplete) this.verified.set(id, { path: location.path, error: `Delete incomplete: ${message}` });
                if (!complete.length) return;
                const deleted = complete.map(entry => entry.metadata.id);
                try {
                    await this.scanner.markLibraryDeleted(complete.map(entry => entry.metadata.fingerprint));
                    await this.save({ ...this.state, entries: this.state.entries.filter(entry => !deleted.includes(entry.metadata.id)) });
                    for (const id of deleted) this.verified.delete(id);
                    result.deleted = deleted;
                } catch (error) {
                    for (const entry of complete) {
                        const message = `Library files were deleted, but the local record could not be updated: ${text(error)}`;
                        this.verified.set(entry.metadata.id, { path: location.path, error: message });
                        result.errors.push({ id: entry.metadata.id, filename: entry.metadata.originalFilename, message });
                        log(`Delete failed for ${entry.metadata.originalFilename}: ${message}`);
                    }
                }
                this.queue.libraryDeleted(location.path, deleted);
            });
        } catch (error) {
            log(`Delete stopped: ${text(error)}`);
        } finally {
            this.scanner.unlockIngest(ids);
            this.deletingShots -= total;
            this.changed();
        }
        const stopped = notStarted ? `, ${notStarted} not started because the app is closing` : '';
        log(`Delete finished: ${result.deleted.length} deleted, ${result.errors.length} failed${stopped}`);
        return result;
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

    // Like Library Delete, cleanup locks the affected shots and continues in the background,
    // reported in Diagnostics. Every check from the review still runs before each removal.
    startOrphanCleanup(token: string, ids: number[]): Promise<{ files: number; done: Promise<OrphanDataResult> }> {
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
            if (!this.scanner.canEditLibrary(fingerprints))
                throw Object.assign(new Error('Wait for work on the selected shots to finish, then review orphaned files again.'), { statusCode: 409, orphanStopped: true });
            if (this.deleteShutdown.signal.aborted) throw Object.assign(new Error('The app is closing.'), { statusCode: 409 });
            this.scanner.lockLibraryCommit(fingerprints, 'cleanup');
            this.changed();
            const done = this.deleteJobs.then(() => this.serialize(() => this.runOrphanCleanup(review.location, assets, fingerprints)));
            this.deleteJobs = done.then(() => undefined, () => undefined);
            return { files: assets.length, done };
        });
    }

    // Waits for the background job, for callers that need its outcome.
    async deleteOrphanedData(token: string, ids: number[]): Promise<OrphanDataResult> {
        try { return await (await this.startOrphanCleanup(token, ids)).done; }
        catch (error) {
            if ((error as { orphanStopped?: boolean }).orphanStopped) return { deleted: 0, errors: [], stopped: (error as Error).message };
            throw error;
        }
    }

    private async runOrphanCleanup(location: LibraryLocation, assets: OrphanAsset[], fingerprints: string[]) {
        const log = (message: string) => this.onDiagnostic?.('Clean Orphaned Data', message);
        const text = (error: unknown) => error instanceof Error ? error.message : String(error);
        const total = assets.length, label = `${total} ${total === 1 ? 'file' : 'files'}`;
        const result: OrphanDataResult = { deleted: 0, errors: [] };
        const checkedPath = async (asset: OrphanAsset) => {
            const path = join(location.path, asset.name);
            if (await libraryFileIdentity(path) !== asset.identity) throw new Error('The reviewed file changed. Review orphaned files again.');
            // Staging files were reviewed beside published metadata. Other files only belong to a shot without it.
            if (!asset.staging && await hasLibraryMetadata(location, asset.fingerprint)) throw new Error('The shot now has Library metadata. Review orphaned files again.');
            return path;
        };
        log(`Cleanup started: ${label}`);
        try {
            // Verify the entire selection before deleting any files.
            try {
                await this.validateOrphanLocation(location);
                for (const asset of assets) await checkedPath(asset);
            } catch (error) {
                result.stopped = text(error);
                log(`Cleanup did not start. Nothing was deleted: ${result.stopped}`);
                return result;
            }
            for (const asset of assets) {
                if (this.deleteShutdown.signal.aborted) { result.stopped = 'The app is closing.'; break; }
                try { await this.validateOrphanLocation(location); }
                catch (error) { result.stopped = text(error); break; }
                try {
                    await this.removeAsset(await checkedPath(asset));
                    result.deleted++;
                    log(`Deleted ${asset.name} (${result.deleted + result.errors.length} of ${total})`);
                } catch (error) {
                    result.errors.push({ filename: asset.name, message: text(error) });
                    log(`Delete failed for ${asset.name}: ${text(error)}`);
                }
            }
            log(`Cleanup ${result.stopped ? 'stopped' : 'finished'}: ${result.deleted} of ${label} deleted${result.errors.length ? `, ${result.errors.length} failed` : ''}${result.stopped ? `. ${result.stopped}` : ''}`);
            return result;
        } finally {
            if (result.deleted || result.errors.length) this.announce(location, fingerprints);
            // Unlock only after the refresh, so an inspector that reloads on unlock sees the updated Library.
            try { if (result.deleted || result.errors.length) await this.queue.refreshLibrary(true).catch(() => undefined); }
            finally { this.scanner.unlockIngest(fingerprints); this.changed(); }
        }
    }

    async published(metadata: LibraryMetadata, location: LibraryLocation, names: string[]) {
        return this.serialize(async () => {
            await this.load();
            if (await this.configured() !== location.path) return;
            const entries = this.state.path === location.path ? this.state.entries.filter(entry => entry.metadata.id !== metadata.id) : [];
            entries.push({ metadata, source: names[0], thumbnail: true, proxy: !!await libraryFileIdentity(join(location.path, libraryAssetName(metadata.id, 'proxy', 'mov'))), thumbnailRevision: Date.now() });
            await this.save({ path: location.path, refreshedAt: new Date().toISOString(), entries }, metadata.id);
            this.verified.set(metadata.id, { path: location.path });
            const store = entries.at(-1)!.proxy ? this.analyzing : this.processing;
            // Publication already succeeded. A later scan can recover an unconfirmed queue write.
            try {
                await store.change(location, metadata.id, 'queue', randomUUID(), String(Date.parse(metadata.ingestion.completedAt)));
                const record = await readProcessing(location, metadata.id, store.kind);
                if (record) (store.kind === 'proxy' ? this.records : this.analysisRecords).set(metadata.id, record);
                this.updateProcessingCount();
            } catch (error) { this.onDiagnostic?.('Processing', String(error), metadata.originalFilename, metadata.id); }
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
            baselineTags: [...shot.libraryBaseline!.tags], thumbnailDigest: shot.hasCustomThumbnail ? shot.thumbnailDigest : undefined, proxy: await this.captureReplacement(shot, location) })));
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
            return { id, filename: shot.filename, source: shot.relativePath, proxy: entry.proxy, attributes: structuredClone(entry.attributes), baselineTags: entry.baselineTags, thumbnail: thumbnail ? Buffer.from(thumbnail) : undefined };
        }));
        await this.queue.status();
        if (review.generation !== this.queue.workRevision) throw new Error('Work was stopped. Commit again when ready.');
        const storageWait = await this.configuredStorageWait();
        const result = this.queue.enqueueLibrary(captures.map(capture => {
            const attempt: CommitAttempt = {};
            return { ...capture, kind: capture.thumbnail || capture.proxy ? 'commit' as const : 'metadata' as const,
                execute: async (signal, progress) => {
                    const commit = (active: AbortSignal) => this.commit(capture, review.location, active, progress, storageWait, attempt);
                    await this.validateLocation(review.location, signal, storageWait);
                    if (capture.source) await withSourceInUse(review.location, capture.id, capture.source, signal, commit);
                    else await commit(signal);
                } };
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
    private async commit(capture: { id: string; attributes: ReturnType<typeof ingestAttributes>; baselineTags: string[]; thumbnail?: Buffer; proxy?: ReplacementCapture }, location: LibraryLocation, signal: AbortSignal, progress: (percent: number) => void, configuredWait: number, attempt: CommitAttempt = {}) {
        const { id, attributes } = capture;
        signal.throwIfAborted(); await this.validateLocation(location, signal, configuredWait);
        const { metadata, identity } = await readLibraryMetadata(location, id);
        const metadataOnly = !capture.proxy && !capture.thumbnail;
        if (!metadataOnly && attempt.metadataIdentity && identity !== attempt.metadataIdentity) throw new Error('Library metadata changed during Commit. Review again.');
        attempt.metadataIdentity = identity;
        const thumbnail = capture.thumbnail ?? (await readLibraryAsset(location, id, 'thumb', 'jpg', 2 * 1024 * 1024)).bytes;
        const digest = createHash('sha256').update(thumbnail).digest('hex');
        const updated = withAttributes(metadata, attributes);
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
            await this.validateLocation(location, signal, configuredWait); signal.throwIfAborted();
            if (await libraryFileIdentity(path) !== identity) {
                if (!metadataOnly) throw new Error('Library metadata changed during Commit. Commit again.');
                // Concurrent descriptive edits use the last Commit. Re-read the
                // same clip to retain other tools' fields and verify its identity.
                const latest = await readLibraryMetadata(location, id);
                if (!isDeepStrictEqual(withAttributes(latest.metadata, attributes), updated))
                    throw new Error('Library source metadata changed during Commit. Review again.');
            }
            if (capture.proxy) {
                attempt.publishedProxy = await this.publishReplacement(id, capture.proxy, location, signal, progress);
                // Once the replacement is published, finish metadata and receipt even if Stop races it.
                await this.validateReplacement(id, capture.proxy, location, attempt.publishedProxy);
                if (await libraryFileIdentity(path) !== identity) throw new Error('Library metadata changed during proxy publication.');
            } else signal.throwIfAborted();
            progress(99);
            // Validate, read and stage before taking the shot's metadata lock, which Analysis also needs.
            // Under the lock, only confirm the record is unchanged and rename. If it changed, stage again.
            const publication = capture.proxy ? new AbortController().signal : signal;
            for (let pass = 1; ; pass++) {
                await this.validateLocation(location, publication, configuredWait);
                const latest = await readLibraryMetadata(location, id);
                if (latest.identity !== identity) {
                    if (!metadataOnly || !isDeepStrictEqual(withAttributes(latest.metadata, attributes), updated))
                        throw new Error('Library metadata changed during Commit. Review again.');
                }
                const tags = mergeAddedTags(attributes.tags, capture.baselineTags, latest.metadata.tags);
                if (pass > 1) await unlink(temporary);
                await writeFile(temporary, JSON.stringify({ ...updated, tags }, null, 2) + '\n', {flag:'wx', flush:true});
                await this.validateLocation(location, publication, configuredWait);
                const published = await withMetadataPublication(location, id, publication, async active => {
                    if (await libraryFileIdentity(path) !== latest.identity) return false;
                    active.throwIfAborted();
                    await rename(temporary, path);
                    return true;
                });
                if (published) { updated.tags = tags; break; }
                if (pass === 3) throw new Error('Library metadata changed during Commit. Review again.');
            }
            // Publication won a possible Stop race; persist that success without an abort check.
            await this.scanner.organization.markIngested(metadata.fingerprint, { libraryPath: location.path,
                signature: ingestionSignature(updated, digest), thumbnailDigest: digest, ingestedAt: new Date().toISOString() }, updated);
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
            // Includes a Commit that failed or was stopped after replacing some of the shot's files.
            this.announce(location, [id]);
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
    async openPreviewProxy(id: string) {
        const { entry, location } = await this.entry(id);
        if (!entry.source) throw new Error('Library source is missing.');
        let path = join(location.path, libraryAssetName(id, 'proxy', 'mov'));
        const staged = this.staged.get(id);
        if (staged && this.proxies) {
            const scratch = await this.proxies.replacementScratch(false);
            const sourceIdentity = await regularIdentity(join(location.path, entry.source));
            if (!sourceIdentity) throw new Error('Library source is unavailable.');
            path = (await checkReplacement(scratch.directory, staged, id, location, entry.source, sourceIdentity)).path;
        }
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const info = await file.stat();
            if (!info.isFile() || !info.size) throw new Error('Preview proxy is not a nonempty regular file.');
            return file;
        } catch (error) { await file.close(); throw error; }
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
        const details: ShotDetails = { file: { filename: m.originalFilename, path: join(this.state.path!, source ?? ''), bytes: m.bytes },
            metadata: m.metadata, fingerprint: m.fingerprint, embeddedMetadata: [], libraryRecord: JSON.stringify(m, null, 2), mediaInfo: null, errors: [] };
        let location: LibraryLocation | undefined;
        try {
            location = await this.inspect();
            if (location.path !== this.state.path) { location = undefined; throw new Error('The Library changed. Refresh it first.'); }
            if (await libraryFileIdentity(join(location.path, libraryAssetName(id, 'embedded', 'json')))) {
                details.embeddedMetadata = await readEmbeddedSnapshot(location, id);
                const container = details.embeddedMetadata.find(section => section.label === 'Container and stream metadata');
                if (container) details.mediaInfo = JSON.parse(container.text);
            } else details.errors.push('No embedded metadata snapshot was saved for this shot.');
        } catch (error) { details.errors.push(error instanceof Error ? error.message : 'Cannot read embedded metadata.'); }
        // The Data tab shows the transcript only when the shot has recognized speech.
        if (location) try {
            const file = await readLibraryAsset(location, id, 'transcript', 'json', transcriptSizeLimit);
            const lines = transcriptLines(JSON.parse(file.bytes.toString('utf8')), id);
            if (lines.length) details.transcript = lines;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') details.errors.push(`Cannot read the transcript: ${error instanceof Error ? error.message : String(error)}`);
        }
        return details;
    }
    stopRefreshing() { this.scanShutdown.abort(); }
    // A background Delete stops before its next shot, so no shot is left half-deleted by closing.
    async close() { this.deleteShutdown.abort(); this.stopRefreshing(); await this.deleteJobs; await this.refreshRun?.run; await this.pending; await this.changes?.close(); }
}
