import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { parseTimecode } from './sourceTimecode';
import { rational } from './videoMetadata';

const execute = promisify(execFile);
export const transcriptSizeLimit = 128 * 1024 * 1024;
// Transcripts before 0.15 came from whisper.cpp small.en with DTW token times. They stay valid and readable.
const modelDigest = 'c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d';
const legacyBuildCommit = '4979e04f5dcaccb36057e059bbaed8a2f5288315';
const legacyRecipe = 'small.en-dtw-v1';
// WhisperX: faster-whisper small.en recognition, then wav2vec2 forced alignment for each word's start and end.
// Keep the recipe in step with scripts/setup-resources.py, which installs the pinned environment and models.
export const whisperxRecipe = 'whisperx-small.en-v1';
const whisperxModels = {
    'faster-whisper-small.en/model.bin': '62b2a45b05ee59acb4a5341b33ee35e041395d378d418a18acfe4c9e768ee37a',
    'torch/wav2vec2_fairseq_base_ls960_asr_ls960.pth': '488fd4f16de84438ffc945334278c1b9fb9b7159a806c1080b16111a958c945d',
};
const whisperxModelDigest = whisperxModels['faster-whisper-small.en/model.bin'];

export async function findWorkerTool(name: string) {
    const paths = (process.env.PATH ?? '').split(':').filter(path => path.startsWith('/')).map(path => join(path, name));
    for (const path of paths) {
        try {
            await access(path, constants.X_OK);
            if ((await stat(path)).isFile()) return path;
        } catch { /* Try the next tool location. */ }
    }
}

// The Worker runs WhisperX only through the pinned Python environment that setup installed in this folder.
export interface WhisperXWorker { python: string; script: string; home: string }
export async function workerRequirements() {
    const missing: string[] = [];
    for (const name of ['ffmpeg', 'ffprobe']) if (!await findWorkerTool(name)) missing.push(name);
    const home = process.env.SHOT_MANAGER_WHISPERX_HOME ?? join(process.cwd(), 'resources', 'WhisperX');
    const worker: WhisperXWorker = { home, python: join(home, 'venv', 'bin', 'python'),
        script: process.env.SHOT_MANAGER_WHISPERX_SCRIPT ?? join(process.cwd(), 'scripts', 'whisperx-transcribe.py') };
    try {
        // Setup writes this record last, so an interrupted install reads as missing.
        const record = JSON.parse(await readFile(join(home, 'installed.json'), 'utf8'));
        if (record?.recipe !== whisperxRecipe) throw new Error();
        await access(worker.python, constants.X_OK);
        await access(worker.script, constants.R_OK);
    } catch { missing.push('WhisperX'); }
    return { missing, whisperx: missing.includes('WhisperX') ? undefined : worker };
}

async function digest(path: string, signal: AbortSignal) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
    return hash.digest('hex');
}
const checkedModels = new Set<string>();
export async function verifyWhisperXModels(home: string, signal: AbortSignal) {
    for (const [name, expected] of Object.entries(whisperxModels)) {
        const path = join(home, 'models', name);
        const info = await stat(path, { bigint: true }).catch(() => undefined);
        const identity = [path, info?.dev, info?.ino, info?.size, info?.ctimeNs].join(':');
        if (checkedModels.has(identity)) continue;
        if (!info?.isFile() || await digest(path, signal) !== expected) throw new Error('Invalid WhisperX model checksum. Run Worker setup again.');
        checkedModels.add(identity);
    }
}

interface Token { text: string; t_dtw: number; p?: number }
interface LegacyRecognition { transcription: { text: string; tokens: Token[]; offsets?: { from?: number; to?: number } }[] }
// Times are integer milliseconds from the first frame. A word WhisperX could not align has null times.
export interface AlignedWord { text: string; startMs: number | null; endMs: number | null; score: number | null }
export interface AlignedSegment { startMs: number | null; endMs: number | null; text: string; words: AlignedWord[] }
export interface WhisperXRecognition { engine: 'whisperx'; version: string; segments: AlignedSegment[] }
// end includes the subtitle tail. wordEnd, for WhisperX only, is the last word's aligned end.
interface Cue { text: string; start: number; end: number; wordEnd?: number }
export interface TranscriptResult {
    version: 1; fingerprint: string; recipe: string; buildCommit?: string; recognizerVersion?: string; stream: string; model: string;
    // The channel of stream that was transcribed, from 0. Absent means the first, as in every transcript before 0.23.
    channel?: number;
    durationMs: number; outcome: 'speech' | 'empty'; recognition?: LegacyRecognition | WhisperXRecognition; executableSha256?: string;
    // Other tracks with speech of their own, transcribed in full. track counts every channel of the clip from 1.
    otherTracks?: { track: number; stream: string; channel: number; recognition: WhisperXRecognition }[];
}
// What one channel of the clip holds. track counts every channel of every stream from 1; stream and channel count from 0.
export interface AudioTrack { track: number; stream: string; channel: number; holds: 'speech' | 'copy' | 'sound' | 'silent'; copyOf: number | null; peakDb: number | null; speechMs: number }
export const channelName = (channel = 0) => channel === 0 ? 'left' : channel === 1 ? 'right' : `channel ${channel + 1}`;
const audioSelector = /^0:a:\d{1,3}$/;
const channelIndex = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
export function emptyTranscript(fingerprint: string, durationMs: number): TranscriptResult {
    return { version: 1, fingerprint, recipe: whisperxRecipe, stream: '0:a:0', model: whisperxModelDigest, durationMs, outcome: 'empty' };
}
const isWhisperX = (recognition: TranscriptResult['recognition']): recognition is WhisperXRecognition =>
    (recognition as WhisperXRecognition | undefined)?.engine === 'whisperx';
export function isBracketOnly(text: string): boolean {
    return /^(?:(?:\[[^\[\]]+\]|\([^()]+\))\s*)+$/u.test(text.trim());
}
// whisper.cpp transcripts: each token has one DTW time, so a word's start and end are points, not boundaries.
export function alignedCues(json: LegacyRecognition, durationMs: number, warnings?: string[]): Cue[] {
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
        groupWords(words, cues);
    }
    return finishCues(cues, durationMs, warnings);
}

// Forced alignment has to place every character inside Whisper's segment window, so WhisperX can stretch a
// word over the silence or noise beside it, most often at a pause. A word longer than 600 ms plus 70 ms per
// letter or digit (above the 99th percentile for its length on Library clips) counts at a cue's edge as only
// that long: a cue's first word from its end, and its last word from its start. A cue of one word keeps its
// start, since a stretched word more often runs on into a pause. Words inside a cue keep their times, and the
// transcript itself is unchanged.
export function plausibleWordMs(text: string) {
    return 600 + 70 * Math.max(1, text.match(/[\p{L}\p{N}]/gu)?.length ?? 0);
}
const edgeStart = (word: Cue) => Math.max(word.start, word.end - plausibleWordMs(word.text));
const edgeEnd = (word: Cue) => Math.min(word.end, word.start + plausibleWordMs(word.text));

// Subtitle cues break at a pause of 1.25 s or at 42 characters. With trimEdges, a cue then starts and ends
// on its edge words' plausible times. Breaks still use the aligned times, because a stretched word inside a
// line could hide its pause on either side.
function groupWords(words: Cue[], cues: Cue[], trimEdges = false) {
    let group: Cue | undefined, first: Cue | undefined, last: Cue | undefined;
    const close = () => {
        if (!group || !last || !trimEdges) return;
        if (first === last) group.start = last.start;
        group.end = edgeEnd(last);
    };
    for (const word of words) {
        const line = group ? group.text + ' ' + word.text : word.text;
        if (!group || word.start - group.end >= 1250 || [...line].length > 42) {
            close();
            group = { ...word, start: trimEdges ? edgeStart(word) : word.start };
            first = word;
            cues.push(group);
        } else {
            group.text = line;
            group.end = word.end;
        }
        last = word;
    }
    close();
}

const timeOrNull = (value: unknown) => value === null || (Number.isSafeInteger(value) && (value as number) >= 0);
// WhisperX transcripts: each aligned word has its own start and end. A word without times (WhisperX could
// not align it, for example a number) joins the timed word before it, or the segment's start when it leads.
export function whisperxCues(json: WhisperXRecognition, durationMs: number, warnings?: string[]): Cue[] {
    if (!Array.isArray(json?.segments) || !Number.isSafeInteger(durationMs) || durationMs <= 0)
        throw new Error('Invalid recognition result or picture duration.');
    const cues: Cue[] = [];
    for (const segment of json.segments) {
        if (typeof segment?.text !== 'string' || !Array.isArray(segment.words) || !timeOrNull(segment.startMs) || !timeOrNull(segment.endMs))
            throw new Error('Incomplete WhisperX segment.');
        if (!segment.text.trim() || isBracketOnly(segment.text)) continue;
        const words: Cue[] = [];
        let pending = '';
        for (const word of segment.words) {
            if (typeof word?.text !== 'string' || !timeOrNull(word.startMs) || !timeOrNull(word.endMs) ||
                !(word.score === null || (Number.isFinite(word.score) && word.score >= 0 && word.score <= 1)))
                throw new Error('Invalid WhisperX word.');
            const text = word.text.trim();
            if (!text) continue;
            if (word.startMs === null || word.endMs === null || word.endMs < word.startMs) {
                const previous = words.at(-1);
                if (previous) previous.text += ' ' + text; else pending += (pending ? ' ' : '') + text;
                continue;
            }
            words.push({ text: pending ? pending + ' ' + text : text, start: word.startMs, end: word.endMs });
            pending = '';
        }
        // A segment WhisperX could not align keeps only its recognition times.
        if (pending && !words.length && segment.startMs !== null && segment.endMs !== null && segment.endMs >= segment.startMs)
            words.push({ text: pending, start: segment.startMs, end: segment.endMs });
        else if (pending && !words.length) continue;
        groupWords(words, cues, true);
    }
    return finishCues(cues, durationMs, warnings, true);
}

function finishCues(cues: Cue[], durationMs: number, warnings?: string[], alignedEnds = false): Cue[] {
    // A pause or line break can also split a standalone annotation from dialogue.
    const dialogue: Cue[] = [];
    for (const cue of cues) {
        if (isBracketOnly(cue.text)) continue;
        const previous = dialogue.at(-1);
        // DTW can place several segments on one instant, jump back across segments, or time the
        // last words at or after the end of the picture. Keep their words in recognition order.
        // This is routine handling, so it is not reported as a warning.
        if (previous && (cue.start <= previous.start || cue.start >= durationMs)) {
            previous.text += ' ' + cue.text;
            previous.end = Math.max(previous.end, cue.end);
        } else dialogue.push(cue);
    }
    // Only a first cue can still start at or after the end, and every later cue merged into it.
    const final = dialogue.length > 0 && dialogue[0].start >= durationMs;
    if (final) dialogue[0].start = Math.max(0, durationMs - 400);
    for (const [index, cue] of dialogue.entries()) {
        const wordEnd = cue.end;
        cue.end = Math.min(cue.end + 400, dialogue[index + 1]?.start ?? durationMs, durationMs);
        if (cue.end <= cue.start) throw new Error('Transcript cue alignment falls outside the playable interval.');
        // A zero-length last word keeps the tailed end, so every interval stays non-empty.
        if (alignedEnds) cue.wordEnd = wordEnd > cue.start && wordEnd <= cue.end ? wordEnd : cue.end;
    }
    if (final) warnings?.push('The recognizer timed all dialogue at or after the end of the picture. It is shown as a short subtitle ending with the picture.');
    return dialogue;
}
// Recognized words in order, each with a confidence from 0 to 1. Bracketed annotations are left out.
// WhisperX gives each word's alignment score. For whisper.cpp it is the lowest token probability among
// the word's letter or number tokens, so punctuation does not count.
export function transcriptWords(transcript: TranscriptResult) {
    const words: { text: string; confidence: number | null }[] = [];
    if (isWhisperX(transcript.recognition)) {
        for (const segment of transcript.recognition.segments) {
            if (typeof segment?.text !== 'string' || isBracketOnly(segment.text) || !Array.isArray(segment.words)) continue;
            for (const word of segment.words) {
                const text = typeof word?.text === 'string' ? word.text.trim() : '';
                if (text) words.push({ text, confidence: typeof word.score === 'number' && Number.isFinite(word.score) ? word.score : null });
            }
        }
        return words;
    }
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

// Each recognized segment's text and times, whichever recognizer wrote the transcript.
export function transcriptSegments(transcript: TranscriptResult): { text: string; startMs?: number; endMs?: number }[] {
    const recognition = transcript.recognition;
    if (isWhisperX(recognition)) return (recognition.segments ?? []).map(segment => ({ text: segment?.text,
        startMs: segment?.startMs ?? undefined, endMs: segment?.endMs ?? undefined }));
    return (recognition?.transcription ?? []).map(segment => ({ text: segment?.text,
        startMs: Number.isFinite(segment?.offsets?.from) ? segment.offsets!.from : undefined,
        endMs: Number.isFinite(segment?.offsets?.to) ? segment.offsets!.to : undefined }));
}

export function validateTranscript(data: TranscriptResult, id: string, warnings?: string[]) {
    const legacy = data?.recipe === legacyRecipe;
    if (data?.fingerprint !== id || data.version !== 1 || !audioSelector.test(data.stream) || !(data.channel === undefined || channelIndex(data.channel)) || !Number.isSafeInteger(data.durationMs) || data.durationMs <= 0 ||
        !(legacy ? (data.buildCommit === undefined || data.buildCommit === legacyBuildCommit) && data.model === modelDigest
            : data.recipe === whisperxRecipe && data.model === whisperxModelDigest && data.buildCommit === undefined))
        throw new Error('Invalid or incompatible Library transcript.');
    if (data.otherTracks !== undefined && (!Array.isArray(data.otherTracks) || !data.otherTracks.every(other => Number.isSafeInteger(other?.track) && other.track > 0 &&
        audioSelector.test(other.stream) && channelIndex(other.channel) && isWhisperX(other.recognition) && !!whisperxCues(other.recognition, data.durationMs))))
        throw new Error('Invalid extra tracks in the Library transcript.');
    if (data.outcome === 'empty' && !data.recognition) return [];
    if (!['speech', 'empty'].includes(data.outcome) || !data.recognition || (legacy ? !/^[a-f0-9]{64}$/.test(data.executableSha256 ?? '') || isWhisperX(data.recognition)
        : !isWhisperX(data.recognition) || typeof data.recognition.version !== 'string'))
        throw new Error('Incomplete Library transcript.');
    const cues = isWhisperX(data.recognition) ? whisperxCues(data.recognition, data.durationMs, warnings) : alignedCues(data.recognition, data.durationMs, warnings);
    // Earlier Workers published standalone sound descriptions as speech.
    if (data.outcome === 'speech' && !cues.length && transcriptSegments(data).some(segment => isBracketOnly(segment.text))) return cues;
    if ((data.outcome === 'speech') !== !!cues.length)
        throw new Error('Published transcript outcome disagrees with the aligned cues.');
    return cues;
}

export async function extractPictureAudio(input: string, wav: string, pictureStart: number, samples: number, signal: AbortSignal, rate = 16000, native = false,
    source: { stream: string; channel: number } = { stream: '0:a:0', channel: 0 }) {
    if (!Number.isFinite(pictureStart) || !Number.isSafeInteger(samples) || samples <= 0) throw new Error('Unknown picture timing.');
    const filter = `pan=mono|c0=c${source.channel},asetpts=PTS-(${pictureStart})/TB,aresample=${rate}:async=1:min_comp=0:min_hard_comp=0:first_pts=0,apad,atrim=end_sample=${samples}`;
    await execute('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-n', '-protocol_whitelist', 'file', '-copyts', '-i', input,
        '-map', source.stream, '-af', filter, '-ac', '1', '-c:a', native ? 'pcm_s24le' : 'pcm_s16le', wav], { signal });
    const { stdout } = await execute('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries',
        'stream=duration_ts,time_base', '-of', 'json', wav], { signal });
    const stream = JSON.parse(stdout).streams?.[0];
    if (stream?.time_base !== '1/' + rate || Number(stream.duration_ts) !== samples)
        throw new Error('Extracted audio does not cover the playable picture.');
}

// Every audio stream with all its channels, as one 16 kHz WAV each, aligned to the picture like extractPictureAudio.
export async function extractStreams(input: string, wavs: string[], pictureStart: number, durationSeconds: number, signal: AbortSignal) {
    const samples = Math.round(durationSeconds * 16000);
    if (!Number.isFinite(pictureStart) || !Number.isSafeInteger(samples) || samples <= 0) throw new Error('Unknown picture timing.');
    const filter = `asetpts=PTS-(${pictureStart})/TB,aresample=16000:async=1:min_comp=0:min_hard_comp=0:first_pts=0,apad,atrim=end_sample=${samples}`;
    await execute('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-n', '-protocol_whitelist', 'file', '-copyts', '-i', input,
        ...wavs.flatMap((wav, stream) => ['-map', `0:a:${stream}`, '-af', filter, '-c:a', 'pcm_s16le', wav])], { signal });
}

// What each channel holds, checked quickly without transcribing. WAVs come from extractStreams, in stream order.
export async function labelTracks(wavs: string[], channels: number, output: string, worker: WhisperXWorker, signal: AbortSignal): Promise<AudioTrack[]> {
    await execute(worker.python, ['-I', worker.script, '--tracks', output, ...wavs], { signal, maxBuffer: 32 * 1024 * 1024 });
    const tracks: AudioTrack[] = JSON.parse(await readFile(output, 'utf8'))?.tracks;
    if (!Array.isArray(tracks) || tracks.length !== channels || !tracks.every((item, index) => item?.track === index + 1 && audioSelector.test(item.stream) &&
        channelIndex(item.channel) && ['speech', 'copy', 'sound', 'silent'].includes(item.holds) &&
        (item.holds === 'copy') === (Number.isSafeInteger(item.copyOf) && item.copyOf! > 0 && item.copyOf! < item.track)))
        throw new Error('Unexpected audio track check output.');
    return tracks;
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

// Recognize a 16 kHz mono WAV with WhisperX. The script writes its JSON to output, which the caller's scratch folder owns.
export async function recognizeAudio(wav: string, result: TranscriptResult, output: string, worker: WhisperXWorker, signal: AbortSignal) {
    await execute(worker.python, ['-I', worker.script, worker.home, wav, output],
        { signal, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, PYTHONWARNINGS: 'ignore', TOKENIZERS_PARALLELISM: 'false' } }).catch(error => {
        signal.throwIfAborted();
        const detail = String(error.stderr ?? '').trim().split('\n').filter(line => !/warn/i.test(line)).at(-1);
        throw new Error('WhisperX transcription failed: ' + (detail || error.message));
    });
    if ((await stat(output)).size > transcriptSizeLimit) throw new Error('WhisperX output exceeds the supported transcript size.');
    const recognition: WhisperXRecognition = JSON.parse(await readFile(output, 'utf8'));
    if (!isWhisperX(recognition) || typeof recognition.version !== 'string') throw new Error('Unexpected WhisperX output.');
    result.recognition = recognition;
    result.recognizerVersion = 'whisperx ' + recognition.version;
    if (whisperxCues(recognition, result.durationMs).length) result.outcome = 'speech';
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
