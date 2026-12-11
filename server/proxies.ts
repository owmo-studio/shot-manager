import { spawn } from 'node:child_process';
import { setPriority } from 'node:os';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppConfiguration } from '../shared/desktop';
import { workerSetupWarning, type IngestStatus } from '../shared/ingestion';
import type { VideoShot } from '../shared/shots';
import { inspectLibrary } from './library';
import type { LibraryLocation } from './library';
import { ShotScanner } from './scanner';
import { verifyModel, workerRequirements } from './transcript';
import type { ProcessingStore } from './libraryProcessing';
import { analyzeSound, checkWorkerPython } from './soundAnalysis';
import { TranscriptAnalyzer } from './transcriptAnalysis';
import type { WorkerTask } from '../shared/library';
import { audioDuration, inspectProxySource, verifyAudioProxy, verifyProxy } from './proxyMedia';
import { listReplacements } from './proxyReplacements';
import type { StagedReplacement } from './proxyReplacements';
import { proxyColorFilters } from './proxyColor';

export const scratchFolder = 'Shot Manager Cache';
export const minimumFreeBytes = 512 * 1024 * 1024;
const pauseInterruption = Symbol('pause proxy queue');
export type Scratch = { location: LibraryLocation; directory: string; directoryIdentity: string };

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
    if (shot.mediaKind === 'audio') return encodeAudioProxy(input, output, shot, signal, progress);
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
    if (source.copyTimecodeStream !== undefined) {
        args.push('-map', `0:${source.copyTimecodeStream}`, '-c:d', 'copy', '-write_tmcd', '0');
    } else if (source.timecode) {
        args.push('-metadata:s:v:0', `timecode=${source.timecode}`, '-timecode', source.timecode, '-write_tmcd', '1');
    } else {
        args.push('-metadata', 'timecode=', '-metadata:s:v:0', 'timecode=', '-write_tmcd', '0');
    }
    args.push('-movflags', Object.keys(color.captureTags).length ? '+write_colr+use_metadata_tags' : '+write_colr', '-progress', 'pipe:1', '-nostats', '-f', 'mov', output);
    await runEncoder(args, shot, signal, progress);
    await verifyProxy(output, source, signal);
}

function runEncoder(args: string[], shot: VideoShot, signal: AbortSignal, progress: (percent: number) => void) {
    return new Promise<void>((resolve, reject) => {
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
}

// Audio-only media gets black video carrying all of its audio, so playback in the app and in Resolve
// works as for any clip. It has no timecode, as Resolve syncs it by waveform.
export async function encodeAudioProxy(input: string, output: string, shot: VideoShot, signal: AbortSignal, progress: (percent: number) => void): Promise<void> {
    signal.throwIfAborted();
    const duration = await audioDuration(input, signal);
    const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-n', '-threads', '2',
        '-f', 'lavfi', '-i', `color=c=black:s=640x360:r=30:d=${duration.toFixed(3)}`,
        '-protocol_whitelist', 'file', '-i', input,
        '-map', '0:v:0', '-map', '1:a', '-map_metadata', '1', '-shortest',
        '-c:v', 'prores_ks', '-profile:v', '0', '-pix_fmt', 'yuv422p10le', '-threads', '2', '-c:a', 'pcm_s24le',
        '-color_range', 'tv', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
        '-metadata', 'timecode=', '-write_tmcd', '0', '-movflags', '+write_colr', '-progress', 'pipe:1', '-nostats', '-f', 'mov', output];
    await runEncoder(args, { ...shot, durationSeconds: shot.durationSeconds ?? duration }, signal, progress);
    await verifyAudioProxy(output, duration, signal);
}

interface ProcessingJob { shot: VideoShot; location: LibraryLocation; store: ProcessingStore; queuedAt: number }

export class ProxyQueue {
    onChange?: () => void;
    onRequirementsWarning?: (message: string) => void;
    onProgressChanged?: () => void;
    onProcessed?: (location: LibraryLocation, id: string, published: boolean, kind: WorkerTask) => Promise<void>;
    readonly analyzer = new TranscriptAnalyzer();
    private python?: string;
    private pythonCheckFailed = false;
    private whisper?: {cli: string; model: string};
    canProcess() { return this.workerEnabled; }
    lastCompletedTask?: string;
    private jobs: ProcessingJob[] = [];
    private paused = false;
    private workerEnabled = false;
    private libraryProcessingCount = 0;
    private checking?: Promise<void>;

    private enableGeneration = 0;
    private checkedEnabled?: boolean;
    private missingRequirements: string[] = [];
    async inspectCapabilities() {
        const generation = this.enableGeneration;
        const requirements = await workerRequirements();
        const missing = [...requirements.missing];
        if (generation !== this.enableGeneration) return {requirements, missing, python: undefined, pythonCheckFailed: false};
        let python: string | undefined;
        try { python = await checkWorkerPython(AbortSignal.timeout(16000)); }
        catch (error) { missing.push('Worker Python: ' + (error instanceof Error ? error.message : String(error))); }
        if (generation !== this.enableGeneration) return {requirements, missing, python, pythonCheckFailed: !python};
        const [ollama, sound, whisper] = await Promise.allSettled([this.analyzer.available(),
            python ? analyzeSound(undefined, AbortSignal.timeout(95000), python) : Promise.resolve(),
            missing.includes('ggml-small.en.bin') ? Promise.resolve() : verifyModel(requirements.model, AbortSignal.timeout(60000))]);
        if (ollama.status === 'rejected' || !ollama.value) missing.push(this.analyzer.lastWarning ?? 'Ollama text and vision models');
        if (sound.status === 'rejected') missing.push('YAMNet / TensorFlow: ' + String(sound.reason).slice(0, 400));
        if (whisper.status === 'rejected') missing.push('Whisper model checksum');
        return {requirements, missing, python, pythonCheckFailed: !python};
    }
    setWorkerEnabled(enabled: boolean): Promise<void> {
        if (this.checkedEnabled === enabled) return this.checking ?? Promise.resolve();
        this.checkedEnabled = enabled;
        const generation = ++this.enableGeneration;
        this.workerEnabled = false;
        this.missingRequirements = [];
        this.pythonCheckFailed = false;
        this.python = undefined;
        this.jobs = [];
        this.onChange?.();
        const run = this.applyWorkerMode(enabled, generation);
        this.checking = run;
        return run;
    }
    private async applyWorkerMode(enabled: boolean, generation: number) {
        if (!enabled) {
            this.current?.controller.abort(pauseInterruption);
            await this.current?.run;
            if (generation === this.enableGeneration) this.analyzer.stop();
            return;
        }
        try {
            const {requirements, missing, python, pythonCheckFailed} = await this.inspectCapabilities();
            if (generation !== this.enableGeneration) return;
            this.missingRequirements = missing;
            this.pythonCheckFailed = pythonCheckFailed;
            if (!missing.length && requirements.cli && python) {
                this.python = python;
                this.whisper = {cli: requirements.cli, model: requirements.model};
                this.workerEnabled = true;
            }
        } catch (error) {
            if (generation !== this.enableGeneration) return;
            this.missingRequirements = [error instanceof Error ? error.message : String(error)];
        }
        if (!this.workerEnabled) {
            this.checkedEnabled = false;
            this.analyzer.stop();
            this.onRequirementsWarning?.(workerSetupWarning(this.missingRequirements, process.env.SHOT_MANAGER_WORKER_SETUP_ARGS, this.pythonCheckFailed));
        }
        this.onChange?.();
    }
    setLibraryProcessingCount(count: number) {
        if (count === this.libraryProcessingCount) return;
        this.libraryProcessingCount = count;
        this.onChange?.();
    }
    private closed = false;
    private error?: string;
    private current?: { kind: WorkerTask; id: string; key: string; claimed: boolean; controller: AbortController; percent: number; stage?: string; run: Promise<void> };
    private timer?: ReturnType<typeof setTimeout>;

    constructor(private scanner: ShotScanner, private configuration: () => Promise<AppConfiguration>, private encode = encodeProxy) {}
    status(): NonNullable<IngestStatus['work']> {
        const current = this.current;
        const queued = this.jobs.length;
        return { libraryProcessingCount: this.libraryProcessingCount, missingRequirements: this.missingRequirements, pythonCheckFailed: this.pythonCheckFailed, workerEnabled: this.checkedEnabled ?? this.workerEnabled, paused: this.paused, encoding: !!current?.claimed, busy: !!current || queued > 0 || this.scanner.thumbnailsBusy(),
            current: current?.claimed ? { id: current.id, percent: current.percent, kind: current.kind, stage: current.stage } : undefined, queued, scratchPath: null, error: this.error };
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
    async replacementScratch(create = true) { return inspectScratch(await this.configuration(), this.scanner.mediaDirectories(), create); }
    setLibraryJobs(jobs: ProcessingJob[], { cancelActive = false } = {}) {
        this.jobs = (this.workerEnabled ? jobs : []).filter(job => job.shot.id !== this.current?.id || job.store.kind !== this.current.kind).sort((a,b) => a.queuedAt - b.queuedAt || a.shot.id.localeCompare(b.shot.id));
        if (cancelActive && this.current) this.current.controller.abort();
        this.onChange?.(); this.schedule();
    }
    processingProgress() {
        const tasks = this.jobs.map(job => ({ key: 'library:' + job.store.kind + ':' + job.shot.id, percent: 0 }));
        if (this.current) tasks.push({ key: this.current.key, percent: this.current.percent });
        return tasks;
    }
    schedule() {
        if (this.closed || !this.workerEnabled || this.paused || this.current || this.timer || !this.jobs.length) return;
        this.timer = setTimeout(() => { this.timer = undefined; this.start(); }, 0);
    }
    private start() {
        if (this.closed || !this.workerEnabled || this.paused || this.current) return;
        const job = this.jobs.shift();
        if (!job) return;
        const { shot, store, location } = job;
        const kind = store.kind;
        const current = { kind, id: shot.id, key: 'library:' + kind + ':' + shot.id, claimed: false,
            stage: undefined as string | undefined, percent: 0, controller: new AbortController(), run: Promise.resolve() };
        this.current = current;
        const notify = () => { this.onChange?.(); this.onProgressChanged?.(); };
        const progress = (percent: number, stage?: string) => { if (percent !== current.percent || stage !== current.stage) { current.percent = percent; current.stage = stage; notify(); } };
        current.run = (async () => {
            try {
                current.controller.signal.throwIfAborted();
                const completed = await store.process(location, shot, current.controller.signal, progress,
                    () => { current.claimed = true; notify(); }, this.encode, this.analyzer, this.whisper, this.python);
                if (completed) progress(100, current.stage);
                await this.onProcessed?.(location, shot.id, completed, kind);
                if (completed) this.lastCompletedTask = current.key;
                if (kind !== 'analysis') this.error = undefined;
            } catch (error) {
                if (!current.controller.signal.aborted) {
                    if (kind === 'analysis') console.error('Shot Analysis:', error);
                    else this.error = error instanceof Error ? error.message : String(error);
                }
            } finally {
                this.current = undefined; notify(); this.schedule();
            }
        })();
        notify();
    }
    refresh() { this.schedule(); }
    async stop(retainPending = false) {
        this.paused = true;
        this.current?.controller.abort(retainPending ? pauseInterruption : undefined);
        await this.current?.run;
        if (!retainPending) this.jobs = [];
        this.onChange?.();
    }
    resume() { this.paused = false; this.error = undefined; this.schedule(); this.onChange?.(); }
    async close() { this.closed = true; this.enableGeneration++; clearTimeout(this.timer); await this.stop(); this.analyzer.stop(); }
}
