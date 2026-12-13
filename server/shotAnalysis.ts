import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { extractFrames, visualSamplingMethod, type SampleSpan } from './visualSampling';
import { inspectProxySource } from './proxyMedia';
import { analyzeSound } from './soundAnalysis';
import { emptyTranscript, extractPictureAudio, packetPictureInterval, recognizeAudio, validateTranscript,
    type TranscriptResult } from './transcript';
import { TranscriptAnalyzer, visionModel } from './transcriptAnalysis';
import { validTagSelection, type Evidence, type Synthesis } from './tagJudge';
import { closeReadOnly } from './fileHandles';

const execute = promisify(execFile);
export const analysisRecipe = 'shot-analysis-v1';
export interface SoundWindow { startMs: number; endMs: number; labels: { label: string; score: number }[] }
interface Frame {
    timeMs: number;
    sampleSpanMs?: SampleSpan;
    description: string;
    framing?: string | null;
    angle?: string | null;
}
interface VisualResult { sampling?: string; frames: Frame[] }

// A completed denser adaptive pass remains valid evidence when resuming a shot.
function isAdaptiveSampling(method?: string) {
    return method === visualSamplingMethod || method === 'adaptive-2hz-1-per-second-v2' || method === 'adaptive-2hz-1-per-second-v1' || method === 'adaptive-2hz-v1';
}
// Audio-only clips have black-video proxies, so vision is skipped and records no frames.
export const audioOnlySampling = 'audio-only-v1';
function validVisualFrames(result: VisualResult | undefined, durationMs: number, allowLegacy: boolean) {
    if (result?.sampling === audioOnlySampling) return Array.isArray(result.frames) && result.frames.length === 0;
    if (!Array.isArray(result?.frames) || result.frames.length === 0) return false;
    const frameTime = (value: number) => Number.isSafeInteger(value) && value >= 0 && value < durationMs;
    const descriptor = (value: unknown) => value === null || (typeof value === 'string' && value.trim().length > 0);
    return result.frames.every(frame => {
        if (!frame || !frameTime(frame.timeMs) || typeof frame.description !== 'string' || !frame.description.trim()) return false;
        const legacy = allowLegacy && frame.framing === undefined && frame.angle === undefined;
        if (!legacy && !(descriptor(frame.framing) && descriptor(frame.angle))) return false;
        const span = frame.sampleSpanMs;
        if (span === undefined) return !isAdaptiveSampling(result.sampling);
        return Array.isArray(span) && span.length === 2 && span.every(frameTime) && span[0] <= frame.timeMs && frame.timeMs <= span[1];
    });
}

interface Stage<T> { status: 'complete' | 'failed'; model: string; result?: T; warnings?: string[]; error?: string }
export interface Insights {
    version: 1; recipe: string; fingerprint: string; proxyIdentity: string; durationMs: number; audio?: { stream: '0:a:0'; channel: 'left'; sampleRateHz: number };
    timebase: 'milliseconds-from-first-picture'; status: 'partial' | 'complete' | 'complete-with-warnings';
    dialogue?: Stage<{ outcome: 'speech' | 'no-spoken-dialogue' | 'no-audio-stream'; cues: { startMs: number; endMs: number; text: string }[] }>;
    sounds?: Stage<{ outcome: 'findings' | 'no-findings' | 'no-audio-stream'; windows: SoundWindow[] }>;
    visual?: Stage<VisualResult>; synthesis?: Stage<Synthesis>;
    warnings: string[];
}

export async function proxyIdentity(path: string) {
    const file = await open(path, constants.O_NOFOLLOW | constants.O_RDONLY | constants.O_NONBLOCK);
    const info = await file.stat({bigint: true}).finally(() => closeReadOnly(file));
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
    const synthesis = insights.synthesis?.result;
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
    if (!validVisualFrames(insights.visual?.result, insights.durationMs, true)) return false;

    const evidenceCounts = {dialogue: dialogue.cues.length, sounds: sounds.windows.length, visual: insights.visual!.result!.frames.length};
    return Array.isArray(synthesis?.tags) && synthesis.tags.every(text) &&
        Array.isArray(synthesis.findings) && synthesis.findings.every(finding =>
            finding && Number.isSafeInteger(finding.index) && finding.index >= 0 && finding.index < evidenceCounts[finding.source] &&
            (finding.endIndex === undefined || (Number.isSafeInteger(finding.endIndex) && finding.endIndex >= finding.index &&
                finding.endIndex < evidenceCounts[finding.source]))) && validTagSelection(synthesis);
}

export async function analyzeShot(options: {
    input: string; id: string; identity: string; scratch: string; previous?: Insights; transcript?: TranscriptResult; audioOnly?: boolean;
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
    // An already finished legacy shot remains exportable. When actually resuming
    // analysis, don't reuse a pre-framing visual checkpoint as a new observation.
    if (report.visual && report.visual.result?.sampling !== audioOnlySampling && (report.visual.model !== visualRecipe || !isAdaptiveSampling(report.visual.result?.sampling) ||
        report.visual.status !== 'complete' || !validVisualFrames(report.visual.result, durationMs, false))) {
        delete report.visual;
        delete report.synthesis;
    }
    const skippedVisual = report.visual?.result?.sampling === audioOnlySampling;
    if (!!options.audioOnly !== skippedVisual) { delete report.visual; delete report.synthesis; }
    if (options.audioOnly) report.visual = { status: 'complete', model: 'none', result: { sampling: audioOnlySampling, frames: [] } };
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
                // A runner crash or memory pressure can be transient, so try a failed frame once more. Never retry a stopped job.
                for (let attempt = 1; ; attempt++) {
                    try {
                        const description = await analyzer.describeFrame(frame.path, signal);
                        observations.push({ timeMs: frame.timeMs, sampleSpanMs: frame.sampleSpanMs, ...description });
                    } catch (error) {
                        signal.throwIfAborted();
                        if (attempt < 2) continue;
                        warnings.push('Frame at ' + frame.timeMs + ' ms: ' + message(error));
                    }
                    break;
                }
            }
            if (!observations.length) throw new Error(warnings.join(' ') || 'No frame could be inspected.');
            report.visual = {status: 'complete', model: visualRecipe, result: {sampling: visualSamplingMethod, frames: observations}, warnings};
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
