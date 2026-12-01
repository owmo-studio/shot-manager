import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setPriority } from 'node:os';
import { lstat, mkdir, realpath, statfs, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppConfiguration } from '../shared/desktop';
import type { IngestStatus } from '../shared/ingestion';
import type { VideoShot } from '../shared/shots';
import { inspectLibrary } from './library';
import type { LibraryLocation } from './library';
import { ShotScanner } from './scanner';
import type { ProcessingStore } from './libraryProcessing';
import { inspectProxySource, verifyProxy } from './proxyMedia';
import { listReplacements } from './proxyReplacements';
import type { StagedReplacement } from './proxyReplacements';
import { proxyColorFilters } from './proxyColor';

export const scratchFolder = 'Shot Manager Cache';
export const minimumFreeBytes = 512 * 1024 * 1024;
const pauseInterruption = Symbol('pause proxy queue');
export type Scratch = { location: LibraryLocation; directory: string; directoryIdentity: string };
export interface ReplacementJob { taskKey: string; shot: VideoShot; validate: () => Promise<void>; stage: (temporary: string, scratch: Scratch, signal: AbortSignal) => Promise<void> }

export async function inspectScratch(configuration: AppConfiguration, sources: string[], create = true): Promise<Scratch> {
    if (!configuration.scratchPath || !configuration.scratchMount) throw new Error('Managed Cache is unavailable.');
    const location = await inspectLibrary(configuration.scratchPath, [...sources, ...(configuration.libraryPath ? [configuration.libraryPath] : [])]);
    if (location.mount !== configuration.scratchMount) throw new Error('The configured Cache volume is not mounted at its expected location.');
    const root = join(location.path, scratchFolder);
    if (create) await mkdir(root, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    if (await realpath(root) !== root) throw new Error('Cache storage must not be a symbolic link.');
    const directory = join(root, 'proxies');
    if (create) await mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    if (await realpath(directory) !== directory) throw new Error('Cache proxy storage must not be a symbolic link.');
    const current = await inspectLibrary(location.path, sources);
    if (JSON.stringify(current) !== JSON.stringify(location)) throw new Error('Managed Cache location changed. Restart the app.');
    const info = await lstat(directory);
    if (!info.isDirectory()) throw new Error('Cache proxy storage must be a directory.');
    return { location, directory, directoryIdentity: `${info.dev}:${info.ino}` };
}

// No viewing LUT or frame-rate conversion: preserve source timing and color interpretation.
export async function encodeProxy(input: string, output: string, shot: VideoShot, signal: AbortSignal, progress: (percent: number) => void): Promise<void> {
    signal.throwIfAborted();
    const source = await inspectProxySource(input, signal);
    signal.throwIfAborted();
    const color = source.color;
    const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-n', '-protocol_whitelist', 'file', '-threads', '2', '-i', input,
        '-map', '0:v:0', '-map', '0:a?', '-map_metadata', '0', '-map_metadata:s:v:0', '0:s:v:0',
        '-copyts', '-start_at_zero', '-fps_mode', 'passthrough', '-filter_threads', '1',
        '-vf', proxyColorFilters(color).join(','),
        '-c:v', 'prores_ks', '-profile:v', '0', '-pix_fmt', 'yuv422p10le', '-threads', '2', '-c:a', 'pcm_s24le'];
    args.push('-color_range', 'tv', '-color_primaries', color.primaries ?? 'unknown',
        '-color_trc', color.transfer ?? 'unknown', '-colorspace', color.matrix ?? 'unknown');
    for (const [key, value] of Object.entries(color.captureTags)) args.push('-metadata', `${key}=${value}`);
    if (source.variable) args.push('-enc_time_base:v', 'demux');
    if (source.timecode) args.push('-metadata:s:v:0', `timecode=${source.timecode}`, '-timecode', source.timecode);
    args.push('-write_tmcd', source.timecode ? '1' : '0');
    args.push('-movflags', Object.keys(color.captureTags).length ? '+write_colr+use_metadata_tags' : '+write_colr', '-progress', 'pipe:1', '-nostats', '-f', 'mov', output);
    await new Promise<void>((resolve, reject) => {
        const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
        if (child.pid) { try { setPriority(child.pid, 10); } catch {} }
        let errors = '', tail = '';
        let escalation: ReturnType<typeof setTimeout> | undefined;
        const stop = () => { child.kill('SIGTERM'); escalation = setTimeout(() => child.kill('SIGKILL'), 1500); escalation.unref(); };
        signal.addEventListener('abort', stop, { once: true });
        if (signal.aborted) stop();
        child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-8000); });
        child.stdout.on('data', chunk => {
            tail += chunk;
            const lines = tail.split(/\r?\n/); tail = lines.pop()!.slice(-4096);
            for (const line of lines) {
                const match = /^out_time_us=(\d+)$/.exec(line);
                if (match && shot.durationSeconds) progress(Math.min(99, Math.floor(Number(match[1]) / (shot.durationSeconds * 1e6) * 100)));
            }
        });
        const finish = () => { signal.removeEventListener('abort', stop); clearTimeout(escalation); };
        child.once('error', error => { finish(); reject(error); });
        child.once('close', code => {
            finish();
            if (signal.aborted) reject(new Error('Proxy generation stopped.'));
            else if (code !== 0) reject(new Error(`Proxy encoding failed (${code}). ${errors.trim()}`));
            else resolve();
        });
    });
    await verifyProxy(output, source, signal);
}

interface ProcessingJob { shot: VideoShot; location: LibraryLocation; store: ProcessingStore; priority: boolean }

export class ProxyQueue {
    onChange?: () => void;
    onError?: (shot: VideoShot, message: string) => void;
    onReplacementChanged?: () => void;
    onProcessed?: (location: LibraryLocation, id: string, published: boolean) => Promise<void>;
    lastCompletedTask?: string;
    private replacements = new Map<string, ReplacementJob>();
    private jobs: ProcessingJob[] = [];
    private paused = false;
    private workerEnabled = true;

    async setWorkerEnabled(enabled: boolean) {
        this.workerEnabled = enabled;
        if (!enabled) {
            this.jobs = [];
            this.current?.controller.abort(pauseInterruption);
            await this.current?.run;
        } else this.schedule();
        this.onChange?.();
    }
    private closed = false;
    private error?: string;
    private current?: { id: string; key: string; claimed: boolean; controller: AbortController; percent: number; run: Promise<void> };
    private timer?: ReturnType<typeof setTimeout>;

    constructor(private scanner: ShotScanner, private configuration: () => Promise<AppConfiguration>, private encode = encodeProxy) {}
    status(): NonNullable<IngestStatus['work']> {
        const current = this.current;
        const queued = this.jobs.length + this.replacements.size;
        return { workerEnabled: this.workerEnabled, paused: this.paused, encoding: !!current?.claimed, busy: !!current || queued > 0 || this.scanner.thumbnailsBusy(),
            current: current?.claimed ? { id: current.id, percent: current.percent } : undefined, queued, scratchPath: null, error: this.error };
    }
    async validateScratch(expected: Scratch) {
        const current = await inspectScratch(await this.configuration(), this.scanner.mediaDirectories(), false);
        if (JSON.stringify(current) !== JSON.stringify(expected)) throw new Error('Cache location changed during proxy generation.');
    }
    async replacementInventory(location: LibraryLocation) {
        const configuration = await this.configuration();
        if (!configuration.scratchPath) return new Map<string, StagedReplacement>();
        const scratch = await inspectScratch(configuration, this.scanner.mediaDirectories());
        return listReplacements(scratch.directory, location);
    }
    async replacementScratch() { return inspectScratch(await this.configuration(), this.scanner.mediaDirectories()); }
    enqueueReplacements(jobs: ReplacementJob[]) {
        if (this.closed || jobs.some(job => this.replacements.has(job.shot.id) || this.current?.id === job.shot.id))
            throw new Error('Selected shots are already encoding or the proxy queue is closing.');
        this.scanner.lockLibraryCommit(jobs.map(job => job.shot.id), 'proxy');
        for (const job of jobs) this.replacements.set(job.shot.id, job);
        this.onReplacementChanged?.(); this.onChange?.(); this.schedule();
    }
    setLibraryJobs(jobs: ProcessingJob[], { cancelActive = false } = {}) {
        this.jobs = (this.workerEnabled ? jobs : []).filter(job => job.shot.id !== this.current?.id).sort((a,b) => Number(b.priority) - Number(a.priority));
        if (cancelActive && this.current?.key.startsWith('library:')) this.current.controller.abort();
        this.onChange?.(); this.schedule();
    }
    processingProgress() {
        const tasks = [...this.jobs.map(job => ({ key: 'library:' + job.shot.id, percent: 0 })),
            ...[...this.replacements.values()].map(job => ({ key: job.taskKey, percent: 0 }))];
        if (this.current) tasks.push({ key: this.current.key, percent: this.current.percent });
        return tasks;
    }
    schedule() {
        if (this.closed || !this.workerEnabled || this.paused || this.current || this.timer || (!this.jobs.length && !this.replacements.size)) return;
        this.timer = setTimeout(() => { this.timer = undefined; this.start(); }, 0);
    }
    private start() {
        if (this.closed || !this.workerEnabled || this.paused || this.current) return;
        const replacement = this.replacements.values().next().value;
        const job = replacement ? undefined : this.jobs.shift();
        if (!job && !replacement) return;
        const shot = (replacement ?? job)!.shot;
        const current = { id: shot.id, key: replacement?.taskKey ?? 'library:' + shot.id, claimed: !!replacement,
            percent: 0, controller: new AbortController(), run: Promise.resolve() };
        this.current = current;
        const notify = () => { this.onChange?.(); this.onReplacementChanged?.(); };
        const progress = (percent: number) => { if (percent !== current.percent) { current.percent = percent; notify(); } };
        current.run = (async () => {
            try {
                let completed = false;
                if (replacement) {
                    await this.generateReplacement(replacement, current.controller, progress);
                    completed = true;
                } else if (job) {
                    completed = await job.store.process(job.location, shot, current.controller.signal, progress,
                        () => { current.claimed = true; notify(); }, this.encode);
                    await this.onProcessed?.(job.location, shot.id, completed);
                }
                if (completed) this.lastCompletedTask = current.key;
                this.error = undefined;
            } catch (error) {
                if (!current.controller.signal.aborted) {
                    this.error = error instanceof Error ? error.message : String(error);
                    if (replacement) this.onError?.(shot, this.error);
                }
            } finally {
                if (replacement && current.controller.signal.reason !== pauseInterruption) this.releaseReplacement(shot.id);
                this.current = undefined; notify(); this.schedule();
            }
        })();
        notify();
    }
    private async generateReplacement(job: ReplacementJob, controller: AbortController, progress: (n: number) => void) {
        const scratch = await this.replacementScratch();
        const part = join(scratch.directory, job.shot.id + '.proxy.' + randomUUID() + '.partial');
        const check = async () => {
            const free = await statfs(scratch.directory);
            if (free.bavail * free.bsize < minimumFreeBytes) throw new Error('Cache drive is low on free space.');
        };
        await check(); await job.validate();
        const monitor = setInterval(() => { void check().catch(error => controller.abort(error)); }, 1000);
        try {
            await this.encode(job.shot.filePath, part, job.shot, controller.signal, progress);
            await job.stage(part, scratch, controller.signal);
        } finally {
            clearInterval(monitor);
            await this.validateScratch(scratch).then(() => unlink(part)).catch(() => undefined);
        }
    }
    private releaseReplacement(id: string) {
        if (this.replacements.delete(id)) this.scanner.unlockIngest([id]);
    }
    refresh() { this.schedule(); }
    async stop(retainPending = false) {
        this.paused = true;
        this.current?.controller.abort(retainPending ? pauseInterruption : undefined);
        await this.current?.run;
        if (!retainPending) {
            this.jobs = [];
            for (const id of this.replacements.keys()) this.releaseReplacement(id);
        }
        this.onChange?.();
    }
    async cancel(ids: string[]) {
        // Eject only concerns the Import source. Library processing reads its own copy.
        for (const id of ids) if (this.replacements.has(id)) {
            if (this.current?.id === id) { this.current.controller.abort(); await this.current.run; }
            this.releaseReplacement(id);
        }
    }
    resume() { this.paused = false; this.error = undefined; this.schedule(); this.onChange?.(); }
    async close() { this.closed = true; clearTimeout(this.timer); await this.stop(); }
}
