import { execFile, spawn } from 'node:child_process';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, mkdtemp, open, unlink, rmdir, statfs } from 'node:fs/promises';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import script from './processingRecord.pl?raw';
import type { VideoShot } from '../shared/shots';
import type { ProcessingKind, WorkerTask } from '../shared/library';
import { AppError } from '../shared/errors';
import { readLibraryAsset, readLibraryMetadata, type LibraryLocation } from './library';
import type { TranscriptAnalyzer } from './transcriptAnalysis';
import { analyzeShot, proxyIdentity, type Insights } from './shotAnalysis';
import { createAnalysisScratch, clearAnalysisScratch } from './analysisScratch';
import { transcriptSizeLimit, validateTranscript, type TranscriptResult, type WhisperXWorker } from './transcript';
import { encodeProxy, minimumFreeBytes } from './proxies';
import { closeReadOnly } from './fileHandles';

const execute = promisify(execFile);
const recordTimeoutMs = 10_000;
export const leaseMs = 90_000;
type Operation = 'queue' | 'request' | 'withdraw' | 'claim' | 'renew' | 'release' | 'fail' | 'publish' | 'checkpoint' | 'merge-tags' | 'finish-analysis' | 'retry';
export interface ProcessingRecord { version: 1; queuedAt?: number; recipe?: string; inputIdentity?: string; completed?: boolean; hasInsights?: boolean; requests: Record<string, number>; claim?: { token: string; until: number; stage?: string; percent?: number }; error?: string }
const prefix = (id: string, kind: WorkerTask) => {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid processing shot.');
    return id + { proxy: '.processing', analysis: '.analyzing' }[kind];
};

// A busy shot lock can surface directly or as the cause of a failed renewal.
const lockBusy = (error: unknown): boolean => error instanceof AppError ? error.code === 'PROCESSING_LOCK_BUSY'
    : error instanceof Error && lockBusy(error.cause);

// Node can expose a signed inode while Perl's stat uses unsigned ino_t.
// SMB identifiers can use all 64 bits, so never pass them through Number.
const inodeKey = (dev: bigint, ino: bigint) => `${dev}:${BigInt.asUintN(64, ino)}`;
const fileKey = (file: BigIntStats) => inodeKey(file.dev, file.ino);
async function processingFileIdentity(path: string) {
    try {
        const file = await lstat(path, { bigint: true });
        if (!file.isFile()) throw new Error(`Library asset is not a regular file: ${path}`);
        return [fileKey(file), file.size, file.mtimeNs, file.ctimeNs].join(':');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
    }
}

function recordArgs(location: LibraryLocation, id: string, kind: WorkerTask, operation: string,
    token: string, duration: number, details: string[]) {
    const [dev, ino] = location.identity.split(':').map(BigInt);
    const storage = location.mount.endsWith(':smbfs') ? 'smb' : 'local';
    return ['-e', script, '--', storage, location.path, inodeKey(dev, ino), id, kind, operation, token, String(duration), ...details];
}

async function recordCommand(location: LibraryLocation, id: string, kind: WorkerTask, operation: Operation | 'read' | 'review-reset' | 'reset',
    token: string, duration: number, details: string[] = []) {
    const result = await execute('/usr/bin/perl', recordArgs(location, id, kind, operation, token, duration, details), { timeout: recordTimeoutMs, maxBuffer: 65537 }).catch(error => {
        const detail = String(error.stderr || '').trim();
        if (error.killed && error.signal === 'SIGTERM' && !error.code) {
            throw new AppError(`Library ${kind} record operation "${operation}" timed out after ${recordTimeoutMs / 1000}s.${detail ? ' ' + detail : ''}`,
                'PROCESSING_RECORD_TIMEOUT', 'unknown');
        }
        const message = detail || `Library ${kind} record operation "${operation}" failed (${error.code ?? error.signal ?? 'no exit status'}).`;
        if (error.code === 75) throw new AppError(message, 'SHOT_IN_USE', 'failed', 409);
        if (error.code === 76) throw new AppError(message, 'QUEUE_PUBLICATION_UNCONFIRMED');
        if (error.code === 77) throw new AppError(message, 'PROCESSING_LOCK_BUSY');
        throw new Error(message);
    });
    return result.stdout;
}

// Keep the original open for the duration of an active Library transfer. The
// helper releases its advisory lock on EOF even if the backend is terminated.
export async function withSourceInUse(location: LibraryLocation, id: string, source: string, signal: AbortSignal,
    operation: (signal: AbortSignal) => Promise<void>) {
    return withLibraryLock(location, id, source, signal, 'use-source', operation);
}

// Analysis record operations wait only briefly for this lock. Validate and stage before taking it.
export function withMetadataPublication<T>(location: LibraryLocation, id: string, signal: AbortSignal,
    operation: (signal: AbortSignal) => Promise<T>) {
    return withLibraryLock(location, id, '', signal, 'use-metadata', operation);
}

async function withLibraryLock<T>(location: LibraryLocation, id: string, source: string, signal: AbortSignal,
    lock: 'use-source' | 'use-metadata', operation: (signal: AbortSignal) => Promise<T>) {
    signal.throwIfAborted();
    const child = spawn('/usr/bin/perl', recordArgs(location, id, 'proxy', lock, randomUUID(), 0, ['', source]));
    const lost = new AbortController();
    let errors = '';
    child.stderr.on('data', data => { errors = (errors + data).slice(-2000); });
    const closed = new Promise<void>(resolve => child.once('close', () => {
        lost.abort(new Error(errors.trim() || 'Library transfer lock closed.'));
        resolve();
    }));
    child.once('error', error => lost.abort(error));
    const active = AbortSignal.any([signal, lost.signal]);
    const opening = AbortSignal.any([active, AbortSignal.timeout(10000)]);
    let acquired = false;
    try {
        try {
            await once(child.stdout, 'data', { signal: opening });
        } catch (error) {
            if (opening.aborted) throw opening.reason;
            throw error;
        }
        acquired = true;
        active.throwIfAborted();
        return await operation(active);
    } finally {
        if (acquired) child.stdin.end();
        else child.kill();
        await closed;
    }
}

export function reviewProcessingReset(location: LibraryLocation, id: string, source: string) {
    return recordCommand(location, id, 'proxy', 'review-reset', randomUUID(), 0, ['', source]);
}

export function clearProcessingResults(location: LibraryLocation, id: string, source: string, reviewed: string, kinds: readonly ProcessingKind[]) {
    return recordCommand(location, id, 'proxy', 'reset', randomUUID(), 0, [reviewed, source, ...kinds]);
}

export async function readProcessing(location: LibraryLocation, id: string, kind: WorkerTask = 'proxy'): Promise<ProcessingRecord | undefined> {
    const path = join(location.path, prefix(id, kind) + '.json');
    let raw: string;
    if (location.mount.endsWith(':smbfs')) {
        // Skip absent records cheaply. The uncached reader opens and validates
        // the file itself; an extra open handle can block a peer's rename.
        if (!await processingFileIdentity(path)) return;
        raw = await recordCommand(location, id, kind, 'read', randomUUID(), 0);
        if (raw === '') return;
    } else {
        const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
            .catch(error => { if (error.code !== 'ENOENT') throw error; });
        if (!handle) return;
        try {
            const stat = await handle.stat();
            if (!stat.isFile() || stat.size > 65536) throw new Error('Invalid processing record.');
            raw = await handle.readFile('utf8');
        } finally { await closeReadOnly(handle); }
    }
    const record = JSON.parse(raw);
    if (record?.version !== 1 || !record.requests || typeof record.requests !== 'object' || Array.isArray(record.requests))
        throw new Error('Invalid processing record.');
    return record;
}

// These extend or stage work under a claim or request other Macs already follow, so they are not announced.
const quietOperations: Operation[] = ['renew', 'checkpoint', 'request', 'withdraw'];

export class ProcessingStore {
    // Called after a write that other Macs should see, including one whose outcome is unknown.
    onChanged?: (location: LibraryLocation, id: string) => void;
    constructor(private inspect: () => Promise<LibraryLocation>, private duration = leaseMs, readonly kind: WorkerTask = 'proxy',
        private reportFailure?: (message: string, filename: string, id: string) => void) {}
    async validate(location: LibraryLocation) {
        const actual = await this.inspect();
        if (actual.path !== location.path || actual.mount !== location.mount || actual.identity !== location.identity)
            throw new Error('The processing Library changed.');
    }
    async change(location: LibraryLocation, id: string, operation: Operation, token: string, ...details: string[]) {
        await this.validate(location);
        let changed = true;
        try { return changed = await recordCommand(location, id, this.kind, operation, token, this.duration, details) === '1'; }
        finally { if (changed && !quietOperations.includes(operation)) this.onChanged?.(location, id); }
    }

    async process(location: LibraryLocation, shot: VideoShot, signal: AbortSignal, progress: (percent: number, stage?: string) => void,
        claimed: () => void, encode: typeof encodeProxy, analyzer?: TranscriptAnalyzer, whisperx?: WhisperXWorker) {
        const token = randomUUID();
        const source = join(location.path, shot.relativePath);
        const target = join(location.path, prefix(shot.id, this.kind) + '.' + token + '.partial');
        const sourceIdentity = await processingFileIdentity(source);
        let confirmedUntil = performance.now() + this.duration;
        if (!sourceIdentity || !await this.change(location, shot.id, 'claim', token, '', basename(source))) return false;
        const controller = new AbortController();
        const combined = AbortSignal.any([controller.signal, signal]);
        let scratch: string | undefined;
        let partialIdentity: string | undefined;
        let expectedBytes = 0;
        let percent = 0, stage = '';
        // A metadata Commit can hold the shot's lock. A busy helper changed nothing, so repeat a
        // token-checked operation while the claim is still confirmed. Never repeat a publish or a new claim.
        const whileClaimed = async (operation: () => Promise<boolean>, retryTimeout = false) => {
            for (let pause = 250; ; pause = Math.min(2000, pause * 2)) {
                try { return await operation(); }
                catch (error) {
                    const code = error instanceof AppError ? error.code : undefined;
                    if (!(code === 'PROCESSING_LOCK_BUSY' || retryTimeout && code === 'PROCESSING_RECORD_TIMEOUT') ||
                        performance.now() >= confirmedUntil) throw error;
                }
                combined.throwIfAborted();
                await delay(pause, undefined, { signal: combined }).catch(() => combined.throwIfAborted());
            }
        };
        const extendClaim = async () => {
            const started = performance.now();
            // A renewal that timed out has an unknown outcome, but repeating it only extends our own claim.
            const owned = await whileClaimed(() => this.change(location, shot.id, 'renew', token, String(percent), stage), true);
            if (!owned) throw new Error('Processing claim expired or changed owner.');
            confirmedUntil = started + this.duration;
        };
        let renewal: Promise<void> | undefined;
        const renew = () => renewal ??= extendClaim().catch(error => {
            const reason = error instanceof Error ? error.message : String(error);
            controller.abort(new Error('Could not renew the processing claim: ' + reason, { cause: error }));
        }).finally(() => { renewal = undefined; });
        const heartbeat = setInterval(() => {
            if (!combined.aborted && !renewal) void renew();
        }, Math.max(20, Math.floor(this.duration / 3)));
        try {
            claimed();
            combined.throwIfAborted();
            await this.validate(location);
            if (this.kind === 'analysis') {
                if (!analyzer || !whisperx) throw new Error('Analysis Worker unavailable.');
                const proxy = join(location.path, shot.id + '.proxy.mov');
                const identity = await proxyIdentity(proxy);
                scratch = await createAnalysisScratch();
                // Earlier outputs are only a checkpoint to resume from. Right after a Rebuild clears them,
                // another Mac's SMB cache can still list a file that is gone: start fresh instead of failing.
                const existing = async (role: 'insights' | 'transcript') => {
                    if (!await processingFileIdentity(join(location.path, shot.id + '.' + role + '.json'))) return;
                    try {
                        const asset = await readLibraryAsset(location, shot.id, role, 'json', transcriptSizeLimit);
                        return JSON.parse(asset.bytes.toString('utf8'));
                    } catch (error) {
                        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
                        throw error;
                    }
                };
                const previous: Insights | undefined = await existing('insights');
                let transcript: TranscriptResult | undefined;
                if (previous?.dialogue?.status === 'complete') {
                    transcript = await existing('transcript');
                    if (transcript) validateTranscript(transcript, shot.id);
                }
                const publish = async (role: 'insights' | 'transcript', result: Insights | TranscriptResult) => {
                    combined.throwIfAborted();
                    await this.validate(location);
                    const staged = target.slice(0, -'.partial'.length) + '.' + role + '.partial';
                    const file = await open(staged, 'wx', 0o600);
                    const owned = fileKey(await file.stat({bigint: true}));
                    let published = false;
                    try {
                        const bytes = Buffer.from(JSON.stringify(result));
                        if (bytes.length > transcriptSizeLimit) throw new Error('Analysis output exceeds supported size.');
                        await file.writeFile(bytes);
                        const onShare = location.mount.endsWith(':smbfs');
                        if (onShare) await file.sync();
                        const key = owned + ':' + bytes.length;
                        await file.close();
                        combined.throwIfAborted();
                        const digest = onShare ? createHash('sha256').update(bytes).digest('hex') : '';
                        if (!await whileClaimed(() => this.change(location, shot.id, 'checkpoint', token, role, basename(source), key, digest)))
                            throw new Error('Analysis claim expired.');
                        published = true;
                    } finally {
                        await file.close();
                        if (!published) {
                            await this.validate(location);
                            if ((await processingFileIdentity(staged))?.split(':').slice(0, 2).join(':') === owned) await unlink(staged);
                        }
                    }
                };
                const report = await analyzeShot({id: shot.id, input: proxy, identity, previous, transcript, scratch, audioOnly: shot.mediaKind === 'audio',
                    analyzer, whisperx, signal: combined, publish, progress: (n, label) => { percent = n; stage = label; progress(n, label); }});
                await readLibraryMetadata(location, shot.id);
                combined.throwIfAborted();
                if (!await whileClaimed(() => this.change(location, shot.id, 'merge-tags', token, JSON.stringify(report.synthesis!.result!.tags),
                    basename(source), sourceIdentity.split(':').slice(0, 3).join(':')))) return false;
                try { await clearAnalysisScratch(scratch); scratch = undefined; }
                catch (error) { report.warnings.push('Temporary media cleanup: ' + String(error)); report.status = 'complete-with-warnings'; await publish('insights', report); }
                for (const warning of report.warnings) this.reportFailure?.(warning, shot.filename, shot.id);
                return await whileClaimed(() => this.change(location, shot.id, 'finish-analysis', token, '', basename(source), identity));
            }
            scratch = await mkdtemp(join(tmpdir(), 'shot-manager-worker-'));
            const local = join(scratch, 'proxy.mov');
            const free = await statfs(scratch);
            if (free.bavail * free.bsize < minimumFreeBytes) throw new Error('Insufficient space for Library processing.');
            await encode(source, local, shot, combined, value => {
                percent = value;
                progress(value);
            });
            combined.throwIfAborted();
            await renew();
            combined.throwIfAborted();
            const output = await open(target, 'wx', 0o600);
            try {
                partialIdentity = fileKey(await output.stat({ bigint: true }));
                await this.validate(location);
                const input = await open(local, constants.O_RDONLY | constants.O_NOFOLLOW);
                try {
                    expectedBytes = (await input.stat()).size;
                    await pipeline(input.createReadStream(), output.createWriteStream(), { signal: combined });
                } finally { await input.close(); }
            } finally { await output.close(); }
            combined.throwIfAborted();
            await this.validate(location);
            const part = await processingFileIdentity(target);
            if (!part || part.split(':').slice(0, 2).join(':') !== partialIdentity || !expectedBytes || Number(part.split(':')[2]) !== expectedBytes ||
                await processingFileIdentity(source) !== sourceIdentity) throw new Error('Library media changed during processing.');
            combined.throwIfAborted();
            return await this.change(location, shot.id, 'publish', token, '', basename(source),
                sourceIdentity.split(':').slice(0, 3).join(':'), part.split(':').slice(0, 3).join(':'));
        } catch (error) {
            // ffmpeg and stream.pipeline can replace the abort reason with a generic stop.
            const cause = controller.signal.aborted ? controller.signal.reason : error;
            const message = String(cause instanceof Error ? cause.message : cause).slice(0, 2000);
            if (signal.aborted) await this.change(location, shot.id, 'release', token);
            else if (lockBusy(cause)) {
                // Lock contention is transient. Requeue the shot instead of recording a sticky error.
                if (await this.change(location, shot.id, 'release', token)) this.reportFailure?.('Requeued after the shot lock stayed busy. ' + message, shot.filename, shot.id);
            } else if (await this.change(location, shot.id, 'fail', token, message)) {
                // Report a failure of this attempt only after the Library accepts it for our claim.
                this.reportFailure?.(message, shot.filename, shot.id);
            }
            return false;
        } finally {
            clearInterval(heartbeat);
            await renewal;
            await this.validate(location).then(async () => {
                const part = await processingFileIdentity(target);
                if (part && partialIdentity && part.split(':').slice(0,2).join(':') === partialIdentity) await unlink(target);
            }).catch(() => undefined);
            if (scratch && this.kind === 'analysis') await clearAnalysisScratch(scratch).catch(error => this.reportFailure?.(String(error), shot.filename, shot.id));
            else if (scratch) {
                await unlink(join(scratch, 'proxy.mov')).catch(() => undefined);
                await rmdir(scratch).catch(() => undefined);
            }
        }
    }
}
