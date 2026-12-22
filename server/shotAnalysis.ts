import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { extractFrames, visualSamplingMethod, type SampleSpan } from './visualSampling';
import { inspectProxySource } from './proxyMedia';
import { channelName, emptyTranscript, extractPictureAudio, extractStreams, labelTracks, packetPictureInterval, recognizeAudio, validateTranscript, whisperxRecipe,
    type AudioTrack, type TranscriptResult, type WhisperXRecognition, type WhisperXWorker } from './transcript';
import { TranscriptAnalyzer, visionModel } from './transcriptAnalysis';
import { tagJudgeVersion, validTagSelection, type Evidence, type Synthesis } from './tagJudge';
import { closeReadOnly } from './fileHandles';
import { isShotType, type ShotType } from '../shared/shotTypes';

const execute = promisify(execFile);
export const analysisRecipe = 'shot-analysis-v1';
const shotEdgeMs = 5000;
// Analyses before 0.12 also ran a sound classifier. Its windows stay valid evidence for the tags they suggested.
export interface SoundWindow { startMs: number; endMs: number; labels: { label: string; score: number }[] }
interface Frame {
    timeMs: number;
    sampleSpanMs?: SampleSpan;
    description: string;
    shotType?: ShotType;
    // Analyses before 0.14 described framing and angle in free text instead of a shot type.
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
        // Earlier analyses stay readable for Export. Resuming analysis redoes frames without a shot type.
        if (frame.shotType !== undefined || !allowLegacy) { if (!isShotType(frame.shotType)) return false; }
        else if (!(frame.framing === undefined && frame.angle === undefined) && !(descriptor(frame.framing) && descriptor(frame.angle))) return false;
        const span = frame.sampleSpanMs;
        if (span === undefined) return !isAdaptiveSampling(result.sampling);
        return Array.isArray(span) && span.length === 2 && span.every(frameTime) && span[0] <= frame.timeMs && frame.timeMs <= span[1];
    });
}

interface Stage<T> { status: 'complete' | 'failed'; model: string; result?: T; warnings?: string[]; error?: string }
export interface Insights {
    version: 1; recipe: string; fingerprint: string; proxyIdentity: string; durationMs: number; audio?: { stream: string; channel: string; sampleRateHz: number };
    // What every track holds. Absent in analyses before 0.23, and when the check could not run.
    audioTracks?: (AudioTrack & { transcribed: boolean })[];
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
        ![insights.dialogue, insights.visual, insights.synthesis].every(stage => stage?.status === 'complete') ||
        (insights.sounds !== undefined && insights.sounds.status !== 'complete')) return false;

    const dialogue = insights.dialogue?.result, sounds = insights.sounds?.result;
    const synthesis = insights.synthesis?.result;
    const text = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
    const time = (ms: number) => Number.isSafeInteger(ms) && ms >= 0 && ms <= insights.durationMs;
    const interval = (start: number, end: number) => time(start) && time(end) && start < end;
    if (!Array.isArray(dialogue?.cues) || !['speech','no-spoken-dialogue','no-audio-stream'].includes(dialogue.outcome) ||
        (dialogue.outcome === 'speech') !== (dialogue.cues.length > 0) ||
        !dialogue.cues.every(cue => cue && interval(cue.startMs, cue.endMs) && text(cue.text))) return false;
    if (insights.sounds && (!Array.isArray(sounds?.windows) || !['findings','no-findings','no-audio-stream'].includes(sounds.outcome) ||
        (sounds.outcome === 'findings') !== (sounds.windows.length > 0) ||
        !sounds.windows.every(window => window && interval(window.startMs, window.endMs) && Array.isArray(window.labels) &&
            window.labels.length > 0 && window.labels.every(label => label && text(label.label) &&
                Number.isFinite(label.score) && label.score >= 0 && label.score <= 1)))) return false;
    if (!validVisualFrames(insights.visual?.result, insights.durationMs, true)) return false;

    const evidenceCounts = {dialogue: dialogue.cues.length, sounds: sounds?.windows.length ?? 0, visual: insights.visual!.result!.frames.length};
    return Array.isArray(synthesis?.tags) && synthesis.tags.every(text) &&
        Array.isArray(synthesis.findings) && synthesis.findings.every(finding =>
            finding && Number.isSafeInteger(finding.index) && finding.index >= 0 && finding.index < evidenceCounts[finding.source] &&
            (finding.endIndex === undefined || (Number.isSafeInteger(finding.endIndex) && finding.endIndex >= finding.index &&
                finding.endIndex < evidenceCounts[finding.source]))) && validTagSelection(synthesis);
}

export async function analyzeShot(options: {
    input: string; id: string; identity: string; scratch: string; previous?: Insights; transcript?: TranscriptResult; audioOnly?: boolean;
    analyzer: TranscriptAnalyzer; whisperx: WhisperXWorker; signal: AbortSignal;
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
    if (source.hasAudio) report.audio ??= {stream:'0:a:0', channel:'left', sampleRateHz:source.audioRate};
    const visualRecipe = analyzer.modelIdentity(visionModel);
    const textRecipe = analyzer.modelIdentity('qwen3:4b-instruct');
    // An already finished legacy shot remains exportable. When actually resuming
    // analysis, don't reuse a visual checkpoint without shot types as a new observation.
    if (report.visual && report.visual.result?.sampling !== audioOnlySampling && (report.visual.model !== visualRecipe || !isAdaptiveSampling(report.visual.result?.sampling) ||
        report.visual.status !== 'complete' || !validVisualFrames(report.visual.result, durationMs, false))) {
        delete report.visual;
        delete report.synthesis;
    }
    const skippedVisual = report.visual?.result?.sampling === audioOnlySampling;
    if (!!options.audioOnly !== skippedVisual) { delete report.visual; delete report.synthesis; }
    if (options.audioOnly) report.visual = { status: 'complete', model: 'none', result: { sampling: audioOnlySampling, frames: [] } };
    // Tags chosen under earlier tagging rules are chosen again when the shot is analysed.
    if (report.synthesis?.model !== textRecipe || report.synthesis.result?.tagJudge?.version !== tagJudgeVersion || !options.transcript) delete report.synthesis;
    // Sound classification is retired. Keep a resumed shot's windows only while its tags still cite them.
    if (!report.synthesis) delete report.sounds;
    report.status = 'partial';
    const checkpoint = () => publish('insights', report);
    const message = (error: unknown) => error instanceof Error ? error.message : String(error);
    const failure = (model: string, error: unknown) => { signal.throwIfAborted(); return { status: 'failed' as const, model, error: message(error) }; };
    const streamRate = (track: { stream: string }) => source.audioStreams[Number(track.stream.split(':')[2])]?.rate;
    let frameError: unknown;
    let samples: Awaited<ReturnType<typeof extractFrames>> = {frames:[], warnings:[]};
    const trackWarnings: string[] = [];
    // The main transcript comes from track 1, as before, unless only another track has speech.
    // Every other track with speech of its own is transcribed too. A safety copy is not.
    let main: Pick<AudioTrack, 'track' | 'stream' | 'channel'> = { track: 1, stream: '0:a:0', channel: 0 };
    let others: AudioTrack[] = [];
    const needsSpeech = report.dialogue?.status !== 'complete' || !options.transcript;
    progress(2, 'Extracting media');
    if (source.hasAudio && needsSpeech) {
        delete report.audioTracks;
        const wavs = source.audioStreams.map((_, stream) => join(scratch, `stream-${stream}.wav`));
        try {
            await extractStreams(input, wavs, timing.pictureStart, duration, signal);
            progress(8, 'Checking audio tracks');
            const tracks = await labelTracks(wavs, source.audioStreams.reduce((sum, stream) => sum + stream.channels, 0), join(scratch, 'tracks.json'), options.whisperx, signal);
            const speech = tracks.filter(track => track.holds === 'speech');
            main = speech.find(track => track.track === 1) ?? speech[0] ?? tracks[0];
            others = speech.filter(track => track.track !== main.track);
            report.audioTracks = tracks.map(track => ({ ...track, transcribed: track.track === main.track || others.includes(track) }));
        } catch (error) {
            // Never lose the main transcript to this check.
            signal.throwIfAborted();
            trackWarnings.push('Only audio track 1 was checked for speech, because the check of every track failed: ' + message(error));
        } finally { await Promise.all(wavs.map(path => rm(path, { force: true }))); }
        report.audio = { stream: main.stream, channel: channelName(main.channel), sampleRateHz: streamRate(main) };
    }
    if (report.visual?.status !== 'complete') {
        try { samples = await extractFrames(input, scratch, duration, timing.pictureStart, signal); }
        catch (error) { frameError = error; signal.throwIfAborted(); }
    }
    if (needsSpeech) {
        progress(15, 'Transcribing dialogue');
        const model = whisperxRecipe;
        try {
            const transcript = emptyTranscript(id, durationMs);
            const recognize = async (track: typeof main, result: TranscriptResult) => {
                const rate = streamRate(track);
                if (!Number.isSafeInteger(rate) || rate <= 0) throw new Error('Unknown proxy audio sample rate.');
                const wav = join(scratch, `track-${track.track}.wav`), mono16 = join(scratch, `track-${track.track}-16k.wav`);
                await extractPictureAudio(input, wav, timing.pictureStart, Math.round(duration * rate), signal, rate, true, track);
                await execute('ffmpeg', ['-nostdin','-v','error','-n','-i',wav,'-ar','16000','-c:a','pcm_s16le',mono16], {signal});
                await rm(wav);
                try { await recognizeAudio(mono16, result, join(scratch, `recognition-${track.track}.json`), options.whisperx, signal); }
                finally { await rm(mono16, { force: true }); }
            };
            if (source.hasAudio) {
                transcript.stream = main.stream;
                if (main.channel) transcript.channel = main.channel;
                await recognize(main, transcript);
                for (const [index, track] of others.entries()) {
                    progress(15 + Math.round(35 * (index + 1) / (others.length + 1)), `Transcribing dialogue on track ${track.track}`);
                    const result = emptyTranscript(id, durationMs);
                    try { await recognize(track, result); } catch (error) {
                        // The main transcript stands on its own, so a problem track is reported rather than holding the shot.
                        signal.throwIfAborted();
                        trackWarnings.push(`Track ${track.track} has speech that could not be transcribed: ${message(error)}`);
                        report.audioTracks!.find(item => item.track === track.track)!.transcribed = false;
                        continue;
                    }
                    if (result.outcome === 'speech') (transcript.otherTracks ??= []).push({ track: track.track, stream: track.stream, channel: track.channel, recognition: result.recognition as WhisperXRecognition });
                }
            }
            const warnings = [...trackWarnings];
            const cues = validateTranscript(transcript, id, warnings).map(cue => ({ startMs: cue.start, endMs: cue.end, text: cue.text }));
            await publish('transcript', transcript);
            report.dialogue = { status: 'complete', model, ...(warnings.length ? {warnings} : {}), result: {outcome: !source.hasAudio ? 'no-audio-stream' : cues.length ? 'speech' : 'no-spoken-dialogue', cues} };
        } catch (error) { report.dialogue = failure(model, error); }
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
    const incomplete = [report.dialogue, report.visual].filter(stage => stage?.status !== 'complete');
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
            // Starting and stopping cameras leaves a few seconds of setup and chatter at each end of a shot.
            // Evidence wholly within them is marked edge and weighs less in tagging.
            const edgeMs = Math.min(shotEdgeMs, durationMs * 0.15);
            const atEdge = (startMs: number, endMs: number) => endMs <= edgeMs || startMs >= durationMs - edgeMs;
            for (const row of evidence) if (atEdge(cues[row.index].startMs, cues[row.endIndex ?? row.index].endMs)) row.edge = true;
            for (const [index, frame] of report.visual!.result!.frames.entries())
                evidence.push({source: 'visual', index, text: frame.description, ...(atEdge(frame.timeMs, frame.timeMs) ? {edge: true as const} : {})});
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
