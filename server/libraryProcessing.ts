import { execFile, spawn } from 'node:child_process';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, mkdtemp, open, unlink, rmdir, statfs } from 'node:fs/promises';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import script from './processingRecord.pl?raw';
import type { VideoShot } from '../shared/shots';
import type { ProcessingKind, WorkerTask } from '../shared/library';
import { AppError } from '../shared/errors';
import { readLibraryMetadata, type LibraryLocation } from './library';
import type { TranscriptAnalyzer } from './transcriptAnalysis';
import { encodeProxy, minimumFreeBytes } from './proxies';

const execute = promisify(execFile);
export const leaseMs = 90_000;
type Operation = 'queue' | 'request' | 'withdraw' | 'claim' | 'renew' | 'release' | 'fail' | 'publish' | 'finish-analysis' | 'retry-analysis';
export interface ProcessingRecord { version: 1; completed?: boolean; hasInsights?: boolean; requests: Record<string, number>; claim?: { token: string; until: number; percent?: number }; error?: string }
const prefix = (id: string, kind: WorkerTask) => {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid processing shot.');
    return id + { proxy: '.processing', transcript: '.transcribing', analysis: '.analyzing' }[kind];
};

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
    const result = await execute('/usr/bin/perl', recordArgs(location, id, kind, operation, token, duration, details), { timeout: 10000, maxBuffer: 65537 }).catch(error => {
        const message = String(error.stderr || 'Could not access the Library processing record.').trim();
        if (error.code === 75) throw new AppError(message, 'SHOT_IN_USE', 'failed', 409);
        if (error.code === 76) throw new AppError(message, 'QUEUE_PUBLICATION_UNCONFIRMED');
        throw new Error(message);
    });
    return result.stdout;
}

// Keep the original open for the duration of an active Library transfer. The
// helper releases its advisory lock on EOF even if the backend is terminated.
export async function withSourceInUse(location: LibraryLocation, id: string, source: string, signal: AbortSignal,
    operation: (signal: AbortSignal) => Promise<void>) {
    signal.throwIfAborted();
    const child = spawn('/usr/bin/perl', recordArgs(location, id, 'proxy', 'use-source', randomUUID(), 0, ['', source]));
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
        await operation(active);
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
    const handle = await open(join(location.path, prefix(id, kind) + '.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        .catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (!handle) return;
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 65536) throw new Error('Invalid processing record.');
        let raw: string;
        if (location.mount.endsWith(':smbfs')) {
            raw = await recordCommand(location, id, kind, 'read', randomUUID(), 0);
            if (raw === '') return; // Published between the two opens.
        } else raw = await handle.readFile('utf8');
        const record = JSON.parse(raw);
        if (record?.version !== 1 || !record.requests || typeof record.requests !== 'object' || Array.isArray(record.requests))
            throw new Error('Invalid processing record.');
        return record;
    } finally { await handle.close(); }
}

export class ProcessingStore {
    constructor(private inspect: () => Promise<LibraryLocation>, private duration = leaseMs, readonly kind: WorkerTask = 'proxy',
        private reportFailure?: (message: string, filename: string) => void) {}
    async validate(location: LibraryLocation) {
        const actual = await this.inspect();
        if (actual.path !== location.path || actual.mount !== location.mount || actual.identity !== location.identity)
            throw new Error('The processing Library changed.');
    }
    async change(location: LibraryLocation, id: string, operation: Operation, token: string, ...details: string[]) {
        await this.validate(location);
        return await recordCommand(location, id, this.kind, operation, token, this.duration, details) === '1';
    }

    async process(location: LibraryLocation, shot: VideoShot, signal: AbortSignal, progress: (percent: number) => void,
        claimed: () => void, encode: typeof encodeProxy, analyzer?: TranscriptAnalyzer) {
        const token = randomUUID();
        const source = join(location.path, shot.relativePath);
        const target = join(location.path, prefix(shot.id, this.kind) + '.' + token + '.partial');
        const sourceIdentity = await processingFileIdentity(source);
        if (!sourceIdentity || !await this.change(location, shot.id, 'claim', token)) return false;
        const controller = new AbortController();
        const combined = AbortSignal.any([controller.signal, signal]);
        const filename = this.kind === 'proxy' ? 'proxy.mov' : 'transcript.json';
        let scratch: string | undefined;
        let partialIdentity: string | undefined;
        let expectedBytes = 0;
        let percent = 0;
        const renew = () => this.change(location, shot.id, 'renew', token, String(percent));
        let renewal: Promise<void> | undefined;
        const heartbeat = setInterval(() => {
            if (renewal) return;
            renewal = renew().then(ok => {
                if (!ok) throw new Error('Processing claim expired.');
            }).catch(error => controller.abort(error)).finally(() => { renewal = undefined; });
        }, Math.max(20, Math.floor(this.duration / 3)));
        try {
            claimed();
            combined.throwIfAborted();
            await this.validate(location);
            if (this.kind === 'analysis') {
                if (!analyzer) throw new Error('Transcript analyzer unavailable.');
                const tags = await analyzer.analyze(location, shot.id, combined);
                await readLibraryMetadata(location, shot.id);
                combined.throwIfAborted();
                if (await processingFileIdentity(source) !== sourceIdentity) throw new Error('Library original changed during analysis.');
                return await this.change(location, shot.id, 'finish-analysis', token, JSON.stringify(tags), basename(source),
                    sourceIdentity.split(':').slice(0, 3).join(':'));
            }
            scratch = await mkdtemp(join(tmpdir(), 'shot-manager-worker-'));
            const local = join(scratch, filename);
            const free = await statfs(scratch);
            if (free.bavail * free.bsize < minimumFreeBytes) throw new Error('Insufficient space for Library processing.');
            await encode(source, local, shot, combined, value => {
                percent = value;
                progress(value);
            });
            combined.throwIfAborted();
            if (!await renew()) return false;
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
            const message = String(error instanceof Error ? error.message : error).slice(0, 2000);
            if (signal.aborted) await this.change(location, shot.id, 'release', token);
            else if (await this.change(location, shot.id, 'fail', token, message)) {
                // Report a failure of this attempt only after the Library accepts it for our claim.
                this.reportFailure?.(message, shot.filename);
            }
            return false;
        } finally {
            clearInterval(heartbeat);
            await renewal;
            await this.validate(location).then(async () => {
                const part = await processingFileIdentity(target);
                if (part && partialIdentity && part.split(':').slice(0,2).join(':') === partialIdentity) await unlink(target);
            }).catch(() => undefined);
            if (scratch) {
                await unlink(join(scratch, filename)).catch(() => undefined);
                await rmdir(scratch).catch(() => undefined);
            }
        }
    }
}
