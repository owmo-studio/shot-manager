import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { open, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { inspectProxySource } from './proxyMedia';
import { analyzeSound } from './soundAnalysis';
import { emptyTranscript, extractPictureAudio, packetPictureInterval, recognizeAudio, validateTranscript,
    type TranscriptResult } from './transcript';
import { TranscriptAnalyzer, visionModel } from './transcriptAnalysis';
import { validTagSelection, type Evidence, type Synthesis } from './tagJudge';

const execute = promisify(execFile);
export const analysisRecipe = 'shot-analysis-v1';
export interface SoundWindow { startMs: number; endMs: number; labels: { label: string; score: number }[] }
interface Frame { timeMs: number; description: string }
interface Stage<T> { status: 'complete' | 'failed'; model: string; result?: T; warnings?: string[]; error?: string }
export interface Insights {
    version: 1; recipe: string; fingerprint: string; proxyIdentity: string; durationMs: number; audio?: { stream: '0:a:0'; channel: 'left'; sampleRateHz: number };
    timebase: 'milliseconds-from-first-picture'; status: 'partial' | 'complete' | 'complete-with-warnings';
    dialogue?: Stage<{ outcome: 'speech' | 'no-spoken-dialogue' | 'no-audio-stream'; cues: { startMs: number; endMs: number; text: string }[] }>;
    sounds?: Stage<{ outcome: 'findings' | 'no-findings' | 'no-audio-stream'; windows: SoundWindow[] }>;
    visual?: Stage<{ frames: Frame[] }>; synthesis?: Stage<Synthesis>;
    warnings: string[];
}

export async function proxyIdentity(path: string) {
    const file = await open(path, constants.O_NOFOLLOW | constants.O_RDONLY | constants.O_NONBLOCK);
    const info = await file.stat({bigint: true}).finally(() => file.close());
    if (!info.isFile() || !info.size) throw new Error('Verified Library proxy required.');
    // Device numbers are local to the mounting Mac. The server file ID, size and modification time identify the published generation.
    return [BigInt.asUintN(64, info.ino), info.size, info.mtimeNs].join(':');
}

export function isComplete(insights: Insights, id: string, identity: string) {
    if (insights?.version !== 1 || insights.recipe !== analysisRecipe || insights.fingerprint !== id ||
        insights.proxyIdentity !== identity || !['complete', 'complete-with-warnings'].includes(insights.status) ||
        insights.timebase !== 'milliseconds-from-first-picture' || !Number.isSafeInteger(insights.durationMs) || insights.durationMs <= 0 ||
        ![insights.dialogue, insights.sounds, insights.visual, insights.synthesis].every(stage => stage?.status === 'complete')) return false;

    const dialogue = insights.dialogue?.result, sounds = insights.sounds?.result;
    const frames = insights.visual?.result?.frames, synthesis = insights.synthesis?.result;
    const text = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
    const time = (ms: number) => Number.isSafeInteger(ms) && ms >= 0 && ms <= insights.durationMs;
    const interval = (start: number, end: number) => time(start) && time(end) && start < end;
    if (!Array.isArray(dialogue?.cues) || !['speech','no-spoken-dialogue','no-audio-stream'].includes(dialogue.outcome) ||
        (dialogue.outcome === 'speech') !== (dialogue.cues.length > 0) ||
        !dialogue.cues.every(cue => cue && interval(cue.startMs, cue.endMs) && text(cue.text))) return false;
    if (!Array.isArray(sounds?.windows) || !['findings','no-findings','no-audio-stream'].includes(sounds.outcome) ||
        (sounds.outcome === 'findings') !== (sounds.windows.length > 0) ||
        !sounds.windows.every(window => window && interval(window.startMs, window.endMs) && Array.isArray(window.labels) &&
            window.labels.length > 0 && window.labels.every(label => label && text(label.label) &&
                Number.isFinite(label.score) && label.score >= 0 && label.score <= 1))) return false;
    if (!Array.isArray(frames) || !frames.length || !frames.every(frame =>
        frame && time(frame.timeMs) && frame.timeMs < insights.durationMs && text(frame.description))) return false;

    const evidenceCounts = {dialogue: dialogue.cues.length, sounds: sounds.windows.length, visual: frames.length};
    return Array.isArray(synthesis?.tags) && synthesis.tags.every(text) &&
        Array.isArray(synthesis.findings) && synthesis.findings.every(finding =>
            finding && Number.isSafeInteger(finding.index) && finding.index >= 0 && finding.index < evidenceCounts[finding.source] &&
            (finding.endIndex === undefined || (Number.isSafeInteger(finding.endIndex) && finding.endIndex >= finding.index &&
                finding.endIndex < evidenceCounts[finding.source]))) && validTagSelection(synthesis);
}

// FFmpeg limits expression nesting. Branch on the sorted frame numbers so even
// long, variable-rate shots need only logarithmic nesting and comparisons.
function frameSelection(indices: number[], first = 0, last = indices.length): string {
    if (last - first === 1) return `eq(n,${indices[first]})`;
    const mid = Math.floor((first + last) / 2);
    return `if(lt(n,${indices[mid]}),${frameSelection(indices, first, mid)},${frameSelection(indices, mid, last)})`;
}

async function extractFrames(input: string, scratch: string, duration: number, start: number, signal: AbortSignal) {
    // Select the frame actually on screen at each sample time, including held VFR frames.
    const { stdout } = await execute('ffprobe', ['-v','error','-select_streams','v:0','-show_entries',
        'frame=best_effort_timestamp_time','-of','csv=p=0',input], { signal, maxBuffer: 64 * 1024 * 1024 });
    const times = stdout.split(/\r?\n/).map(line => line.split(',')[0]).filter(Boolean).map(Number);
    if (!times.length || times.some(time => !Number.isFinite(time))) throw new Error('Unknown frame timestamps.');
    const indices = new Set<number>();
    let frame = 0;
    for (let point = duration < 5 ? duration / 2 : 0; point < duration; point += 5) {
        while (frame + 1 < times.length && times[frame + 1] <= start + point + 0.000001) frame++;
        indices.add(frame);
    }
    const selected = [...indices];
    if (!selected.length) throw new Error('No playable frames to sample.');
    const filter = join(scratch, 'frame-selection.ffgraph');
    await writeFile(filter, `select='${frameSelection(selected)}',scale='min(960,iw)':-2`, {flag:'wx', signal});
    const warnings: string[] = [];
    try {
        await execute('ffmpeg', ['-nostdin','-v','error','-n','-i',input,'-map','0:v:0','-/filter:v',filter,
            '-fps_mode','passthrough','-q:v','3',join(scratch,'frame-%06d.jpg')], { signal });
    } catch (error) {
        signal.throwIfAborted();
        if (!await stat(join(scratch,'frame-000001.jpg')).then(file => file.size > 0, () => false)) throw error;
        warnings.push('Frame extraction ended early. Remaining samples are recorded individually.');
    }
    const frames = selected.map((index, i) => ({ timeMs: Math.max(0, Math.round((times[index] - start) * 1000)),
        path: join(scratch, 'frame-' + String(i + 1).padStart(6,'0') + '.jpg') }));
    return {frames, warnings};
}

export async function analyzeShot(options: {
    input: string; id: string; identity: string; scratch: string; previous?: Insights; transcript?: TranscriptResult;
    analyzer: TranscriptAnalyzer; python: string; whisper: {cli: string; model: string}; signal: AbortSignal;
    publish: (role: 'transcript' | 'insights', value: TranscriptResult | Insights) => Promise<void>;
    progress: (value: number, stage: string) => void;
}) {
    const { input, id, identity, scratch, analyzer, signal, publish, progress } = options;
    const source = await inspectProxySource(input, signal);
    const timing = Number.isFinite(source.pictureStart) && source.durationSeconds > 0 ? source : await packetPictureInterval(input, signal);
    const duration = timing.durationSeconds, durationMs = Math.round(duration * 1000);
    const previous = options.previous;
    const report: Insights = previous?.version === 1 && previous.recipe === analysisRecipe && previous.fingerprint === id &&
        previous.proxyIdentity === identity ? previous : { version: 1, recipe: analysisRecipe, fingerprint: id, proxyIdentity: identity,
            durationMs, timebase: 'milliseconds-from-first-picture', status: 'partial', warnings: [] };
    if (source.hasAudio) report.audio = {stream:'0:a:0', channel:'left', sampleRateHz:source.audioRate};
    const visualRecipe = analyzer.modelIdentity(visionModel);
    const textRecipe = analyzer.modelIdentity('qwen3:4b-instruct');
    if (report.visual && report.visual.model !== visualRecipe) {
        delete report.visual;
        delete report.synthesis;
    }
    if (report.synthesis?.model !== textRecipe || !report.synthesis.result?.tagJudge || !options.transcript) delete report.synthesis;
    report.status = 'partial';
    const checkpoint = () => publish('insights', report);
    const message = (error: unknown) => error instanceof Error ? error.message : String(error);
    const failure = (model: string, error: unknown) => { signal.throwIfAborted(); return { status: 'failed' as const, model, error: message(error) }; };
    let audioError: unknown, frameError: unknown;
    let samples: Awaited<ReturnType<typeof extractFrames>> = {frames:[], warnings:[]};
    const wav = join(scratch, 'left.wav');
    const needsSpeech = report.dialogue?.status !== 'complete' || !options.transcript;
    progress(2, 'Extracting media');
    if (source.hasAudio && (needsSpeech || report.sounds?.status !== 'complete')) {
        try {
            if (!Number.isSafeInteger(source.audioRate) || source.audioRate <= 0) throw new Error('Unknown proxy audio sample rate.');
            await extractPictureAudio(input, wav, timing.pictureStart, Math.round(duration * source.audioRate), signal, source.audioRate, true);
        } catch (error) { audioError = error; signal.throwIfAborted(); }
    }
    if (report.visual?.status !== 'complete') {
        try { samples = await extractFrames(input, scratch, duration, timing.pictureStart, signal); }
        catch (error) { frameError = error; signal.throwIfAborted(); }
    }
    if (needsSpeech) {
        progress(15, 'Transcribing dialogue');
        const model = 'whisper.cpp/small.en-dtw-v1';
        try {
            if (audioError) throw audioError;
            const transcript = emptyTranscript(id, durationMs);
            if (source.hasAudio) {
                const mono16 = join(scratch, 'whisper.wav');
                await execute('ffmpeg', ['-nostdin','-v','error','-n','-i',wav,'-ar','16000','-c:a','pcm_s16le',mono16], {signal});
                await recognizeAudio(mono16, transcript, join(scratch,'recognition'), options.whisper.cli, options.whisper.model, signal);
            }
            const warnings: string[] = [];
            const cues = validateTranscript(transcript, id, warnings).map(cue => ({ startMs: cue.start, endMs: cue.end, text: cue.text }));
            await publish('transcript', transcript);
            report.dialogue = { status: 'complete', model, ...(warnings.length ? {warnings} : {}), result: {outcome: !source.hasAudio ? 'no-audio-stream' : cues.length ? 'speech' : 'no-spoken-dialogue', cues} };
        } catch (error) { report.dialogue = failure(model, error); }
        await checkpoint();
    }
    if (report.sounds?.status !== 'complete') {
        progress(35, 'Identifying sounds');
        const model = 'google/yamnet/1';
        try {
            if (audioError) throw audioError;
            const windows = source.hasAudio ? await analyzeSound(wav, signal, options.python) : [];
            report.sounds = { status: 'complete', model, result: {outcome: !source.hasAudio ? 'no-audio-stream' : windows.length ? 'findings' : 'no-findings', windows} };
        } catch (error) { report.sounds = failure(model, error); }
        await checkpoint();
    }
    if (report.visual?.status !== 'complete') {
        const {frames, warnings} = samples;
        const observations: Frame[] = [];
        try {
            if (frameError) throw frameError;
            for (const [index, frame] of frames.entries()) {
                progress(Math.round(50 + 35 * index / frames.length), 'Inspecting frame ' + (index + 1) + ' of ' + frames.length);
                try { observations.push({ timeMs: frame.timeMs, description: await analyzer.describeFrame(frame.path, signal) }); }
                catch (error) { signal.throwIfAborted(); warnings.push('Frame at ' + frame.timeMs + ' ms: ' + message(error)); }
            }
            if (!observations.length) throw new Error(warnings.join(' ') || 'No frame could be inspected.');
            report.visual = {status: 'complete', model: visualRecipe, result: {frames: observations}, warnings};
        } catch (error) { report.visual = failure(visualRecipe, error); }
        await checkpoint();
    }
    const incomplete = [report.dialogue, report.sounds, report.visual].filter(stage => stage?.status !== 'complete');
    if (incomplete.length) throw new Error(incomplete.map(stage => stage?.error).join(' '));
    if (report.synthesis?.status !== 'complete') {
        progress(90, 'Selecting shot tags');
        const model = textRecipe;
        try {
            const evidence: Evidence[] = [];
            const cues = report.dialogue!.result!.cues;
            for (const [index, cue] of cues.entries()) {
                const passage = evidence.at(-1);
                if (passage && cue.startMs - cues[index - 1].endMs < 2200 && cue.endMs - cues[passage.index].startMs <= 12000) {
                    passage.text += ' ' + cue.text;
                    passage.endIndex = index;
                } else evidence.push({source: 'dialogue', index, text: cue.text});
            }
            const strongest = new Map<string, {score: number; index: number}>();
            for (const [index, window] of report.sounds!.result!.windows.entries()) for (const {label, score} of window.labels) {
                if (score >= .35 && !['Speech','Silence'].includes(label) && score > (strongest.get(label)?.score ?? 0))
                    strongest.set(label, {score, index});
            }
            for (const [label, {score, index}] of strongest) evidence.push({source: 'sounds', index, text: 'Possible ' + label + ' (score ' + score + '). Competing labels for the same window: ' + report.sounds!.result!.windows[index].labels.map(item => item.label + ' ' + item.score).join(', ')});
            for (const [index, frame] of report.visual!.result!.frames.entries()) evidence.push({source: 'visual', index, text: frame.description});
            report.synthesis = {status: 'complete', model, result: await analyzer.summarize(evidence, signal)};

        } catch (error) { report.synthesis = failure(model, error); }
    }
    report.warnings = [...(report.dialogue?.warnings ?? []), ...(report.visual?.warnings ?? [])];
    if (report.synthesis.status === 'complete') report.status = report.warnings.length ? 'complete-with-warnings' : 'complete';
    progress(98, 'Publishing Insights');
    await checkpoint();
    if (report.synthesis.status === 'failed') throw new Error(report.synthesis.error);
    return report;
}
