// The digest is the curated first read for an editing agent. It is rebuilt from
// Library records at each Export and references only files in the export folder.
import { version } from '../package.json';
import type { LibraryMetadata } from '../shared/library';
import type { ClipAttributes } from '../shared/organization';
import type { EmbeddedMetadata, VideoMetadata } from '../shared/shots';
import type { SourceTiming } from './exportPlan';
import type { Insights } from './shotAnalysis';

export const digestSchema = 'shot-manager/agent-digest';
export const digestSchemaVersion = 1;
// Discovery stores the original's FFprobe output under this snapshot label.
const containerSection = 'Container and stream metadata';
// Visual sampling checks a half-second grid. A sampled run lasts until the next check.
const visualSampleMs = 500;
// A pause this long ends a sentence even without closing punctuation.
const sentencePauseMs = 2000;
const sentenceEnd = /[.!?…]["'”’)\]]*$/u;

type Frame = NonNullable<NonNullable<Insights['visual']>['result']>['frames'][number];
type Cue = NonNullable<NonNullable<Insights['dialogue']>['result']>['cues'][number];
export interface DigestPaths { media: string; proxy: string | null; subtitles: string | null; transcript: string | null; frames: string | null }
export interface DigestAudioStream {
    index: number; selector: string; codec: string | null; channels: number | null; channelLayout: string | null;
    sampleRateHz: number | null; title: string | null; analysed: boolean;
}
export interface DigestClip {
    originalFilename: string;
    exportedAt: string;
    attributes: ClipAttributes;
    recorded: { at: string; source: LibraryMetadata['dateSource']; confidence: LibraryMetadata['dateConfidence'] };
    technical: {
        device: string | null; durationMs: number;
        frameRate: { fps: number | null; rational: string | null; mode: VideoMetadata['frameRate']['mode'] };
        resolution: { width: number | null; height: number | null };
    };
    time: { startTimecode: string | null; timecodeRate: string | null; dropFrame: boolean | null };
    audio: { analysed: { stream: string; channel: string } | null; streams: DigestAudioStream[] | null };
    analysis: { status: Insights['status']; warnings: string[] };
    dialogue: { outcome: string | null; sentences: { startMs: number; endMs: number; text: string }[] };
    visual: { spans: { startMs: number; endMs: number; frameMs: number; description: string; framing: string | null; angle: string | null; frame: string | null }[] };
    paths: DigestPaths;
    warnings: string[];
}
export interface Digest {
    schema: typeof digestSchema;
    schemaVersion: typeof digestSchemaVersion;
    generator: string;
    exportedAt: string;
    readingOrder: string[];
    conventions: Record<string, string>;
    scope: { identities: string[]; projects: string[] };
    clips: Record<string, DigestClip>;
    warnings: string[];
}

const readingOrder = [
    'Read Context/digest.json first. It lists every exported clip with its attributes, technical facts, dialogue sentences and visual spans.',
    "Open a clip's Transcripts/ file, and its frames when paths.frames is set, only when the script needs that clip.",
    'Use Media/ for review and assembly. Context/resolve-import.csv carries the same clip attributes into DaVinci Resolve.',
];
const conventions = {
    paths: 'Every path is relative to the export folder, the folder that contains Context/. A null path means the file was not exported.',
    clips: 'Clips are keyed by fingerprint, the identifier in their exported filenames, and listed in recording order.',
    time: 'Digest times are milliseconds from the clip\'s first frame. time.startTimecode, time.timecodeRate and time.dropFrame give the source timecode, or null when unknown. Subtitle files keep the source timecode offset for Resolve and start at 00:00:00 when startTimecode is null.',
    recorded: 'recorded.at and its confidence are for ordering clips only.',
    dialogue: 'Sentences join the analysed subtitle cues at closing punctuation or a pause of 2 s or more. Each end includes a short tail of up to 400 ms after the last word, as in the subtitles.',
    visual: 'Each span is a visually stable run described from its frame at frameMs. Gaps between spans were not described.',
    audio: 'audio.streams lists every audio stream in the original, with selector as an FFmpeg stream specifier. Analysis and transcripts use only the stream and channel in audio.analysed. Other streams, for example a separate music track, were not analysed.',
    transcripts: "Transcripts/<fingerprint>.json is the complete whisper.cpp output for the analysed audio. Token offsets are milliseconds from the clip's first frame, and t_dtw word times are in 10 ms units, so t_dtw × 10 is milliseconds. Bracketed tokens such as [_BEG_] are recognizer markers, not speech.",
    metadataScope: 'Written attributes (notes, tags, scene and other free text) describe only their own clip, shot or take. They never refer to other clips. The only relationships between clips are recording date and time and the project, sequence, shot, take and camera grouping.',
    warnings: 'Top-level warnings come from the most recent export session. Each clip keeps its own warnings.',
};

function attributes(metadata: ClipAttributes): ClipAttributes {
    return { identity: metadata.identity, project: metadata.project, sequence: metadata.sequence, shot: metadata.shot,
        take: metadata.take, camera: metadata.camera, rank: metadata.rank, scene: metadata.scene, notes: metadata.notes, tags: [...metadata.tags] };
}

// Read the original's audio streams from FFprobe output recorded at Commit.
export function audioStreams(sections: EmbeddedMetadata[], analysed: boolean): DigestAudioStream[] | null {
    const section = sections.find(item => item.label === containerSection && item.format === 'json');
    if (!section) return null;
    let streams: unknown;
    try { streams = JSON.parse(section.text)?.streams; } catch { return null; }
    if (!Array.isArray(streams)) return null;
    const text = (value: unknown) => typeof value === 'string' && value.trim() ? value : null;
    const count = (value: unknown) => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;
    return streams.filter(stream => stream?.codec_type === 'audio').map((stream, position) => ({
        index: Number(stream.index), selector: `0:a:${position}`, codec: text(stream.codec_name), channels: count(stream.channels),
        channelLayout: text(stream.channel_layout), sampleRateHz: count(stream.sample_rate), title: text(stream.tags?.title),
        analysed: analysed && position === 0,
    }));
}

function sentences(cues: Cue[]) {
    const result: { startMs: number; endMs: number; text: string }[] = [];
    let open = false;
    for (const cue of cues) {
        const text = cue.text.trim(), last = result.at(-1);
        if (last && open && cue.startMs - last.endMs < sentencePauseMs) { last.text += ' ' + text; last.endMs = cue.endMs; }
        else result.push({ startMs: cue.startMs, endMs: cue.endMs, text });
        open = !sentenceEnd.test(text);
    }
    return result;
}

function visualSpans(frames: Frame[], durationMs: number) {
    const ordered = [...frames].sort((a, b) => a.timeMs - b.timeMs);
    const starts = ordered.map(frame => frame.sampleSpanMs?.[0] ?? frame.timeMs);
    return ordered.map((frame, index) => {
        const end = Math.min(starts[index + 1] ?? durationMs, durationMs, frame.sampleSpanMs ? frame.sampleSpanMs[1] + visualSampleMs : Infinity);
        return { startMs: starts[index], endMs: Math.max(starts[index], end), frameMs: frame.timeMs, description: frame.description,
            framing: frame.framing ?? null, angle: frame.angle ?? null, frame: null };
    });
}

export function digestClip(input: { metadata: LibraryMetadata; insights: Insights; timing?: SourceTiming; streams: DigestAudioStream[] | null;
    paths: DigestPaths; exportedAt: string; warnings: string[] }): DigestClip {
    const { metadata, insights, timing } = input, video = metadata.metadata;
    const startTimecode = timing && !timing.unresolvedTimecode && timing.timecode ? timing.timecode : null;
    const device = [video.device.manufacturer, video.device.model].filter(Boolean).join(' ');
    return {
        originalFilename: metadata.originalFilename,
        exportedAt: input.exportedAt,
        attributes: attributes(metadata),
        recorded: { at: metadata.recordedAt, source: metadata.dateSource, confidence: metadata.dateConfidence },
        technical: {
            device: device || null, durationMs: insights.durationMs,
            frameRate: { fps: video.frameRate.nominal, rational: video.frameRate.rational, mode: video.frameRate.mode },
            resolution: { width: video.resolution.displayWidth ?? video.resolution.width, height: video.resolution.displayHeight ?? video.resolution.height },
        },
        time: { startTimecode, timecodeRate: timing?.timecodeRate ?? null, dropFrame: startTimecode ? startTimecode.includes(';') : null },
        audio: { analysed: insights.audio ? { stream: insights.audio.stream, channel: insights.audio.channel } : null, streams: input.streams },
        analysis: { status: insights.status, warnings: [...insights.warnings] },
        dialogue: { outcome: insights.dialogue?.result?.outcome ?? null, sentences: sentences(insights.dialogue?.result?.cues ?? []) },
        visual: { spans: visualSpans(insights.visual?.result?.frames ?? [], insights.durationMs) },
        paths: input.paths,
        warnings: input.warnings,
    };
}

export function parseDigest(content: string | undefined): Digest | undefined {
    if (content === undefined) return;
    const invalid = 'The export digest is invalid or from a newer version. The file has been preserved.';
    let digest;
    try { digest = JSON.parse(content); } catch (cause) { throw new Error(invalid, { cause }); }
    if (digest?.schema !== digestSchema || digest.schemaVersion !== digestSchemaVersion || !digest.clips ||
        typeof digest.clips !== 'object' || Array.isArray(digest.clips)) throw new Error(invalid);
    return digest;
}

// Merge one exported clip into the digest by fingerprint, then check every entry
// against the export folder. An entry whose media is gone is dropped with a notice.
export async function mergeDigest(existing: Digest | undefined, id: string, clip: DigestClip, exportedAt: string,
    sessionNotices: string[], present: (path: string) => Promise<boolean>) {
    const label = (key: string, entry: Partial<DigestClip>) => `${typeof entry?.originalFilename === 'string' ? entry.originalFilename : 'Clip'} (${key.slice(0, 8)})`;
    const notices = existing?.exportedAt === exportedAt && Array.isArray(existing.warnings) ? existing.warnings.filter(item => typeof item === 'string') : [];
    notices.push(...sessionNotices);
    const clips: [string, DigestClip][] = [];
    for (const [key, entry] of Object.entries(existing?.clips ?? {})) {
        if (key === id) continue;
        const media = entry?.paths?.media;
        if (typeof media !== 'string' || !await present(media)) {
            notices.push(`Dropped ${label(key, entry)}: ${typeof media === 'string' ? media : 'its media'} is no longer in the export folder.`);
            continue;
        }
        for (const role of ['proxy', 'subtitles', 'transcript', 'frames'] as const) {
            const path: unknown = entry.paths[role];
            if (path === null || path === undefined) { entry.paths[role] = null; continue; }
            if (typeof path !== 'string' || !await present(path)) {
                entry.paths[role] = null;
                notices.push(`${label(key, entry)}: ${typeof path === 'string' ? path : 'paths.' + role} is no longer in the export folder.`);
            }
        }
        clips.push([key, entry]);
    }
    clips.push([id, clip]);
    if (clip.analysis.status === 'complete-with-warnings') notices.push(`${label(id, clip)}: Analysis completed with warnings.`);
    notices.push(...clip.warnings.map(warning => `${label(id, clip)}: ${warning}`));
    const time = (entry: DigestClip) => Date.parse(entry?.recorded?.at) || 0;
    clips.sort(([a, left], [b, right]) => time(left) - time(right) || (a < b ? -1 : a > b ? 1 : 0));
    // Every write rebuilds the document from the merged clips, so views derived across clips belong here.
    const values = (field: 'identity' | 'project') => [...new Set(clips.map(([, entry]) => entry?.attributes?.[field])
        .filter((value): value is string => typeof value === 'string' && !!value))].sort();
    const digest: Digest = {
        schema: digestSchema, schemaVersion: digestSchemaVersion, generator: `Shot Manager ${version}`, exportedAt,
        readingOrder, conventions, scope: { identities: values('identity'), projects: values('project') },
        clips: Object.fromEntries(clips), warnings: [...new Set(notices)],
    };
    return JSON.stringify(digest, null, 2) + '\n';
}
