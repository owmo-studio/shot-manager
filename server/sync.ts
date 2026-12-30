import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import type { ExportContents, SyncReview } from '../shared/sync';
import { libraryAssetName, parseLibraryAssetName } from '../shared/library';
import type { LibraryCatalogue } from './catalogue';
import type { ShotScanner } from './scanner';
import type { IngestQueue } from './ingestion';
import { inspectLibrary, libraryFileIdentity, readLibraryMetadata, within } from './library';
import { ingestAttributes } from '../shared/ingestion';
import { resolveFormatter } from './resolveExport';
import type { ExportClipPlan, ExportFormatter, SourceTiming } from './exportPlan';
import { checkExportDirectories, checkExportFrames, checkReviewedMedia, contextFiles, exportFrameNames, exportMetadataFilename, exportFileIdentity, exportFilePresent, exportPath, frameImageName, inspectExportDirectories, inspectExportFrames, publishExportFile, readExportDocument, readExportFileHead, readExportOwner, removeExportFile, removeExportFileIfPresent, removeExportFrames, unlistedTakeFiles } from './exportFiles';
import type { ContextRoot, ExportDirectories, ExportFrames } from './exportFiles';
import type { LibraryLocation } from './library';
import { readLibraryAsset } from './library';
import { readProcessing, withSourceInUse } from './libraryProcessing';
import { inspectProxySource } from './proxyMedia';
import { completedInsights } from './libraryInsights';
import { audioStreams, audioTimeReferenceMs, contentsMismatch, dialogueLines, mediaEvidenceFor, digestClip, digestContents, digestDocuments, mergeDigest, parseDigest, readDigest, recordFailure, recordSession, restateDigest, visualDocument, visualSpans, type Digest, type DigestClip, type DigestFailure, type DigestHierarchy, type DigestPrimary, type DigestSession } from './agentDigest';
import { emptyLinks, suggestPrimary } from '../shared/organization';
import { readEmbeddedSnapshot } from './embeddedSnapshot';
import { formatTranscript, formatTranscriptFrom, packetPictureInterval, transcriptSizeLimit, validateTranscript } from './transcript';
import { exportFrameImages, exportFrameKey, frameKeyBytes, frameKeyOf, withFrameKey } from './visualSampling';
import { copyForExport } from './exportCopy';
import { DEFAULT_STORAGE_WAIT_SECONDS, isTransientStorageFailure, withStorageRecovery } from './storageRecovery';
import type { StorageRetryInfo } from './storageRecovery';

interface FileCopy { from: string; to: string; sourceIdentity: string; targetIdentity: string | null; bytes: number; transferred?: boolean }
interface Capture { insights?: { from: string; identity?: string }; subtitle?: { name: string; to: string; from: string; source: string | null; target: string | null };
    transcript?: { name: string; to: string; target: string | null }; frames?: ExportFrames; thumbnail?: { from: string; identity: string | null }; waiting?: boolean; id: string; filename: string; files: FileCopy[]; extension?: string; plan?: ExportClipPlan; issue?: string }
interface Review { view: SyncReview; contents: ExportContents; context: ContextRoot; library: LibraryLocation; destination: LibraryLocation; captures: Capture[]; directories: ExportDirectories; generation: number; created: number }
const lifetime = 30 * 60 * 1000;
// The digest as this submission last published it, so later clips need not read or check the whole export again.
interface PublishedDigest { identity: string | null; digest: Digest | undefined; files: Set<string>; notices: string[] }
const sameLocation = (a: LibraryLocation, b: LibraryLocation) => a.path === b.path && a.identity === b.identity && a.mount === b.mount;

// Directory paths enter only through main's native picker. Renderer requests use
// capabilities and clip IDs; jobs capture validated names and identities at review.
export class LibrarySync {
    private destinations = new Map<string, { location: LibraryLocation; created: number }>();
    private reviews = new Map<string, Review>();
    private busy = false;
    private exportOwners = new Map<string, string>();
    // Export sessions that have started and not ended, by the time each started.
    private liveSessions = new Set<string>();
    // Exports run one clip at a time, but a session starts while another may be writing to the same folder. Each reads
    // the digest, changes it and publishes it in its own turn, so neither replaces the file under the other.
    private digestTurns = new Map<string, Promise<unknown>>();
    private async digestTurn<T>(folder: string, work: () => Promise<T>): Promise<T> {
        const turn = (this.digestTurns.get(folder) ?? Promise.resolve()).then(work);
        const settled = turn.then(() => undefined, () => undefined);
        this.digestTurns.set(folder, settled);
        try { return await turn; } finally { if (this.digestTurns.get(folder) === settled) this.digestTurns.delete(folder); }
    }
    constructor(private catalogue: LibraryCatalogue, private scanner: ShotScanner, private queue: IngestQueue,
        private libraryLocation: () => Promise<LibraryLocation>, private transfer = copyForExport, private formatter: ExportFormatter = resolveFormatter,
        private configuredStorageWait: () => Promise<number> = async () => DEFAULT_STORAGE_WAIT_SECONDS,
        private onStorageRetry: (info: StorageRetryInfo) => void = () => undefined) {}

    async choose(path: string) {
        const location = await this.inspectDestination(path);
        this.expire();
        const token = randomUUID(); this.destinations.set(token, { location, created: Date.now() });
        return { token, path: location.path };
    }
    private async inspectDestination(path: string) {
        try { return await inspectLibrary(path); }
        catch (cause) { throw new Error('Export destination is unavailable. Choose an accessible folder on a mounted volume.', { cause }); }
    }
    private expire() {
        for (const [key, value] of this.destinations) if (Date.now() - value.created > lifetime) this.destinations.delete(key);
        for (const [key, value] of this.reviews) if (Date.now() - value.created > lifetime) this.reviews.delete(key);
        while (this.destinations.size >= 32) this.destinations.delete(this.destinations.keys().next().value!);
        while (this.reviews.size >= 32) this.reviews.delete(this.reviews.keys().next().value!);
    }
    private async locations(library: LibraryLocation, destination: LibraryLocation, signal?: AbortSignal, configuredWait?: number) {
        await withStorageRecovery(async () => {
            if (!sameLocation(library, await this.libraryLocation())) throw new Error('Library changed. Review Export again.');
            if (!sameLocation(destination, await this.inspectDestination(destination.path))) throw new Error('Export destination changed. Choose it again.');
        }, configuredWait ?? await this.configuredStorageWait(), signal, this.onStorageRetry);
        if (within(library.path, destination.path)) throw new Error('Choose a Export destination outside the Library.');
    }
    // Whether both folders are still the reviewed ones, by device and file ID. A disconnected share, or an ordinary folder
    // left at its path, has another device. This runs beside every file written. It does not list the mounted volumes,
    // so locations() confirms them when a clip starts and again before the digest names it.
    private async sameFolders(...locations: LibraryLocation[]) {
        for (const { path, identity } of locations) {
            try {
                const info = await lstat(path, { bigint: true });
                if (!info.isDirectory() || `${info.dev}:${info.ino}` !== identity) return false;
            } catch { return false; }
        }
        return true;
    }
    private protectOriginal(path: string, identity: string | null, source: string) {
        if (this.scanner.snapshot().shots.some(shot => shot.filePath === path)) throw new Error('Export would overwrite original footage. Choose another destination.');
        if (identity && identity.split(':').slice(0, 2).join(':') === source.split(':').slice(0, 2).join(':')) throw new Error('Export destination aliases a Library asset. Choose another destination.');
    }
    private async checkExportOwner(id: string, source: FileCopy, proxy: FileCopy, destination: LibraryLocation) {
        const identity = source.targetIdentity;
        if (!identity) {
            if (proxy.targetIdentity) throw new Error('An export proxy already exists without its source. Choose another destination.');
            return;
        }
        let owner = this.exportOwners.get(identity);
        if (!owner) {
            owner = await readExportOwner(source.to, destination);
            if (await exportFileIdentity(source.to, undefined, destination) !== identity) throw new Error('Exported source changed during review. Review Export again.');
            this.exportOwners.set(identity, owner);
            if (this.exportOwners.size > 1024) this.exportOwners.delete(this.exportOwners.keys().next().value!);
        }
        if (owner !== id) throw new Error('The export source filename is already used by another file. Choose another destination.');
    }
    // A Context export reads the same reviewed Library files, but writes only its agent files. Media is never copied,
    // so its destination checks, subtitles and Resolve CSV are skipped.
    async preview(ids: string[], destinationToken: string, contents: ExportContents = 'full'): Promise<SyncReview> {
        if (this.busy) throw new Error('Wait for the current Export review.');
        this.busy = true;
        try {
            this.expire();
            const choice = this.destinations.get(destinationToken);
            if (!choice) throw new Error('Choose a Export destination again.');
            const generation = this.queue.workRevision;
            const library = await this.libraryLocation(), destination = choice.location;
            await this.locations(library, destination);
            const document = await readExportDocument(destination.path, exportMetadataFilename, destination);
            this.formatter.manifest([], destination.path, document.content);
            // An Agent Context export writes at the top of the chosen folder, unless the folder already holds
            // one in Context/ from 0.17 or earlier, which is updated where it is. An Export with media uses Context/.
            // Another tool's digest.json at the top of a folder chosen for an Export with media is left alone.
            const topContent = (await readExportDocument(destination.path, contextFiles('').digest, destination)).content;
            const topDigest = contents === 'context' ? parseDigest(topContent) : (() => { try { return parseDigest(topContent); } catch { return undefined; } })();
            const nestedDigest = parseDigest((await readExportDocument(destination.path, contextFiles('Context/').digest, destination)).content);
            const context: ContextRoot = contents === 'context' && (topDigest || !nestedDigest) ? '' : 'Context/';
            const folderDigest = context ? nestedDigest : topDigest;
            const directories = await inspectExportDirectories(destination.path, context);
            const folderContents = digestContents(folderDigest);
            const evidence = contents === 'context' ? mediaEvidenceFor(folderDigest ?? (digestContents(nestedDigest) === 'full' ? nestedDigest : undefined), !!directories.Media, document.content !== undefined) : undefined;
            if (evidence || (contents === 'full' && (folderContents === 'context' || digestContents(topDigest) === 'context'))) throw new Error(contentsMismatch(contents, evidence));
            const names = contextFiles(context);
            const full = contents === 'full';
            const collection = await this.catalogue.refresh();
            if (collection.error) throw new Error(collection.error);
            const captures: Capture[] = [];
            for (const id of ids) {
                const shot = collection.shots.find(shot => shot.id === id);
                const capture: Capture = { id, filename: shot?.filename ?? id, files: [] };
                try {
                    if (!shot) throw new Error('Shot is no longer in the Library.');
                    if (!shot.editable) throw new Error('Shot is already queued.');
                    if (shot.ingestState === 'changes-pending') throw new Error('Commit or Revert changes before Export.');
                    const source = parseLibraryAssetName(shot.relativePath);
                    if (!source || source.id !== id || source.role !== 'source') throw new Error('Source unavailable.');
                    const current = await readLibraryMetadata(library, id);
                    if (!shot.organization || JSON.stringify(ingestAttributes(current.metadata)) !== JSON.stringify(ingestAttributes(shot.organization))) throw new Error('Library metadata changed. Refresh and review Export again.');
                    capture.extension = source.extension;
                    const plan = this.formatter.clip(current.metadata, source.extension);
                    capture.plan = plan;
                    for (const [name, output] of [[shot.relativePath, plan.source], [libraryAssetName(id, 'proxy', 'mov'), plan.proxy]]) {
                        const from = join(library.path, name), to = exportPath(destination.path, output);
                        const sourceIdentity = await exportFileIdentity(from, library);
                        if (!sourceIdentity && name === shot.relativePath) throw new Error('Source unavailable.');
                        if (!sourceIdentity) capture.waiting = true;
                        else if (name !== shot.relativePath && !Number(sourceIdentity.split(':')[2])) throw new Error('Library proxy is empty.');
                        const targetIdentity = full ? await exportFileIdentity(to, undefined, destination) : null;
                        if (full) this.protectOriginal(to, targetIdentity, sourceIdentity ?? '');
                        capture.files.push({ from, to, sourceIdentity: sourceIdentity ?? '', targetIdentity, bytes: sourceIdentity ? Number(sourceIdentity.split(':')[2]) : 0 });
                    }
                    const [sourceFile, proxyFile] = capture.files;
                    const stem = basename(plan.source, extname(plan.source));
                    const name = 'Media/Subtitles/' + stem + '.srt';
                    const to = exportPath(destination.path, name);
                    const from = join(library.path, libraryAssetName(id, 'transcript', 'json'));
                    const result = await libraryFileIdentity(from);
                    const target = full ? await exportFileIdentity(to, undefined, destination) : null;
                    if (target && !sourceFile.targetIdentity) throw new Error('An export transcript already exists without its source. Choose another destination.');
                    if (shot.mediaReadiness?.state === 'unavailable') throw new Error(shot.mediaReadiness.detail ?? 'Library result unavailable.');
                    if (target) this.protectOriginal(to, target, await exportFileIdentity(from, library) ?? '');
                    capture.subtitle = { name, to, from, source: result, target };
                    // The full Library transcript is copied unchanged beside the curated digest.
                    const transcriptName = names.transcripts + '/' + stem + '.json';
                    const transcriptTo = exportPath(destination.path, transcriptName);
                    const transcriptTarget = await exportFileIdentity(transcriptTo, undefined, destination);
                    if (full && transcriptTarget && !sourceFile.targetIdentity) throw new Error('An export transcript already exists without its source. Choose another destination.');
                    if (transcriptTarget) this.protectOriginal(transcriptTo, transcriptTarget, await exportFileIdentity(from, library) ?? '');
                    capture.transcript = { name: transcriptName, to: transcriptTo, target: transcriptTarget };
                    // Frame images are extracted from the proxy during Export. The thumbnail is copied as chosen.
                    capture.frames = await inspectExportFrames(destination.path, context, id, destination);
                    if (full && Object.keys(capture.frames.files).length && !sourceFile.targetIdentity) throw new Error('Exported frames already exist without their source. Choose another destination.');
                    const thumbnail = join(library.path, libraryAssetName(id, 'thumb', 'jpg'));
                    capture.thumbnail = { from: thumbnail, identity: await libraryFileIdentity(thumbnail) };
                    const insights = proxyFile.sourceIdentity ? await completedInsights(library, id) : undefined;
                    capture.insights = { from: join(library.path, id + '.insights.json'), identity: insights?.identity };
                    if (!result || !insights) {
                        capture.waiting = true;
                        // An old or partial transcript can be replaced by the accepted Analysis job.
                        capture.subtitle.source = null;
                    }
                    if ((proxyFile.sourceIdentity && !shot.libraryProxyReady) ||
                        (result && shot.transcriptState !== 'speech' && shot.transcriptState !== 'empty'))
                        await this.catalogue.observeExportResults(library, id, proxyFile.sourceIdentity || null, result);
                    if (full) await this.checkExportOwner(id, sourceFile, proxyFile, destination);
                } catch (error) { capture.issue = error instanceof Error ? error.message : String(error); }
                captures.push(capture);
            }
            await this.locations(library, destination);
            if (generation !== this.queue.workRevision) throw new Error('Work was stopped. Review Export again.');
            const view: SyncReview = { token: randomUUID(), destinationPath: destination.path, format: this.formatter.id, contents, clips: captures.map(c => ({
                id: c.id, filename: c.filename, bytes: full ? c.files.reduce((sum, file) => sum + file.bytes, 0) : 0,
                mode: (full ? c.files.some(file => file.targetIdentity) : !!c.transcript?.target || Object.keys(c.frames?.files ?? {}).length > 0) ? 'replace' : 'new',
                issue: c.issue, waiting: c.waiting, outputFilename: full ? c.plan?.source : undefined,
            })) };
            this.reviews.set(view.token, { view, contents, context, library, destination, captures, directories, generation, created: Date.now() });
            return structuredClone(view);
        } finally { this.busy = false; }
    }
    private async validate(capture: Capture, library: LibraryLocation, destination: LibraryLocation, context: ContextRoot) {
        if (!capture.plan) throw new Error('Review Export again.');
        const insights = capture.insights;
        if (!insights || insights.identity && await libraryFileIdentity(insights.from) !== insights.identity)
            throw new Error('Insights changed after review. Review Export again.');
        const { subtitle, transcript } = capture;
        if (!subtitle || !transcript || subtitle.source && await libraryFileIdentity(subtitle.from) !== subtitle.source ||
            await exportFileIdentity(subtitle.to, undefined, destination) !== subtitle.target ||
            await exportFileIdentity(transcript.to, undefined, destination) !== transcript.target) throw new Error('Transcript changed after review. Review Export again.');
        if (!capture.frames || !capture.thumbnail || await libraryFileIdentity(capture.thumbnail.from) !== capture.thumbnail.identity)
            throw new Error('Thumbnail changed after review. Review Export again.');
        await checkExportFrames(destination.path, context, capture.id, capture.frames, destination);
        for (const file of capture.files) {
            if (file.sourceIdentity) checkReviewedMedia(file.from, file.sourceIdentity, await exportFileIdentity(file.from, library));
            const target = await exportFileIdentity(file.to, undefined, destination);
            this.protectOriginal(file.to, target, file.sourceIdentity);
            if (target !== file.targetIdentity) throw new Error('Destination files changed. Review Export again to approve replacement.');
        }
    }
    // Share one bounded poll across all waiting clips. Validate the mounted
    // Library once per batch, including after a disconnect or configuration change.
    private waiting = new Set<{
        location: LibraryLocation; check: () => Promise<void>; fail: (error: unknown) => void;
    }>();
    private poll?: ReturnType<typeof setTimeout>;
    private polling = false;
    private pollWaiting() {
        if (this.poll || this.polling || !this.waiting.size) return;
        this.poll = setTimeout(async () => {
            this.poll = undefined; this.polling = true;
            try {
                const remaining = [...this.waiting];
                const location = await this.libraryLocation();
                await Promise.all(Array.from({ length: Math.min(4, remaining.length) }, async () => {
                    for (let job = remaining.pop(); job; job = remaining.pop()) {
                        if (!this.waiting.has(job) || !sameLocation(job.location, location)) continue;
                        try { await job.check(); } catch (error) {
                            if (isTransientStorageFailure(error)) continue;
                            // A temporary outage leaves a submitted export waiting.
                            try { await this.catalogue.processing.validate(location); } catch { continue; }
                            job.fail(error);
                        }
                    }
                }));
            } catch { /* The configured Library is offline. */ }
            finally { this.polling = false; this.pollWaiting(); }
        }, 2000);
        this.poll.unref();
    }

    private async waitForMedia(capture: Capture, library: LibraryLocation) {
        const token = randomUUID();
        const store = this.catalogue.processing;
        const waitingForProxy = !capture.files[1].sourceIdentity;
        if (waitingForProxy) await store.change(library, capture.id, 'request', token);
        let ready = false, renewed = Date.now(), proxyRecordRead = 0;
        let failure: unknown;
        let renewal: Promise<boolean> | undefined;
        const wake = () => {
            this.waiting.delete(job);
            ready = true; this.queue.backgroundChanged();
        };
        const job = {
            location: library,
            check: async () => {
                const proxy = capture.files[1];
                const subtitle = capture.subtitle!;
                const identity = await exportFileIdentity(proxy.from, library);
                // Only a failure recorded in the Library ends the wait. Queued, running and requeued work has no
                // error, and an unreachable Library never gets this far. The job is failed here rather than by
                // throwing, because the recorded reason can read like a storage outage.
                let analysis: Awaited<ReturnType<typeof readProcessing>>;
                if (identity) {
                    analysis = await readProcessing(library, capture.id, 'analysis');
                    if (analysis?.error) return job.fail(new Error('Analysis failed: ' + analysis.error));
                } else if (Date.now() - proxyRecordRead > 10000) {
                    proxyRecordRead = Date.now();
                    const record = await readProcessing(library, capture.id, 'proxy');
                    if (record?.error) return job.fail(new Error('Proxy failed: ' + record.error));
                }
                const insights = analysis ? await completedInsights(library, capture.id, analysis) : undefined;
                // Only pin a transcript sampled after Analysis has published its completion record.
                const result = await libraryFileIdentity(subtitle.from);
                if (!this.waiting.has(job)) return;
                if (proxy.sourceIdentity) checkReviewedMedia(proxy.from, proxy.sourceIdentity, identity);
                if (identity && !Number(identity.split(':')[2])) throw new Error('Library proxy is empty.');
                if (subtitle.source && subtitle.source !== result) throw new Error('Transcript changed after review.');
                if (!insights && (identity && !proxy.sourceIdentity || result && !subtitle.source)) {
                    await this.catalogue.observeExportResults(library, capture.id, identity, result);
                    if (!this.waiting.has(job)) return;
                }
                if (identity && !proxy.sourceIdentity) {
                    proxy.sourceIdentity = identity;
                    proxy.bytes = Number(identity.split(':')[2]);
                }
                if (insights && result) {
                    await this.catalogue.observeExportResults(library, capture.id, identity, result, insights.identity);
                    if (!this.waiting.has(job)) return;
                    subtitle.source = result;
                    capture.insights!.identity = insights.identity;
                    wake();
                } else if (!identity && waitingForProxy && Date.now() - renewed > 20000) {
                    renewed = Date.now();
                    // A missed request lease leaves the submitted Export waiting for the proxy.
                    renewal = store.change(library, capture.id, 'request', token).catch(() => false);
                    await renewal;
                }
            },
            fail: (error: unknown) => { if (this.waiting.has(job)) { failure = error; wake(); } },
        };
        this.waiting.add(job); this.pollWaiting();
        return {
            ready: () => ready,
            validate: () => { if (failure) throw failure; },
            finished: async () => {
                this.waiting.delete(job);
                if (!this.waiting.size) { clearTimeout(this.poll); this.poll = undefined; }
                await renewal?.catch(() => undefined);
                // A disconnected exporter's request lease also expires by itself.
                if (waitingForProxy) await store.change(library, capture.id, 'withdraw', token).catch(() => undefined);
            },
        };
    }
    async submit(token: string, ids: string[], chosen?: DigestPrimary) {
        if (this.busy) throw new Error('Wait for the current Export review.');
        this.busy = true;
        const waits = new Map<string, Awaited<ReturnType<LibrarySync['waitForMedia']>>>();
        let abandonSession: (() => Promise<void>) | undefined;
        try {
            this.expire();
            const review = this.reviews.get(token);
            if (!review || review.generation !== this.queue.workRevision) throw new Error('Review Export again.');
            const captures = ids.map(id => review.captures.find(c => c.id === id));
            if (!ids.length || new Set(ids).size !== ids.length || captures.some(c => !c || c.issue)) throw new Error('Exclude unavailable shots before Export.');
            await this.locations(review.library, review.destination);
            const directories = { ...review.directories };
            const full = review.contents === 'full';
            await checkExportDirectories(review.destination.path, review.context, directories, false, undefined, false, full);
            const collection = await this.catalogue.snapshot();
            for (const capture of captures as Capture[]) {
                const shot = collection.shots.find(s => s.id === capture.id);
                if (!shot?.editable || shot.ingestState === 'changes-pending') throw new Error('Shots changed. Commit or Revert, then review Export again.');
                await this.validate(capture, review.library, review.destination, review.context);
            }
            // Re-read drafts after filesystem awaits. A save racing the subsequent
            // synchronous lock is rejected by the organization's own lock guard.
            const latest = await this.catalogue.snapshot();
            if (captures.some(c => { const shot = latest.shots.find(s => s.id === c!.id); return !shot?.editable || shot.ingestState === 'changes-pending'; })) throw new Error('Shots changed. Commit or Revert, then review Export again.');
            if (review.generation !== this.queue.workRevision) throw new Error('Work was stopped. Review Export again.');
            // The export's primary Brand, Series and Production, and the links that give their parents.
            const vocabulary = await this.catalogue.vocabulary();
            const known = (field: 'brand' | 'series' | 'production', name: string | null) => {
                if (name !== null && !vocabulary[field].includes(name)) throw new Error(`${name} is no longer a ${field === 'brand' ? 'Brand' : field === 'series' ? 'Series' : 'Production'}. Choose again.`);
                return name;
            };
            const primary: DigestPrimary = chosen
                ? { brand: known('brand', chosen.brand), series: known('series', chosen.series), production: known('production', chosen.production) }
                : suggestPrimary(captures.map(c => { const shot = latest.shots.find(s => s.id === c!.id); return { attributes: shot?.organization, seconds: shot?.durationSeconds }; }), vocabulary.links);
            // Without any Brand to choose, the digest warns instead.
            if (!primary.brand && vocabulary.brand.length) throw new Error('Choose the Brand this export is for.');
            const hierarchy: DigestHierarchy = { primary, links: vocabulary.links ?? emptyLinks(), contextRoot: review.context };
            const storageWait = await this.configuredStorageWait();
            // One export session shares its time and its notices about reviewed clips left out.
            const exportedAt = new Date().toISOString();
            const skipped = review.captures.filter(capture => !ids.includes(capture.id))
                .map(capture => `Skipped ${capture.filename} (${capture.id.slice(0, 8)}): ${capture.issue ?? 'Excluded from this export.'}`);
            const guard = async (signal?: AbortSignal) => {
                await this.locations(review.library, review.destination, signal, storageWait);
                await checkExportDirectories(review.destination.path, review.context, directories, false, undefined, false, full);
            };
            // The check beside each file written. When a folder looks different, the full check waits for storage
            // to come back, or says what changed.
            const quickGuard = async (signal?: AbortSignal) => {
                if (!await this.sameFolders(review.library, review.destination)) return guard(signal);
                await checkExportDirectories(review.destination.path, review.context, directories, false, undefined, false, full);
            };
            const names = contextFiles(review.context);
            // Files this submission found or wrote in the export folder. Checking each once keeps the work per clip
            // the same however many clips the export holds.
            const present = new Set<string>();
            const isPresent = async (name: string) => {
                if (present.has(name)) return true;
                if (!await exportFilePresent(review.destination.path, name)) return false;
                present.add(name); return true;
            };
            let session: PublishedDigest | undefined;
            // The digest in the folder now. The session's copy is used only while digest.json is still the file it
            // published. The caller owns the result: it is read from the folder again unless it is published.
            const openDigest = async (): Promise<PublishedDigest> => {
                const current = session; session = undefined;
                if (current?.identity && await exportFileIdentity(exportPath(review.destination.path, names.digest), undefined, review.destination) === current.identity) return current;
                present.clear();
                const { identity, content } = await readExportDocument(review.destination.path, names.digest, review.destination);
                const read = await readDigest(content, async name => (await readExportDocument(review.destination.path, name, review.destination, transcriptSizeLimit)).content);
                return { identity, digest: read.digest, files: new Set(read.files), notices: read.missing };
            };
            // Take files first and digest.json last, so it never lists a file that is not there. Then the take files that
            // only the previous digest listed are removed. One that cannot be removed is harmless, so it never fails a clip.
            // exported is the clip this write adds.
            const publishDigest = async (previous: PublishedDigest, next: Digest, signal: AbortSignal, exported?: string) => {
                const record = exported ? { ...exportSession, notExported: exportSession.notExported.filter(({ clip }) => clip !== exported) } : exportSession;
                const digest = recordSession(next, previous.digest?.export, record, this.liveSessions, exported);
                const documents = digestDocuments(digest, review.context), files = new Set(documents.takes.map(take => take.name));
                const write = () => quickGuard(signal);
                for (const take of documents.takes) {
                    if (previous.files.has(take.name)) continue;
                    // A name comes from the contents, so a file left by an interrupted export is simply replaced by itself.
                    const target = await exportFileIdentity(exportPath(review.destination.path, take.name), undefined, review.destination);
                    await publishExportFile(review.destination.path, take.name, take.content, target, signal, write, review.destination);
                }
                const identity = await publishExportFile(review.destination.path, names.digest, documents.content, previous.identity, signal, write, review.destination);
                const first = !sweptTakes; sweptTakes = true;
                try {
                    const unused = [...previous.files].filter(name => !files.has(name));
                    if (first) unused.push(...await unlistedTakeFiles(review.destination.path, review.context, new Set([...files, ...unused])));
                    for (const name of unused) await removeExportFileIfPresent(review.destination.path, name, write, review.destination);
                } catch { /* Left for a later export to remove. */ }
                exportSession = record;
                session = { identity, digest, files, notices: previous.notices };
            };
            let sweptTakes = false;
            // What the digest says about this session. The digest gets it before the first clip, so a folder that already
            // holds a finished export stops looking finished, and once more when every clip is done with.
            let exportSession: DigestSession = { startedAt: exportedAt, endedAt: null, status: 'running', selected: captures.length, exported: 0,
                notExported: (captures as Capture[]).map(({ id, filename }) => ({ clip: id, originalFilename: filename })) };
            const tried = new Set<string>(), unsettled = new Set(ids);
            const writeSession = async (signal: AbortSignal) => {
                await guard(signal);
                await this.digestTurn(review.destination.path, async () => {
                    const existing = await openDigest();
                    if (existing.digest && digestContents(existing.digest) !== review.contents) throw new Error(contentsMismatch(review.contents));
                    if (!full && (await readExportDocument(review.destination.path, exportMetadataFilename, review.destination)).content !== undefined) throw new Error(contentsMismatch('context', 'resolve-csv'));
                    await publishDigest(existing, restateDigest(existing.digest, exportedAt, [...existing.notices, ...skipped], failures, review.contents, hierarchy), signal);
                });
            };
            const endSession = async () => {
                const status = ids.every(id => tried.has(id)) ? 'finished' : 'cancelled';
                exportSession = { ...exportSession, status, endedAt: new Date().toISOString() };
                // Stop and Quit wait for this, so a stopped session gets less time. If it cannot be written, the digest
                // still says running, which never reads as finished.
                try { await writeSession(AbortSignal.timeout(status === 'finished' ? 60000 : 10000)); } catch { /* As above. */ }
                finally { this.liveSessions.delete(exportedAt); }
            };
            // The queue calls this once for each clip, whether it was exported, failed, cancelled or dropped.
            const settle = async (id: string) => {
                await waits.get(id)?.finished();
                if (unsettled.delete(id) && !unsettled.size) await endSession();
            };
            // Clips this session could not export. Each later digest write in the session lists them too.
            const failures: DigestFailure[] = [];
            // Note a failed clip in the digest so an agent knows it is missing. The digest is only written
            // after the same checks as a successful clip, and a failure to note it leaves the original error.
            const noteFailure = async (capture: Capture, error: unknown) => {
                const failure = { clip: capture.id, originalFilename: capture.filename, error: error instanceof Error ? error.message : String(error) };
                failures.push(failure);
                try {
                    const signal = AbortSignal.timeout(60000);
                    await guard(signal);
                    await this.digestTurn(review.destination.path, async () => {
                        const existing = await openDigest();
                        if (!full && existing.identity === null && (await readExportDocument(review.destination.path, exportMetadataFilename, review.destination)).content !== undefined) return;
                        const digest = recordFailure(existing.digest, failure, exportedAt, failures, review.contents, hierarchy);
                        if (digest) await publishDigest(existing, digest, signal);
                    });
                } catch { /* The failure itself is reported by the queue. */ }
            };
            for (const capture of captures as Capture[]) {
                if (capture.waiting) waits.set(capture.id, await this.waitForMedia(capture, review.library));
            }
            // Last, so that a submission refused above leaves the folder as it was.
            this.liveSessions.add(exportedAt); abandonSession = endSession;
            const starting = AbortSignal.timeout(Math.max(60000, storageWait * 1000 + 30000));
            await guard(starting);
            await checkExportDirectories(review.destination.path, review.context, directories, true, () => quickGuard(starting), false, full);
            await writeSession(starting);
            if (review.generation !== this.queue.workRevision) throw new Error('Work was stopped. Review Export again.');
            const afterWait = await this.catalogue.snapshot();
            if (captures.some(c => { const shot = afterWait.shots.find(s => s.id === c!.id); return !shot?.editable || shot.ingestState === 'changes-pending'; })) throw new Error('Shots changed. Review Export again.');
            const result = this.queue.enqueueLibrary((captures as Capture[]).map(capture => ({ id: capture.id, filename: capture.filename, kind: 'sync',
                ready: waits.get(capture.id)?.ready, finished: () => settle(capture.id),
                execute: async (transferSignal, progress) => { try {
                    await this.locations(review.library, review.destination, transferSignal, storageWait);
                    return await withSourceInUse(review.library, capture.id, basename(capture.files[0].from), transferSignal, async signal => {
                        await checkExportDirectories(review.destination.path, review.context, directories, true, () => quickGuard(signal), false, full);
                        waits.get(capture.id)?.validate();
                        await this.validate(capture, review.library, review.destination, review.context);
                        // Read the latest document when this serial Export job starts,
                        // including rows written by earlier submissions to this folder.
                        const document = await readExportDocument(review.destination.path, exportMetadataFilename, review.destination);
                        // Read now so an unreadable digest stops the clip before its media is copied, and kept for the merge below.
                        session = await openDigest();
                        if (!full && document.content !== undefined) throw new Error(contentsMismatch('context', 'resolve-csv'));
                        const insights = await completedInsights(review.library, capture.id);
                        if (!insights || insights.identity !== capture.insights!.identity) throw new Error('Analysis changed. Review Export again.');
                        // One image per visual description. Progress gives copying media and frame images most of the bar,
                        // each step reporting as it goes, and leaves the last few percent for the files written after them.
                        const visual = visualSpans(insights.report.visual?.result?.frames ?? [], insights.report.durationMs);
                        const mediaEnd = !full ? 2 : visual.length ? 75 : 95, framesEnd = 95;
                        progress(1);
                        const { metadata } = await readLibraryMetadata(review.library, capture.id);
                        const plan = this.formatter.clip(metadata, capture.extension!);
                        if (plan.source !== capture.plan!.source || plan.proxy !== capture.plan!.proxy)
                            throw new Error('Export filenames changed. Review Export again.');
                        const subtitle = capture.subtitle!, transcriptCopy = capture.transcript!;
                        const asset = await readLibraryAsset(review.library, capture.id, 'transcript', 'json', transcriptSizeLimit);
                        if (asset.identity !== subtitle.source) throw new Error('Transcript changed after review.');
                        const transcript = JSON.parse(asset.bytes.toString('utf8'));
                        const cues = validateTranscript(transcript, capture.id);
                        let srt: string | undefined, timing: SourceTiming | undefined;
                        // Subtitles need the source timing. Without speech, unknown timing only leaves the digest's timecode empty.
                        // Audio-only media has no picture or timecode, so its black-video proxy gives the timing.
                        try { timing = await inspectProxySource(capture.files[metadata.mediaKind === 'audio' ? 1 : 0].from, signal); }
                        catch (error) { signal.throwIfAborted(); if (cues.length) throw error; }
                        // Resolve reads an audio file's own timecode, so the CSV leaves Start TC and End TC to it.
                        // A Context export has no CSV and no subtitles, so it needs neither.
                        const mediaFields = !full || metadata.mediaKind === 'audio' ? {} : await this.formatter.mediaFields?.(capture.files[0].from, signal, timing);
                        if (full && timing && !timing.unresolvedTimecode) srt = formatTranscript(cues, timing.timecode, timing.timecodeRate);
                        let embedded: Awaited<ReturnType<typeof readEmbeddedSnapshot>> | null = null;
                        try { embedded = await readEmbeddedSnapshot(review.library, capture.id); }
                        catch { signal.throwIfAborted(); }
                        // An audio file's subtitles follow the recorder's time reference, which Resolve shows as its timecode.
                        const reference = metadata.mediaKind === 'audio' && embedded ? audioTimeReferenceMs(embedded) : null;
                        if (full && reference !== null) srt = formatTranscriptFrom(cues, reference);
                        if (cues.length && !srt && subtitle.target)
                            throw new Error('Destination contains a transcript for this shot. Choose another destination.');
                        if (srt) await checkExportDirectories(review.destination.path, review.context, directories, true, () => quickGuard(signal), true);
                        const writeGuard = () => quickGuard(signal);
                        const total = capture.files.reduce((sum, file) => sum + file.bytes, 0) || 1;
                        let completed = 0;
                        for (const file of full ? capture.files : []) {
                            signal.throwIfAborted(); await quickGuard(signal);
                            checkReviewedMedia(file.from, file.sourceIdentity, await exportFileIdentity(file.from, review.library));
                            if (await exportFileIdentity(file.to, undefined, review.destination) !== file.targetIdentity) throw new Error('Destination files changed. Review Export again to approve replacement.');
                            this.protectOriginal(file.to, file.targetIdentity, file.sourceIdentity);
                            if (!file.transferred) {
                                await this.transfer(file.from, file.to, signal, percent => progress((completed + file.bytes * percent / 100) / total * mediaEnd));
                                await quickGuard();
                                file.targetIdentity = await exportFileIdentity(file.to, undefined, review.destination);
                                file.transferred = true;
                            }
                            completed += file.bytes;
                        }
                        transcriptCopy.target = await publishExportFile(review.destination.path, transcriptCopy.name, asset.bytes, transcriptCopy.target, signal, writeGuard, review.destination);
                        if (srt) subtitle.target = await publishExportFile(review.destination.path, subtitle.name, srt, subtitle.target, signal, writeGuard, review.destination);
                        const warnings: string[] = [];
                        // Frame images come from the reviewed proxy at the analysed frames, plus the chosen thumbnail.
                        // An image already exported from this proxy at this time is kept, so only new or changed frames are extracted.
                        const frames = capture.frames!, proxy = capture.files[1];
                        await checkExportFrames(review.destination.path, review.context, capture.id, frames, review.destination, writeGuard);
                        const frameTimes = [...new Set(visual.map(span => span.frameMs))].sort((a, b) => a - b);
                        const frameProgress = (fraction: number) => progress(mediaEnd + (framesEnd - mediaEnd) * fraction);
                        const kept = new Set<number>();
                        for (const [index, timeMs] of frameTimes.entries()) {
                            const name = frameImageName(review.context, capture.id, timeMs), identity = frames.files[name];
                            if (identity) {
                                try {
                                    const head = await readExportFileHead(review.destination.path, name, identity, frameKeyBytes, review.destination);
                                    if (frameKeyOf(head) === exportFrameKey(proxy.sourceIdentity, timeMs)) kept.add(timeMs);
                                } catch { signal.throwIfAborted(); }
                            }
                            if (index % 10 === 9) frameProgress(0.05 * (index + 1) / frameTimes.length);
                        }
                        const needed = frameTimes.filter(timeMs => !kept.has(timeMs));
                        let images = new Map<number, Buffer>();
                        if (needed.length) {
                            frameProgress(0.05);
                            try {
                                const source = await inspectProxySource(proxy.from, signal);
                                const timing = Number.isFinite(source.pictureStart) && source.durationSeconds > 0 ? source : await packetPictureInterval(proxy.from, signal);
                                const extracted = await exportFrameImages(proxy.from, needed, timing.pictureStart, signal, { durationSeconds: timing.durationSeconds, proxyBytes: proxy.bytes,
                                    progress: (done, total) => frameProgress(0.05 + 0.7 * done / total) });
                                images = extracted.images;
                                if (extracted.missing.length) warnings.push(`${extracted.missing.length} frame ${extracted.missing.length === 1 ? 'image was' : 'images were'} not exported because the proxy has no picture there.`);
                            } catch (error) {
                                signal.throwIfAborted(); images.clear();
                                warnings.push(`${needed.length} frame ${needed.length === 1 ? 'image was' : 'images were'} not exported: ${error instanceof Error ? error.message : String(error)}`);
                            }
                            checkReviewedMedia(proxy.from, proxy.sourceIdentity, await exportFileIdentity(proxy.from, review.library));
                        }
                        const written = new Set<string>();
                        for (const timeMs of kept) written.add(frameImageName(review.context, capture.id, timeMs));
                        let count = 0;
                        for (const [timeMs, bytes] of images) {
                            const name = frameImageName(review.context, capture.id, timeMs);
                            frames.files[name] = (await publishExportFile(review.destination.path, name, withFrameKey(bytes, exportFrameKey(proxy.sourceIdentity, timeMs)), frames.files[name] ?? null, signal, writeGuard, review.destination))!;
                            written.add(name);
                            count++;
                            frameProgress(0.75 + 0.25 * count / images.size);
                        }
                        for (const span of visual) span.frame = images.has(span.frameMs) || kept.has(span.frameMs) ? frameImageName(review.context, capture.id, span.frameMs) : null;
                        progress(framesEnd);
                        let thumbnail: string | null = null;
                        if (capture.thumbnail!.identity) {
                            const asset = await readLibraryAsset(review.library, capture.id, 'thumb', 'jpg', 4 * 1024 * 1024);
                            if (asset.identity !== capture.thumbnail!.identity) throw new Error('Thumbnail changed after review. Review Export again.');
                            thumbnail = frameImageName(review.context, capture.id, 'thumb');
                            frames.files[thumbnail] = (await publishExportFile(review.destination.path, thumbnail, asset.bytes, frames.files[thumbnail] ?? null, signal, writeGuard, review.destination))!;
                            written.add(thumbnail);
                        } else warnings.push('The Library has no thumbnail for this clip.');
                        // Re-export replaces the clip's frames, so images for descriptions that no longer exist are removed.
                        for (const [name, identity] of Object.entries(frames.files)) {
                            if (written.has(name)) continue;
                            await removeExportFile(review.destination.path, name, identity, writeGuard, review.destination);
                            delete frames.files[name];
                        }
                        const streams = embedded ? audioStreams(embedded, insights.report.audioTracks?.filter(track => track.transcribed).map(track => track.stream) ?? (insights.report.audio ? [insights.report.audio.stream] : [])) : null;
                        if (!timing) warnings.push('Start timecode is unknown because the exported source could not be inspected.');
                        else if (timing.unresolvedTimecode) warnings.push('Start timecode is unknown because the source declares timecode that could not be resolved.');
                        if (full && cues.length && !srt) warnings.push('No subtitle file was written because the start timecode is unknown.');
                        if (!streams) warnings.push('Audio stream details are unknown because the Library has no readable embedded metadata snapshot for this clip.');
                        const clip = digestClip({ metadata, insights: insights.report, timing, streams, exportedAt, warnings,
                            paths: { media: full ? plan.source : null, proxy: full ? plan.proxy : null, subtitles: srt ? subtitle.name : null, transcript: transcriptCopy.name, thumbnail,
                                visual: visual.length ? contextFiles(review.context).visual(capture.id) : null } });
                        // The clip's spans live beside the digest, so the digest stays a short first read. A clip without spans has no file.
                        const visualName = contextFiles(review.context).visual(capture.id);
                        const visualTarget = await exportFileIdentity(exportPath(review.destination.path, visualName), undefined, review.destination);
                        if (visual.length) await publishExportFile(review.destination.path, visualName, visualDocument(capture.id, clip, visual), visualTarget, signal, writeGuard, review.destination);
                        else if (visualTarget) await removeExportFile(review.destination.path, visualName, visualTarget, writeGuard, review.destination);
                        const lines = dialogueLines(transcript, capture.id);
                        // Other angles of a take are read from the transcripts already in this export folder.
                        const exportedLines = async (id: string, entry: DigestClip) => {
                            if (typeof entry.paths.transcript !== 'string') return null;
                            try {
                                const copy = await readExportDocument(review.destination.path, entry.paths.transcript, review.destination, transcriptSizeLimit);
                                return copy.content === undefined ? null : dialogueLines(JSON.parse(copy.content), id);
                            } catch { signal.throwIfAborted(); return null; }
                        };
                        const content = await this.digestTurn(review.destination.path, async () => {
                            const existing = await openDigest();
                            const merged = await mergeDigest(existing.digest, capture.id, clip, { lines }, exportedAt, [...existing.notices, ...skipped], {
                                present: isPresent, readLines: exportedLines,
                                frameFiles: async id => { try { return await exportFrameNames(review.destination.path, review.context, id); } catch { signal.throwIfAborted(); return null; } },
                                dropClip: async id => {
                                    // Only the files this app writes for a clip, at their exact paths.
                                    for (const name of [`${contextFiles(review.context).transcripts}/${id}.json`, contextFiles(review.context).visual(id), `Media/Proxy/${id}.mov`, `Media/Subtitles/${id}.srt`])
                                        await removeExportFileIfPresent(review.destination.path, name, writeGuard, review.destination);
                                    await removeExportFrames(review.destination.path, review.context, id, writeGuard, review.destination);
                                },
                            }, review.contents, failures, hierarchy);
                            // The CSV keeps other rows, except those of clips the digest dropped.
                            const droppedNames = merged.dropped.flatMap(clip => clip.media ? [basename(clip.media)] : []);
                            const content = !full ? '' : this.formatter.manifest([{ ...plan, fields: { ...plan.fields, ...mediaFields } }], review.destination.path, document.content, droppedNames);
                            // Spans an older digest kept in its takes move to their clips' files before the digest stops listing them.
                            for (const file of merged.visual) {
                                const target = await exportFileIdentity(exportPath(review.destination.path, file.name), undefined, review.destination);
                                await publishExportFile(review.destination.path, file.name, file.content, target, signal, writeGuard, review.destination);
                            }
                            // Publish the digest and the row only after this clip's media has succeeded, once the volumes, the
                            // folders and everything reviewed are confirmed again.
                            await guard(signal);
                            await this.validate(capture, review.library, review.destination, review.context);
                            await publishDigest(existing, merged.digest, signal, capture.id);
                            return content;
                        });
                        if (full) await publishExportFile(review.destination.path, exportMetadataFilename,
                            content, document.identity, signal, writeGuard, review.destination);
                        tried.add(capture.id);
                    });
                } catch (error) {
                    if (!transferSignal.aborted) { tried.add(capture.id); await noteFailure(capture, error); }
                    throw error;
                } },
            })), token);
            this.reviews.delete(token);
            if (waits.size) void this.catalogue.refresh(true).catch(() => undefined);
            return result;
        } catch (error) {
            await Promise.all([...waits.values()].map(wait => wait.finished()));
            await abandonSession?.();
            throw error;
        } finally { this.busy = false; }
    }
}
