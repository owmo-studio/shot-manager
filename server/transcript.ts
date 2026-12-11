import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { access, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import type { VideoShot } from '../shared/shots';
import { inspectProxySource } from './proxyMedia';
import { parseTimecode } from './sourceTimecode';
import { rational } from './videoMetadata';

const execute = promisify(execFile);
export const transcriptSizeLimit = 128 * 1024 * 1024;
const modelDigest = 'c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d';
const legacyBuildCommit = '4979e04f5dcaccb36057e059bbaed8a2f5288315';
const recipe = 'small.en-dtw-v1';
const workerHome = join(homedir(), 'Library', 'Application Support', 'Shot Manager', 'Whisper');

export async function findWorkerTool(name: string) {
    const paths = (process.env.PATH ?? '').split(':').filter(path => path.startsWith('/')).map(path => join(path, name));
    if (name === 'whisper-cli') paths.push(join(workerHome, 'bin', name));
    for (const path of paths) {
        try {
            await access(path, constants.X_OK);
            if ((await stat(path)).isFile()) return path;
        } catch { /* Try the next tool location. */ }
    }
}

export async function workerRequirements() {
    const missing: string[] = [];
    const commands = ['ffmpeg', 'ffprobe', 'whisper-cli'];
    let cli: string | undefined;
    for (const name of commands) {
        const found = await findWorkerTool(name);
        if (!found) missing.push(name);
        if (name === 'whisper-cli') cli = found;
    }
    const model = process.env.SHOT_MANAGER_WHISPER_MODEL ?? join(process.cwd(), 'resources', 'Whisper', 'ggml-small.en.bin');
    try {
        await access(model, constants.R_OK);
        if (!(await stat(model)).isFile()) throw new Error();
    } catch { missing.push('ggml-small.en.bin'); }
    return { missing, cli, model };
}

async function digest(path: string, signal: AbortSignal) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
    return hash.digest('hex');
}
let checkedModel: string | undefined;
export async function verifyModel(path: string, signal: AbortSignal) {
    const info = await stat(path, { bigint: true });
    const identity = [path, info.dev, info.ino, info.size, info.ctimeNs].join(':');
    if (identity !== checkedModel) {
        if (await digest(path, signal) !== modelDigest) throw new Error('Invalid small.en model checksum. Reinstall ggml-small.en.bin.');
        checkedModel = identity;
    }
}

interface Token { text: string; t_dtw: number; p?: number }
interface Whisper { transcription: { text: string; tokens: Token[] }[] }
interface Cue { text: string; start: number; end: number }
export interface TranscriptResult {
    version: 1; fingerprint: string; recipe: string; buildCommit?: string; recognizerVersion?: string; stream: '0:a:0'; model: string;
    durationMs: number; outcome: 'speech' | 'empty'; recognition?: Whisper; executableSha256?: string;
}
export function emptyTranscript(fingerprint: string, durationMs: number): TranscriptResult {
    return { version: 1, fingerprint, recipe, stream: '0:a:0', model: modelDigest, durationMs, outcome: 'empty' };
}
export function isBracketOnly(text: string): boolean {
    return /^(?:(?:\[[^\[\]]+\]|\([^()]+\))\s*)+$/u.test(text.trim());
}
export function alignedCues(json: Whisper, durationMs: number, warnings?: string[]): Cue[] {
    if (!Array.isArray(json?.transcription) || !Number.isSafeInteger(durationMs) || durationMs <= 0)
        throw new Error('Invalid recognition result or picture duration.');
    const cues: Cue[] = [];
    for (const segment of json.transcription) {
        if (typeof segment?.text !== 'string') throw new Error('Incomplete Whisper segment.');
        if (isBracketOnly(segment.text)) continue;
        if (!Array.isArray(segment.tokens)) throw new Error('Incomplete Whisper segment.');
        if (!segment.text.trim()) continue;
        const words: Cue[] = [];
        for (const token of segment.tokens) {
            if (typeof token?.text !== 'string') throw new Error('Invalid Whisper token.');
            if (token.text.startsWith('[_')) continue;
            if (!Number.isSafeInteger(token.t_dtw)) throw new Error('Whisper token alignment is missing.');
            if (token.t_dtw < 0) continue;
            const point = token.t_dtw * 10;
            const word = words.at(-1);
            if (!word || token.text.startsWith(' ')) words.push({ text: token.text.trim(), start: point, end: point });
            else {
                word.text += token.text;
                if (/[\p{L}\p{N}]/u.test(token.text)) word.end = point;
            }
        }
        if (words.map(word => word.text).join(' ').trim() !== segment.text.trim())
            throw new Error('Aligned tokens cannot reproduce the recognized words.');
        let group: Cue | undefined;
        for (const word of words) {
            const line = group ? group.text + ' ' + word.text : word.text;
            if (!group || word.start - group.end >= 1250 || [...line].length > 42) {
                group = { ...word };
                cues.push(group);
            } else {
                group.text = line;
                group.end = word.end;
            }
        }
    }
    // A pause or line break can also split a standalone annotation from dialogue.
    const dialogue: Cue[] = [];
    let sharedStart = false, reordered = false, late = false;
    for (const cue of cues) {
        if (isBracketOnly(cue.text)) continue;
        const previous = dialogue.at(-1);
        // DTW can place several segments on one instant, jump back across segments, or time the
        // last words at or after the end of the picture. Keep their words in recognition order.
        if (previous && (cue.start <= previous.start || cue.start >= durationMs)) {
            previous.text += ' ' + cue.text;
            previous.end = Math.max(previous.end, cue.end);
            if (cue.start === previous.start) sharedStart = true;
            else if (cue.start < previous.start) reordered = true;
            else late = true;
        } else dialogue.push(cue);
    }
    // Only a first cue can still start at or after the end, and every later cue merged into it.
    const final = dialogue.length > 0 && dialogue[0].start >= durationMs;
    if (final) dialogue[0].start = Math.max(0, durationMs - 400);
    for (const [index, cue] of dialogue.entries()) {
        cue.end = Math.min(cue.end + 400, dialogue[index + 1]?.start ?? durationMs, durationMs);
        if (cue.end <= cue.start) throw new Error('Whisper cue alignment falls outside the playable interval.');
    }
    if (sharedStart) warnings?.push('Whisper assigned multiple dialogue cues the same start time. Their text shares one subtitle interval at each affected time.');
    if (reordered) warnings?.push('Whisper timed some dialogue cues before the cue preceding them. Their text shares the preceding subtitle interval.');
    if (late) warnings?.push('Whisper timed some dialogue at or after the end of the picture. Its text shares the preceding subtitle interval.');
    if (final) warnings?.push('Whisper timed all dialogue at or after the end of the picture. It is shown as a short subtitle ending with the picture.');
    return dialogue;
}
// Recognized words in order, each with Whisper's confidence: the lowest token probability among the
// word's letter or number tokens, so punctuation does not count. Bracketed annotations are left out.
export function transcriptWords(transcript: TranscriptResult) {
    const words: { text: string; confidence: number | null }[] = [];
    for (const segment of transcript.recognition?.transcription ?? []) {
        if (typeof segment?.text !== 'string' || isBracketOnly(segment.text) || !Array.isArray(segment.tokens)) continue;
        for (const token of segment.tokens) {
            if (typeof token?.text !== 'string' || token.text.startsWith('[_') || !Number.isSafeInteger(token.t_dtw) || token.t_dtw < 0) continue;
            const word = words.at(-1);
            const scored = /[\p{L}\p{N}]/u.test(token.text) && typeof token.p === 'number' && Number.isFinite(token.p) ? token.p : null;
            if (!word || token.text.startsWith(' ')) words.push({ text: token.text.trim(), confidence: scored });
            else {
                word.text += token.text;
                if (scored !== null) word.confidence = word.confidence === null ? scored : Math.min(word.confidence, scored);
            }
        }
    }
    return words;
}

export function validateTranscript(data: TranscriptResult, id: string, warnings?: string[]) {
    if (data?.fingerprint !== id || data.version !== 1 || data.recipe !== recipe || (data.buildCommit !== undefined && data.buildCommit !== legacyBuildCommit) || data.model !== modelDigest ||
        data.stream !== '0:a:0' || !Number.isSafeInteger(data.durationMs) || data.durationMs <= 0)
        throw new Error('Invalid or incompatible Library transcript.');
    if (data.outcome === 'empty' && !data.recognition) return [];
    if (!['speech', 'empty'].includes(data.outcome) || !data.recognition || !/^[a-f0-9]{64}$/.test(data.executableSha256 ?? ''))
        throw new Error('Incomplete Library transcript.');
    const cues = alignedCues(data.recognition, data.durationMs, warnings);
    // Earlier Workers published standalone sound descriptions as speech.
    if (data.outcome === 'speech' && !cues.length && data.recognition.transcription.some(segment => isBracketOnly(segment.text))) return cues;
    if ((data.outcome === 'speech') !== !!cues.length)
        throw new Error('Published transcript outcome disagrees with the aligned cues.');
    return cues;
}

export async function extractPictureAudio(input: string, wav: string, pictureStart: number, samples: number, signal: AbortSignal, rate = 16000, native = false) {
    if (!Number.isFinite(pictureStart) || !Number.isSafeInteger(samples) || samples <= 0) throw new Error('Unknown picture timing.');
    const filter = `pan=mono|c0=c0,asetpts=PTS-(${pictureStart})/TB,aresample=${rate}:async=1:min_comp=0:min_hard_comp=0:first_pts=0,apad,atrim=end_sample=${samples}`;
    await execute('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-n', '-protocol_whitelist', 'file', '-copyts', '-i', input,
        '-map', '0:a:0', '-af', filter, '-ac', '1', '-c:a', native ? 'pcm_s24le' : 'pcm_s16le', wav], { signal });
    const { stdout } = await execute('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries',
        'stream=duration_ts,time_base', '-of', 'json', wav], { signal });
    const stream = JSON.parse(stdout).streams?.[0];
    if (stream?.time_base !== '1/' + rate || Number(stream.duration_ts) !== samples)
        throw new Error('Extracted audio does not cover the playable picture.');
}

// Matroska can omit the video track's bounds. Walk presentation timestamps without
// buffering a packet per frame or including any trailing audio in the picture.
export async function packetPictureInterval(input: string, signal: AbortSignal) {
    const child = spawn('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file', '-select_streams', 'v:0',
        '-show_entries', 'packet=pts_time,duration_time,flags', '-of', 'csv=p=0', input], { signal, stdio: ['ignore', 'pipe', 'pipe'] });
    const completed = new Promise<void>((resolve, reject) => {
        let error = '';
        child.stderr.on('data', chunk => { error = (error + chunk).slice(-2000); });
        child.once('error', reject);
        child.once('close', code => code === 0 ? resolve() : reject(new Error('Cannot inspect picture timestamps. ' + error.trim())));
    });
    let start = Infinity, last = -Infinity, lastDuration = NaN, missingTimestamp = false;
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
        const [pts, duration, flags] = line.split(',');
        if (!flags || flags.includes('D')) return;
        const time = Number(pts);
        if (!Number.isFinite(time)) { missingTimestamp = true; return; }
        start = Math.min(start, time);
        if (time >= last) { last = time; lastDuration = Number(duration); }
    });
    await completed;
    if (missingTimestamp || !Number.isFinite(start) || !(lastDuration > 0)) throw new Error('Unknown playable picture timing.');
    return { pictureStart: start, durationSeconds: last - start + lastDuration };
}

export async function transcribe(input: string, output: string, shot: VideoShot, signal: AbortSignal, progress: (n: number) => void) {
    const source = await inspectProxySource(input, signal);
    // Prefer the edited stream interval. A raw last frame can extend past an iPhone movie's edit.
    const { pictureStart, durationSeconds: duration } = Number.isFinite(source.pictureStart) && source.durationSeconds > 0
        ? source : await packetPictureInterval(input, signal);
    const result = emptyTranscript(shot.id, Math.round(duration * 1000));
    if (!Number.isSafeInteger(result.durationMs) || result.durationMs <= 0) throw new Error('Unknown playable picture duration.');
    if (!source.hasAudio || source.unresolvedTimecode) {
        await writeFile(output, JSON.stringify(result), { flag: 'wx' });
        return;
    }
    const { cli, model, missing } = await workerRequirements();
    if (!cli || missing.length) throw new Error('Missing worker requirements: ' + missing.join(', '));
    await verifyModel(model, signal);
    const wav = join(dirname(output), 'audio.wav');
    const prefix = join(dirname(output), 'recognition');
    try {
        await extractPictureAudio(input, wav, pictureStart, Math.round(duration * 16000), signal);
        progress(15);
        await recognizeAudio(wav, result, prefix, cli, model, signal);
        signal.throwIfAborted();
        const json = JSON.stringify(result);
        if (Buffer.byteLength(json) > transcriptSizeLimit) throw new Error('Library transcript exceeds the supported size.');
        await writeFile(output, json, { flag: 'wx' });
        progress(99);
    } finally {
        for (const file of [wav, prefix + '.json', prefix + '.srt'])
            await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
}

export async function recognizeAudio(wav: string, result: TranscriptResult, prefix: string, cli: string, model: string, signal: AbortSignal) {
    const executableSha256 = await digest(cli, signal);
    // Older CLIs lack --version. The executable digest identifies those builds too.
    const version = await execute(cli, ['--version'], { signal, timeout: 5000 }).catch(() => undefined);
    signal.throwIfAborted();
    result.recognizerVersion = /whisper\.cpp version:\s*([\w.+-]+)/i.exec((version?.stdout ?? '') + (version?.stderr ?? ''))?.[1];
    await execute(cli, ['-m', model, '-f', wav, '-ng', '-t', '4', '-l', 'en', '-ml', '64', '-sow', '-dtw', 'small.en',
        '-nfa', '-np', '-ojf', '-osrt', '-of', prefix], { signal, maxBuffer: 32 * 1024 * 1024 });
    if ((await stat(prefix + '.json')).size > transcriptSizeLimit) throw new Error('Whisper JSON exceeds the supported transcript size.');
    const recognition: Whisper = JSON.parse(await readFile(prefix + '.json', 'utf8'));
    result.recognition = recognition;
    if (alignedCues(recognition, result.durationMs).length) result.outcome = 'speech';
    result.executableSha256 = executableSha256;
}

export function formatTranscript(cues: Cue[], start?: string, rate?: string) {
    let originMs = 0;
    if (start !== undefined) {
        const fps = rational(rate);
        const tc = fps && parseTimecode(start, fps);
        if (!tc || !rate) throw new Error('Invalid transcript source timecode.');
        const [numerator, denominator] = rate.split('/').map(Number);
        originMs = tc.startFrame * denominator * 1000 / numerator;
    }
    return formatTranscriptFrom(cues, originMs);
}

// Subtitles offset by a known start, in milliseconds since midnight.
export function formatTranscriptFrom(cues: Cue[], originMs: number) {
    const stamp = (ms: number) => {
        const time = Math.round(originMs + ms);
        const pad = (n: number, width = 2) => String(n).padStart(width, '0');
        return pad(Math.floor(time / 3600000)) + ':' + pad(Math.floor(time / 60000) % 60) + ':' +
            pad(Math.floor(time / 1000) % 60) + ',' + pad(time % 1000, 3);
    };
    return cues.map((cue, index) => `${index + 1}\n${stamp(cue.start)} --> ${stamp(cue.end)}\n${cue.text}\n`).join('\n');
}
