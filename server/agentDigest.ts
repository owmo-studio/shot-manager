// The digest is the curated first read for an editing agent. It is rebuilt from
// Library records at each Export and references only files in the export folder.
import { createHash } from 'node:crypto';
import { version } from '../package.json';
import type { LibraryMetadata } from '../shared/library';
import { brandKey, cameraLabels, emptyLinks, optionSlug, roleLabels, type ClipAttributes, type ClipRole, type KeyAudio, type ExportPrimary, type OptionLinks } from '../shared/organization';
import type { EmbeddedMetadata, TranscriptLine, VideoMetadata } from '../shared/shots';
import type { ExportContents } from '../shared/sync';
import { isShotType, shotTypeCues, shotTypes, type ShotType } from '../shared/shotTypes';
import type { SourceTiming } from './exportPlan';
import type { Insights } from './shotAnalysis';
import { offsetTimecode } from './sourceTimecode';
import { isBracketOnly, transcriptSegments, transcriptWords, validateTranscript, type TranscriptResult } from './transcript';
import { rational } from './videoMetadata';

export const digestSchema = 'shot-manager/agent-digest';
// Version 2 moved visual spans out of takes into one Context/Visual/ file per clip.
// Version 3 renamed Identity to Brand and Project to Production: attributes.brand and .production, primary.brand and .production,
// brands, productions, scope.brands and .productions, and brand on series and productions.
// Version 4 replaced each Brand's code with its key, derived from its name, and brand on series and productions
// with brands, every Brand each belongs to.
// Version 5 replaced the Primary audio flag with key audio: attributes.keyAudio is dialogue, music or null, and each take's
// primaryAudio list became keyAudio, its dialogue and music clips. A version 4 primary audio clip reads as dialogue.
// Version 6 made digest.json an index with one line per take. Everything else about a take, its dialogue and its clips'
// details, moved unchanged into one Context/Takes/ file per take, and a clip's warnings are listed only with its take.
// The export record is an addition to version 6: digests written by 0.23.1 or earlier have none.
export const digestSchemaVersion = 6;
export const takeSchema = 'shot-manager/take';
export const takeSchemaVersion = 1;
export const visualSchema = 'shot-manager/visual-spans';
// Version 2 replaced free-text framing and angle with shotType.
export const visualSchemaVersion = 2;
export const visualFileName = (id: string, root: '' | 'Context/' = 'Context/') => `${root}Visual/${id}.json`;
// Discovery stores the original's FFprobe output under this snapshot label.
const containerSection = 'Container and stream metadata';
// A pause this long ends a sentence even without closing punctuation.
const sentencePauseMs = 2000;
// Two tracks of one clip share a clock, so the same words on both fall within this of each other.
const sameMomentMs = 1500;
const sentenceEnd = /[.!?…]["'”’)\]]*$/u;
// An angle's line matches the primary when this share of its words appears in the primary's wording.
const matchThreshold = 0.6;
const silenceMarker = /^(?:blank[_ ]?audio|silen(?:ce|t)|no (?:speech|audio)(?: detected)?|pause|quiet)$/i;
const cameraOrder = ['A', 'B', 'C', 'S', 'W'];

type Frame = NonNullable<NonNullable<Insights['visual']>['result']>['frames'][number];
// Source timecode of startMs and endMs, filled in from the clip's time. Absent in digests written before timecodes.
interface SourceTimes { startTimecode?: string | null; endTimecode?: string | null }
// track is set only on a line heard on another audio track than the one in the clip's audio.analysed.
export interface DigestLine extends SourceTimes { startMs: number; endMs: number; text: string; nonSpeech?: true; track?: number }
export interface DigestSpan extends SourceTimes { startMs: number; endMs: number; frameMs: number; description: string; shotType: ShotType | null; frame: string | null }
// A clip this export session tried and could not export.
export interface DigestFailure { clip: string; originalFilename: string; error: string }
// A clip an export session selected and has not exported.
export interface DigestSelection { clip: string; originalFilename: string }
// One export into the folder. selected is always exported plus the length of notExported. A session cannot record that the
// app quit, so it stays running until the next export into the folder marks it cancelled, with endedAt null.
export interface DigestSession {
    startedAt: string; endedAt: string | null; status: 'running' | 'finished' | 'cancelled';
    selected: number; exported: number; notExported: DigestSelection[];
}
// Whether the folder holds every clip selected for it. sessions, oldest first, are the latest one and any other that is
// still running or has clips no later session exported. complete is true when all of them finished and none has such clips.
export interface DigestExport { complete: boolean; sessions: DigestSession[] }
// visual is absent in digests written before Context/Visual/.
export interface DigestPaths { media: string | null; proxy: string | null; subtitles: string | null; transcript: string | null; thumbnail: string | null; visual?: string | null }
export interface DigestAudioStream {
    index: number; selector: string; codec: string | null; channels: number | null; channelLayout: string | null;
    sampleRateHz: number | null; title: string | null; analysed: boolean;
}
export type DigestAttributes = Omit<ClipAttributes, 'keyAudio' | 'role' | 'series'> & { keyAudio: KeyAudio | null; role: ClipRole | null; series?: string | null };
// The Brand, Series and Production an export is for, chosen when exporting, by name. Series and Production may be null.
export type DigestPrimary = ExportPrimary;
// What the export session knows about Brands, Series and Productions: the chosen primaries and the stored links.
// contextRoot is where the agent files sit in the export folder: '' at its top (an Agent Context export from 0.18),
// or Context/ (an Export with media, or an Agent Context folder from 0.17 or earlier). Context/ when absent.
export interface DigestHierarchy { primary: DigestPrimary; links: OptionLinks; contextRoot?: '' | 'Context/' }
export const emptyHierarchy = (): DigestHierarchy => ({ primary: { brand: null, series: null, production: null }, links: emptyLinks() });
// One channel of one audio stream, numbered from 1 across the whole clip, as a camera numbers its tracks.
export interface DigestAudioTrack { track: number; stream: string; channel: number; holds: 'speech' | 'copy' | 'sound' | 'silent'; copyOf: number | null; peakDb: number | null; transcribed: boolean }
export interface DigestClip {
    originalFilename: string;
    exportedAt: string;
    take: string;
    attributes: DigestAttributes;
    recorded: { at: string; source: LibraryMetadata['dateSource']; confidence: LibraryMetadata['dateConfidence'] };
    technical: {
        device: string | null; durationMs: number; media: 'video' | 'audio';
        frameRate: { fps: number | null; rational: string | null; mode: VideoMetadata['frameRate']['mode'] };
        resolution: { width: number | null; height: number | null };
    };
    time: { startTimecode: string | null; timecodeRate: string | null; dropFrame: boolean | null };
    // tracks is null when the clip was analysed before Shot Manager checked every track, and absent in digests written before that.
    audio: { analysed: { stream: string; channel: string } | null; streams: DigestAudioStream[] | null; tracks?: DigestAudioTrack[] | null };
    analysis: { status: Insights['status']; dialogue: string | null; warnings: string[] };
    paths: DigestPaths;
    warnings: string[];
}
export interface DigestAngle { clip: string; camera: string; durationMs: number; rank: string | null; role: ClipRole | null; dialogueMatch: number | null }
type TakeGroup = { production: string | null; sequence: string; shot: string; take: number | null };
export interface DigestTake extends TakeGroup {
    angles: Record<string, DigestAngle>;
    primary: string;
    // The primary angle's role. Absent in takes built before roles.
    role?: ClipRole | null;
    // The take's key audio clips by kind, in angle order. Both are empty when no clip in the take is key audio.
    keyAudio: { dialogue: string[]; music: string[] };
    scene: string | null;
    notes: string[];
    dialogue: Record<string, DigestLine[]>;
    angleDifferences: (DigestLine & { angle: string })[];
    warnings: string[];
}
// Context/Visual/<fingerprint>.json: what the picture shows over time, for choosing shots and moments.
export interface VisualDocument {
    schema: typeof visualSchema;
    schemaVersion: typeof visualSchemaVersion;
    clip: string;
    originalFilename: string;
    durationMs: number;
    time: DigestClip['time'];
    spans: DigestSpan[];
}
// The whole digest in memory, in the shape of version 5: every take and clip in full. On disk, digest.json holds the
// index and Context/Takes/ holds the takes and clips (digestDocuments writes them and readDigest joins them).
export interface Digest {
    schema: typeof digestSchema;
    schemaVersion: number;
    generator: string;
    exportedAt: string;
    // Absent in digests written before Context exports, which were all full exports.
    contents?: ExportContents;
    // Absent in digests written by Shot Manager 0.23.1 or earlier, which do not say whether the export finished.
    export?: DigestExport;
    readingOrder: string[];
    conventions: Record<string, string>;
    // series is absent in digests written before Shot Manager 0.17.
    scope: { brands: string[]; series?: string[]; productions: string[] };
    // The rest of this group is absent in digests written before Shot Manager 0.17.
    primary?: { brand: { name: string; key: string | null } | null; series: { name: string; slug: string | null } | null; production: { name: string; slug: string | null } | null };
    brands?: Record<string, { key: string | null }>;
    series?: Record<string, { slug: string | null; brands: string[] }>;
    productions?: Record<string, { slug: string | null; brands: string[]; series: string | null }>;
    // How many clips have each role. Absent in digests written before roles.
    roles?: Record<ClipRole | 'unassigned', number>;
    // What each role value means, from the labels a person picks in Shot Manager. Absent in digests written before it.
    roleLegend?: Record<ClipRole, { letter: string; name: string; definition: string }>;
    takes: Record<string, DigestTake>;
    clips: Record<string, DigestClip>;
    // Clips the most recent export session could not export. Absent in digests written before it was recorded.
    failed?: DigestFailure[];
    warnings: string[];
}
// Context/Takes/: one take in full, with the details of its clips.
export interface TakeDocument { schema: typeof takeSchema; schemaVersion: typeof takeSchemaVersion; key: string; take: DigestTake; clips: Record<string, DigestClip> }
// digest.json's entry for a take. Angles are named by their labels here.
interface IndexTake extends TakeGroup {
    file: string; role: ClipRole | null; scene: string | null; notes?: string[]; primaryAngle: string;
    keyAudioAngles?: { dialogue: string[]; music: string[] };
    sentences: number; speechMs: number;
    angles: Record<string, { clip: string; originalFilename: string; durationMs: number; rank?: string }>;
    warnings?: string[];
}
// What the export job knows about the clip it just exported, beyond its digest entry.
export interface ExportedContent { lines: DigestLine[] | null }

const visualStep = "When choosing shots, cutaways or the moment to cut, open the paths.visual file of the clips you are considering, not every clip: it lists what the picture shows over time. Open a span's frame image only to check a description, compare similar shots or read a screen.";
const indexStep = "Read Context/digest.json first. It is an index: takes lists every take on one line, with its Scene, Notes, angles, key audio, how much is said, warnings, and file, the path of its take file. Decide from these which takes the script could use.";
const completeStep = 'Then check export.complete. When it is false, clips selected for this folder are missing: the export is still running, was stopped, or could not write some. Do not draft from it as if it were whole. Say which clips are missing (export.sessions lists them in notExported) and ask whether to wait, export them again or go on without them.';
const takeStep = "Open the file of every take you are considering. It holds the take's dialogue once, with timecodes, what other angles add, and the facts for each of its clips. For a script, read the take file of every a-roll take, and of any take with speech whose role is not set. Never judge what is said in a take from the index alone.";
const readingOrders: Record<ExportContents, string[]> = {
    full: [
        indexStep, completeStep, takeStep, visualStep,
        "Open a clip's Context/Transcripts/ file only when you need word timing.",
        'Use Media/ for review and assembly. Media/Metadata/resolve-import.csv carries the same clip attributes into DaVinci Resolve.',
        'If failed lists clips, the last export could not write them, so they are missing here. Say so rather than drafting around them.',
    ],
    context: [
        indexStep, completeStep, takeStep, visualStep,
        "Open a clip's Context/Transcripts/ file only when you need word timing.",
        `This is a Context export for drafting a script: no media was copied, so paths.media and paths.proxy are null.`,
        'If failed lists clips, the last export could not write them, so they are missing here. Say so rather than drafting around them.',
    ],
};
const conventions = {
    files: "digest.json is the index and Context/Takes/ holds one file per take. In a take file, key is the take's key in the index, take is the take in full (angles, primary, keyAudio, dialogue, angleDifferences), and clips holds the details of each of its clips: attributes, recorded, technical, time, audio, analysis, paths and warnings. The other conventions name these fields. Every clip is in exactly one take file. In the index, primaryAngle and keyAudioAngles name angles by label, sentences and speechMs count the lines in the take's dialogue, and notes, keyAudioAngles, rank and warnings are left out when there are none. A take file is named after its contents, so its name changes whenever the take does: always take the path from the current digest.json, never from an earlier one or from a list of the folder.",
    paths: 'Every path is relative to the export folder, the folder that contains Context/. A null path means the file was not exported.',
    frames: "Context/Frames/<fingerprint>/thumb.jpg is the clip's chosen thumbnail (paths.thumbnail). Each visual span's frame is the exact picture its description was written from, up to 960 px wide, named by its frameMs. Images are exported as recorded, without a viewing LUT, so log footage looks flat.",
    clips: 'Clips are keyed by fingerprint, the identifier in their exported filenames. Each names its take. The index lists takes in the recording order of their first clip.',
    takes: 'takes groups clips by Production, Sequence, Shot and Take. An empty Sequence or Take counts as one. A clip without a Shot is related to no other clip and forms a take of its own, keyed with # and its fingerprint prefix in place of the Shot. Clips are angles of one take only when each has a Camera. A clip without a Camera forms a take of its own, even when other clips share its Shot and Take; such takes are keyed in recording order with (2), (3) and so on, after the take that holds the angles, if any. Nothing says how they relate, so do not assume they show the same moment. Angles are named by Camera. A name such as A-2 is another clip labelled with the same Camera, not another view, so do not assume it was recorded at the same time as A. The primary angle is camera A, then by Rank (unranked counts the same as Preferred, ahead of Approved, then Fallback), then the longest. An audio-only clip is primary only in a take without picture. notes lists each distinct note once. A note that not every angle shares starts with the angles it came from, such as "W-2: music bed". Takes are derived from the clips entries on every export, so a take reflects each clip as it was last exported.',
    time: 'Digest times are milliseconds from the first frame of the clip they belong to. time.startTimecode, time.timecodeRate and time.dropFrame give the source timecode, or null when unknown. Each dialogue sentence and visual span also gives startTimecode and endTimecode: the source timecode of the frame nearest startMs, and of the boundary after its last frame, as Resolve shows End TC. They are null when the clip\'s start timecode is unknown. Cite these when a script names a moment in a clip. Subtitle files keep the source timecode offset for Resolve and start at 00:00:00 when startTimecode is null.',
    recorded: 'recorded.at and its confidence are for ordering clips only. Each camera has its own clock, which can be wrong and can change partway through a shoot, so do not use these times to line up clips from different cameras or to decide which clips are angles.',
    dialogue: "dialogue lists sentences by angle, in that angle's milliseconds. Sentences join subtitle cues at closing punctuation or a pause of 2 s or more. For clips transcribed with WhisperX (transcript recipe whisperx-small.en-v1), a sentence starts at its first word's aligned start and ends at its last word's aligned end, so the gap to the next sentence is the actual pause; leave your own handle when cutting. Alignment sometimes stretches a word over the silence beside it, so a sentence's first or last word counts for at most 600 ms plus 70 ms per letter: the sentence starts no earlier than that before its first word's end, and ends no later than that after its last word's start. For clips transcribed before Shot Manager 0.15, each end includes up to 400 ms after the last word's time. Normally only the primary angle is listed: lines from other angles whose wording does not match it are in angleDifferences with their own times, and angles[].dialogueMatch is the share of that angle's words found in the primary. When keyAudio.dialogue lists clips, dialogue holds each of those clips in full, plus every line found on the take's music clips under their own angles, and angleDifferences is empty. nonSpeech marks recognizer annotations such as [laughs]. Word timing is in the transcripts.",
    visual: 'The index and take files hold no visual descriptions. paths.visual is the clip\'s Context/Visual/<fingerprint>.json, or null when the clip has no visual analysis, such as an audio file. Its spans list what the picture shows, in the clip\'s own milliseconds, each with startMs, endMs, startTimecode, endTimecode, frameMs, description, shotType and frame. ' +
        'shotType is judged from the picture alone, never from the camera or metadata, and is one of: ' + shotTypes.map(type => `${type} (${shotTypeCues[type]})`).join('; ') + '. It is null for clips analysed before shot types. Shot size (close, medium, wide) is not labelled. ' +
        'Each description runs from its sampled view to the next description or the clip end. The picture is sampled again when it changes and at least every 15 s, and consecutive samples that describe the same view with the same shotType are merged into one span, keeping the first description and frame; consecutive unusable samples always merge. So a long span means the view held, not that nothing happened: action within it, such as someone demonstrating something to a locked-off camera, may not be described, so check its dialogue. A new span starts whenever the shotType changes. When two different views fall in the same second, the sampler keeps only the longer one, so a span may cover a brief view that was not described.',
    keyAudio: 'attributes.keyAudio marks the audio a person chose as a source of context for its take: dialogue is speech to transcribe and build the script from; music says the clip has a music track to use: an instrument, music equipment or a music mix to listen to for timing, beats and what is being played or demonstrated. null means not key audio. Each take\'s keyAudio lists its dialogue and music clips by fingerprint; any number of clips can be key. When a take lists key audio, derive context from every key clip. Take the transcript and script from its dialogue clips, or, when it has none, from the primary angle as described under dialogue. Music says only that the clip has a music track to use. It never removes words: a music clip is transcribed like any other, and its lines are in dialogue or angleDifferences under its angle. They may be speech or lyrics, so judge them by their wording. In a take with key audio, the audio of other clips is safe to ignore unless their notes say otherwise: it usually repeats a key clip\'s sound from a worse position. When a take lists none, use the primary angle\'s dialogue as described under dialogue.',
    audio: 'audio.streams lists every audio stream in the original, with selector as an FFmpeg stream specifier. audio.tracks lists what every channel of every stream holds, numbered from 1 across the clip as a camera numbers its tracks (stream and channel count from 0, as in FFmpeg): speech; copy, the same recording as the track in copyOf, usually a safety track at another level (peakDb gives each track\'s peak); sound, anything else that is audible, such as music or room tone; or silent. Speech wins when a track has both, and singing can count as speech. audio.analysed is the stream and channel of the main transcript. Other tracks with speech were transcribed too, as transcribed says. Their lines are in the take with track, the number of the track they were heard on, but only where their wording differs from what is already listed at that moment, so two microphones in one room list each line once. A line without track is from the main transcript. When tracks is null, the clip was analysed before Shot Manager 0.23 and only audio.analysed was checked: speech on its other tracks would be missing, so say so if it matters.',
    transcripts: "Context/Transcripts/<fingerprint>.json is the complete recognizer output for the analysed audio, in milliseconds from the clip's first frame. When recipe is whisperx-small.en-v1, recognition.segments lists each segment's startMs, endMs and text, and its words, each with startMs and endMs from forced alignment to the audio and a score from 0 to 1 for how well it aligned. Cut on these word boundaries. A word far longer than its length suggests, such as a 3 s \"okay\", probably includes silence or noise on one side; the digest's sentence times already allow for this. A word with null times could not be aligned, often a number, and sits between its neighbours. Clips transcribed before Shot Manager 0.15 have recipe small.en-dtw-v1, the whisper.cpp output: each token has one t_dtw time in 10 ms units (t_dtw × 10 is milliseconds) that falls roughly within its word, often late, with no word end times, so leave a margin when cutting on them. Bracketed tokens such as [_BEG_] are recognizer markers, not speech. otherTracks, when present, holds the same kind of result for each other track that was transcribed, in full, with its track number.",
    metadataScope: 'Written attributes (notes, tags, scene and other free text) describe only their own clip, shot or take. Tags are search terms, most of them suggested by analysis from the dialogue and picture: use them to find clips, not as the shooter\'s intent or a clip\'s role. A note may name another angle of the same take by its Camera, such as "camera audio failed, use W for dialogue", but never points beyond its take. The only relationships between clips are recording date and time, the brand, series and production they belong to, and the sequence, shot, take and camera grouping.',
    hierarchy: 'Footage belongs to Brand → Series → Production → Sequence → Shot → Take. attributes.brand, attributes.series and attributes.production name them for each clip. Only Brand is guaranteed to be set: series and production may be null, so handle both. brands gives each Brand its key, its name in lowercase letters and digits joined by hyphens, which names its files and folders elsewhere and always matches the name. series and productions give each a slug, lowercase letters and digits joined by hyphens, for folder names, and brands, every Brand it belongs to, which may be several or none. A production also gives the Series it belongs to, or null when that is not known. These cover every name the clips use. A sequence is a run of events across shots within a production, such as building something and then using it; an empty sequence means none was set.',
    primary: 'primary names the Brand, Series and Production this export is for, chosen in Shot Manager when exporting, with the Brand\'s key and the slugs to name the edit\'s workspace. A clip from another brand, series or production is footage borrowed to tell a larger story. primary.series and primary.production may be null. primary describes the most recent export session.',
    audioClips: 'technical.media is audio for a separately recorded audio file, usually Camera W: a safety recording of dialogue or a music mix. Its Media/Proxy file is black video carrying the audio, its times count from the start of the recording, its subtitle file starts at the recorder\'s Broadcast Wave time reference when it has one, so it lines up with the timecode Resolve shows for the file, it has no visual spans or span frames (its thumb.jpg is an audio icon), and it is the primary angle only of a take with no picture. Resolve syncs it to picture by waveform. Notes on it say how to use it, such as a music bed, and take precedence over its transcript, which may be junk on music. keyAudio says whether it was chosen for its dialogue or its music.',
    warnings: 'Top-level warnings and failed come from the most recent export session. Each take lists its own warnings in the index together with those of its clips, which start with their angle.',
    export: 'export says whether this folder holds every clip selected for it. The digest is written when an export starts and again after each clip, so takes can be a part of what was selected. export.complete is true only when every session listed in export.sessions finished and none has clips left in notExported. sessions lists the latest export into this folder, and any other that is still running or whose clips are still missing, oldest first. Each gives startedAt, endedAt, status, selected (how many clips it was asked to export), exported (how many of those have been exported, by it or by a later session) and notExported (the others, with fingerprint and original filename). status is running until the session ends, then finished when every clip was tried, or cancelled when it was stopped before that. A finished session can still have clips in notExported: those failed, and failed gives the reason for the latest session. If Shot Manager quit unexpectedly, the session stays running until the next export into this folder marks it cancelled, with endedAt null. A clip leaves notExported when any session exports it. A clip in notExported can also be in takes, as an earlier session exported it.',
    failed: 'failed lists each clip the most recent export session tried and could not export, with its fingerprint, original filename and error. Such a clip is missing from takes, or appears there only as it was exported before. Exporting it again removes it from failed.',
    contents: 'contents is full when Media/ holds each clip\'s source and proxy, or context when only Context/ was exported. In a context export, paths.media, paths.proxy and paths.subtitles are null and there is no Media/ folder.',
    cameras: 'attributes.camera names a clip\'s view within its take, by letter, as Shot Manager shows them: ' + Object.entries(cameraLabels).map(([key, title]) => `${key} (${title})`).join(', ') + '. ' +
        'A is the primary view for most of the edit. B is a supporting angle for hiding cuts or showing a detail. C is an extra perspective to use sparingly. ' +
        'S is screen or game capture: footage recorded straight from a display, such as a desktop recording or gameplay, rather than shot with a camera. In a take with S, S is usually the main picture and A the presenter inset; a lone S is still screen footage, so do not assume an inset exists. ' +
        'W is separately recorded audio with no picture. An empty camera means none was set.',
    roles: 'attributes.role is how the person who shot the footage intends a clip to be used in the edit. roleLegend gives each value its letter, name and definition, as Shot Manager shows them. ' +
        'a-roll (A — Narrative) carries the story: build the structure and timing of the script from its dialogue and action first. ' +
        'b-roll (B — Illustrative) shows or demonstrates what the narrative is talking about: cut it in over or between A-roll lines at the moment the dialogue mentions what it shows, matching by its Scene and Notes, then its visual spans. ' +
        'cutaway (C — Cutaway) sits outside the immediate action: use it for texture, breathing room, a sense of the wider world and pacing, not to illustrate a specific line. ' +
        'establishing (E — Establishing) orients the viewer: open a scene or section, or mark a change of location or time, with it. ' +
        'transition (T — Transition) was filmed to bridge two moments or scenes: place it at the boundary between them and let its movement or match cut carry the change. ' +
        'A person sets each role by hand; a null role means none was set, so judge that clip from its dialogue, Notes and visual spans. take.role is the primary angle\'s role, and roles counts clips by role.',
};

const roleLegend = Object.fromEntries(Object.entries(roleLabels).map(([key, { letter, title, definition }]) =>
    [key, { letter, name: title, definition }])) as Record<ClipRole, { letter: string; name: string; definition: string }>;

function attributes(metadata: ClipAttributes): DigestAttributes {
    return { brand: metadata.brand, series: metadata.series ?? null, production: metadata.production, sequence: metadata.sequence, shot: metadata.shot,
        take: metadata.take, camera: metadata.camera, rank: metadata.rank, role: metadata.role ?? null,
        keyAudio: metadata.keyAudio ?? null,
        scene: metadata.scene, notes: metadata.notes, tags: [...metadata.tags] };
}

// Read the original's audio streams from FFprobe output recorded at Commit.
// A recorder's Broadcast Wave time reference counts samples since midnight at the recording's start.
// Resolve shows it as the audio file's timecode.
export function audioTimeReferenceMs(sections: EmbeddedMetadata[]): number | null {
    const section = sections.find(item => item.label === containerSection && item.format === 'json');
    let info: { streams?: { codec_type?: string; sample_rate?: string }[]; format?: { tags?: Record<string, string> } } | undefined;
    try { info = section ? JSON.parse(section.text) : undefined; } catch { return null; }
    const reference = Number(info?.format?.tags?.time_reference);
    const rate = Number(info?.streams?.find(stream => stream?.codec_type === 'audio')?.sample_rate);
    return Number.isSafeInteger(reference) && reference >= 0 && Number.isSafeInteger(rate) && rate > 0 ? reference * 1000 / rate : null;
}

export function audioStreams(sections: EmbeddedMetadata[], analysed: string[]): DigestAudioStream[] | null {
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
        analysed: analysed.includes(`0:a:${position}`),
    }));
}

function sentences(cues: { startMs: number; endMs: number; text: string }[]) {
    const result: DigestLine[] = [];
    let open = false;
    for (const cue of cues) {
        const text = cue.text.trim(), last = result.at(-1);
        if (last && open && cue.startMs - last.endMs < sentencePauseMs) { last.text += ' ' + text; last.endMs = cue.endMs; }
        else result.push({ startMs: cue.startMs, endMs: cue.endMs, text });
        open = !sentenceEnd.test(text);
    }
    return result;
}

// Sentences from the aligned subtitle cues, plus the recognizer's bracketed annotations
// such as [laughs]. Silence markers are dropped. Subtitle files are filtered separately.
export function dialogueLines(transcript: TranscriptResult, id: string): DigestLine[] {
    const lines = recognizedLines(transcript, id);
    // Two microphones in one room pick up the same words, so another track adds only what was not already
    // heard at that moment. Comparing by time as well keeps a second person's "yes" when both say it.
    for (const { track, recognition } of transcript.otherTracks ?? []) {
        const known = [...lines];
        for (const line of recognizedLines({ ...transcript, recognition, outcome: 'speech', otherTracks: undefined }, id)) {
            const near = known.filter(other => other.startMs <= line.endMs + sameMomentMs && other.endMs >= line.startMs - sameMomentMs);
            if (!matcher(near)(line).same) lines.push({ ...line, track });
        }
    }
    return lines.sort((a, b) => a.startMs - b.startMs);
}
function recognizedLines(transcript: TranscriptResult, id: string): DigestLine[] {
    // WhisperX sentences end with their last word. whisper.cpp has no word ends, so its sentences keep the subtitle tail.
    const lines = sentences(validateTranscript(transcript, id).map(cue => ({ startMs: cue.start, endMs: cue.wordEnd ?? cue.end, text: cue.text })));
    for (const segment of transcriptSegments(transcript)) {
        if (typeof segment?.text !== 'string' || !isBracketOnly(segment.text)) continue;
        const text = (segment.text.match(/\[[^\[\]]+\]|\([^()]+\)/gu) ?? []).filter(marker => !silenceMarker.test(marker.slice(1, -1).trim())).join(' ');
        const from = Number(segment.startMs), to = Number(segment.endMs);
        if (!text || !Number.isFinite(from) || !Number.isFinite(to)) continue;
        const startMs = Math.min(Math.max(0, Math.round(from)), transcript.durationMs);
        lines.push({ startMs, endMs: Math.min(Math.max(startMs, Math.round(to)), transcript.durationMs), text, nonSpeech: true });
    }
    return lines.sort((a, b) => a.startMs - b.startMs);
}

// The inspector's sentences, with each word's confidence matched in order. Words the sentences dropped,
// such as bracketed annotations inside a cue, are skipped. A sentence that cannot be matched shows
// its text without confidence.
export function transcriptLines(transcript: TranscriptResult, id: string): TranscriptLine[] {
    const words = transcriptWords(transcript);
    let next = 0;
    return dialogueLines(transcript, id).map(line => {
        if (line.nonSpeech) return { startMs: line.startMs, text: line.text, nonSpeech: true as const, ...(line.track ? { track: line.track } : {}) };
        if (line.track) return { startMs: line.startMs, text: line.text, track: line.track };
        const matched: NonNullable<TranscriptLine['words']> = [];
        let position = next;
        for (const text of line.text.split(/\s+/u).filter(Boolean)) {
            const found = words.slice(position, position + 8).findIndex(word => word.text === text);
            if (found < 0) return { startMs: line.startMs, text: line.text };
            matched.push({ text, confidence: words[position + found].confidence });
            position += found + 1;
        }
        next = position;
        return { startMs: line.startMs, text: line.text, words: matched };
    });
}

// Each description runs from its sampled view to the next description or the clip end. Consecutive
// descriptions of the same view merge into the first one's span, which then runs to the end of the last.
export function visualSpans(frames: Frame[], durationMs: number): DigestSpan[] {
    const ordered = [...frames].sort((a, b) => a.timeMs - b.timeMs);
    const starts = ordered.map(frame => frame.sampleSpanMs?.[0] ?? frame.timeMs);
    const spans: DigestSpan[] = ordered.map((frame, index) => ({ startMs: starts[index], endMs: Math.max(starts[index], Math.min(starts[index + 1] ?? durationMs, durationMs)),
        frameMs: frame.timeMs, description: frame.description, shotType: isShotType(frame.shotType) ? frame.shotType : null, frame: null }));
    const merged: DigestSpan[] = [];
    for (const span of spans) {
        const last = merged.at(-1);
        if (last && sameView(last, span)) last.endMs = Math.max(last.endMs, span.endMs);
        else merged.push(span);
    }
    return merged;
}

// Handheld footage is sampled often and described again in nearly the same words. A description
// repeats the span it follows when its shot type is the same and most of its content words match
// that span's first description. A change of shot type always breaks; unusable frames always merge.
const descriptionMatch = 0.6;
const stopWords = new Set(('a an the and or of in on at to with by from for into onto over under above below its it is are was were be ' +
    'this that these those their his her there while as who which one two some each other another his them they he she s').split(' '));
const contentWords = (text: string | null) => new Set(words(text ?? '').filter(word => !stopWords.has(word))
    .map(word => word.length > 4 ? word.replace(/(?:ing|es|s)$/u, '') : word));
function overlap(a: Set<string>, b: Set<string>) {
    if (!a.size && !b.size) return 1;
    let shared = 0;
    for (const word of a) if (b.has(word)) shared++;
    return shared / (a.size + b.size - shared);
}
export function sameView(a: Pick<DigestSpan, 'description' | 'shotType'>, b: Pick<DigestSpan, 'description' | 'shotType'>) {
    if ((a.shotType ?? null) !== (b.shotType ?? null)) return false;
    return a.shotType === 'unusable' || overlap(contentWords(a.description), contentWords(b.description)) >= descriptionMatch;
}

// A clip's spans with source timecode, for Context/Visual/<fingerprint>.json.
export function visualDocument(id: string, clip: DigestClip, spans: DigestSpan[]): string {
    const timecode = timecodeAt(clip.time);
    const document: VisualDocument = { schema: visualSchema, schemaVersion: visualSchemaVersion, clip: id, originalFilename: clip.originalFilename,
        durationMs: clip.technical.durationMs, time: clip.time,
        spans: spans.map(({ startMs, endMs, frameMs, description, shotType, frame }) =>
            ({ startMs, endMs, startTimecode: timecode(startMs), endTimecode: timecode(endMs), frameMs, description, shotType: isShotType(shotType) ? shotType : null, frame })) };
    return JSON.stringify(document, null, 1) + '\n';
}

export function digestClip(input: { metadata: LibraryMetadata; insights: Insights; timing?: SourceTiming; streams: DigestAudioStream[] | null;
    paths: DigestPaths; exportedAt: string; warnings: string[] }): DigestClip {
    const { metadata, insights, timing } = input, video = metadata.metadata;
    const startTimecode = timing && !timing.unresolvedTimecode && timing.timecode ? timing.timecode : null;
    const device = [video.device.manufacturer, video.device.model].filter(Boolean).join(' ');
    return {
        originalFilename: metadata.originalFilename,
        exportedAt: input.exportedAt,
        take: '',
        attributes: attributes(metadata),
        recorded: { at: metadata.recordedAt, source: metadata.dateSource, confidence: metadata.dateConfidence },
        technical: {
            device: device || null, durationMs: insights.durationMs, media: metadata.mediaKind === 'audio' ? 'audio' : 'video',
            frameRate: { fps: video.frameRate.nominal, rational: video.frameRate.rational, mode: video.frameRate.mode },
            resolution: { width: video.resolution.displayWidth ?? video.resolution.width, height: video.resolution.displayHeight ?? video.resolution.height },
        },
        time: { startTimecode, timecodeRate: timing?.timecodeRate ?? null, dropFrame: startTimecode ? startTimecode.includes(';') : null },
        audio: { analysed: insights.audio ? { stream: insights.audio.stream, channel: insights.audio.channel } : null, streams: input.streams,
            tracks: insights.audioTracks?.map(({ track, stream, channel, holds, copyOf, peakDb, transcribed }) => ({ track, stream, channel, holds, copyOf, peakDb, transcribed })) ?? null },
        analysis: { status: insights.status, dialogue: insights.dialogue?.result?.outcome ?? null, warnings: [...insights.warnings] },
        paths: input.paths,
        warnings: input.warnings,
    };
}

// What an existing digest says its folder holds. No digest yet means either kind may start there.
export function digestContents(digest: Digest | undefined): ExportContents | undefined {
    return digest ? digest.contents ?? 'full' : undefined;
}
// Media copied beside a Context export's digest would make its clips look incomplete, and a Context
// export into a full export folder would drop that folder's clips, so the two never share a folder.
// The evidence, when known, names what was found so a refusal can be checked in Finder.
export type MediaEvidence = 'media-folder' | 'resolve-csv' | 'full-digest' | 'legacy-digest';
const mediaEvidence: Record<MediaEvidence, string> = {
    'media-folder': 'it has a Media/ folder',
    'resolve-csv': 'it has Media/Metadata/resolve-import.csv',
    'full-digest': 'its Context/digest.json is from an Export with media',
    'legacy-digest': 'its Context/digest.json was written before Agent Context exports, by 0.8 or earlier, so it counts as an Export with media',
};
export function contentsMismatch(contents: ExportContents, evidence?: MediaEvidence) {
    return contents === 'context'
        ? `This folder holds an Export with media${evidence ? `: ${mediaEvidence[evidence]}` : ''}. Choose another folder, or check Media Delivery.`
        : 'This folder holds a Context export, without media. Choose another folder, or uncheck Media Delivery.';
}
// Why a folder counts as an Export with media for a Context export, or undefined when it does not.
export function mediaEvidenceFor(digest: Digest | undefined, mediaFolder: boolean, resolveCsv: boolean): MediaEvidence | undefined {
    if (mediaFolder) return 'media-folder';
    if (resolveCsv) return 'resolve-csv';
    if (digest && digestContents(digest) === 'full') return digest.contents ? 'full-digest' : 'legacy-digest';
}
// Before version 5 a clip's primaryAudio flag marked its dialogue as the take's. It becomes Dialogue key audio, in the flag's place.
// A digest from before that flag has neither, which means no key audio.
function keyAudioAttributes(item: Record<string, unknown>) {
    if (!('primaryAudio' in item)) return 'keyAudio' in item ? item : { ...item, keyAudio: null };
    return Object.fromEntries(Object.entries(item).flatMap(([key, value]) => key !== 'primaryAudio' ? [[key, value]] :
        'keyAudio' in item ? [] : [['keyAudio', value === true ? 'dialogue' : null]]));
}
function keyAudioTake(item: Record<string, unknown>) {
    if (!('primaryAudio' in item)) return 'keyAudio' in item ? item : { ...item, keyAudio: { dialogue: [], music: [] } };
    const dialogue = Array.isArray(item.primaryAudio) ? item.primaryAudio.filter(key => typeof key === 'string') : [];
    return Object.fromEntries(Object.entries(item).flatMap(([key, value]) => key !== 'primaryAudio' ? [[key, value]] :
        'keyAudio' in item ? [] : [['keyAudio', { dialogue, music: [] }]]));
}
// Validates digest.json alone. From version 6 that is only the index, so clips is absent: use readDigest for the whole digest.
export function parseDigest(content: string | undefined): Digest | undefined {
    if (content === undefined) return;
    const invalid = 'The export digest is invalid or from a newer version. The file has been preserved.';
    let digest;
    try { digest = JSON.parse(content); } catch (cause) { throw new Error(invalid, { cause }); }
    const record = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value);
    if (digest?.schema !== digestSchema || ![1, 2, 3, 4, 5, digestSchemaVersion].includes(digest.schemaVersion) ||
        !record(digest.schemaVersion === digestSchemaVersion ? digest.takes : digest.clips) || (digest.takes !== undefined && !record(digest.takes)) || (digest.contents !== undefined && digest.contents !== 'full' && digest.contents !== 'context'))
        throw new Error(invalid);
    // Earlier versions named Brand identity and Production project. Kept clips carry the new keys, in the old keys' places;
    // the lookups are rebuilt on assembly.
    if (digest.schemaVersion === digestSchemaVersion) return digest;
    if ([2, 3, 4].includes(digest.schemaVersion)) digest.schemaVersion = 5;
    const renamed: Record<string, string> = { identity: 'brand', project: 'production' };
    const upgrade = (item: Record<string, unknown>) => !Object.keys(renamed).some(key => key in item) ? item :
        Object.fromEntries(Object.entries(item).flatMap(([key, value]) => key in renamed ? (renamed[key] in item ? [] : [[renamed[key], value]]) : [[key, value]]));
    for (const clip of Object.values(digest.clips) as { attributes?: Record<string, unknown> }[])
        if (record(clip) && record(clip.attributes)) clip.attributes = keyAudioAttributes(upgrade(clip.attributes!));
    // Takes kept unchanged on the next export keep their own copy of the Production.
    for (const [label, take] of Object.entries(digest.takes ?? {})) if (record(take)) digest.takes[label] = keyAudioTake(upgrade(take as Record<string, unknown>));
    return digest;
}

// The take files an index lists. A name this app would not write is ignored, so it is never read, kept or removed.
const takeFile = /^(?:Context\/)?Takes\/[a-z0-9-]*[a-f0-9]{16}\.json$/;
const indexedFile = (entry: unknown) => { const file = (entry as Partial<IndexTake> | undefined)?.file; return typeof file === 'string' && takeFile.test(file) ? file : undefined; };

// Reads a digest of any version as a whole. files names the take files it was read from.
// A take file that is gone leaves its clips out, with a notice, since nothing else describes them.
export async function readDigest(content: string | undefined, readFile: (name: string) => Promise<string | undefined>): Promise<{ digest: Digest | undefined; files: string[]; missing: string[] }> {
    const digest = parseDigest(content);
    if (digest?.schemaVersion !== digestSchemaVersion) return { digest, files: [], missing: [] };
    const files: string[] = [], missing: string[] = [];
    const takes: Digest['takes'] = {}, clips: Digest['clips'] = {};
    for (const [label, entry] of Object.entries(digest.takes)) {
        const file = indexedFile(entry), text = file && await readFile(file);
        if (!text) { missing.push(`${label}: its take file is no longer in the export folder. Export its clips again to restore them.`); continue; }
        const invalid = `The export's ${file} is invalid or from a newer version. The file has been preserved.`;
        let document: TakeDocument;
        try { document = JSON.parse(text); } catch (cause) { throw new Error(invalid, { cause }); }
        if (document?.schema !== takeSchema || document.schemaVersion !== takeSchemaVersion || !document.take?.angles || !document.clips) throw new Error(invalid);
        files.push(file); takes[label] = document.take; Object.assign(clips, document.clips);
    }
    return { digest: { ...digest, takes, clips }, files, missing };
}

const words = (text: string) => text.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').replace(/[’']/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').split(' ').filter(Boolean);
const time = (entry: DigestClip) => Date.parse(entry?.recorded?.at) || 0;
const byText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
// Unranked records no preference, so it never counts as worse than Preferred.
const rankOrder = (rank: string | null) => rank === 'approved' ? 1 : rank === 'fallback' ? 2 : 0;

// Match other angles to the primary by wording, not time: a word counts as matched
// when an n-gram containing it (up to three words) also occurs in the primary.
function matcher(primary: DigestLine[]) {
    const grams = [new Set<string>(), new Set<string>(), new Set<string>()];
    const all = primary.filter(line => !line.nonSpeech).flatMap(line => words(line.text));
    for (let n = 1; n <= 3; n++) for (let i = 0; i + n <= all.length; i++) grams[n - 1].add(all.slice(i, i + n).join(' '));
    const markers = new Set(primary.filter(line => line.nonSpeech).map(line => words(line.text).join(' ')));
    return (line: DigestLine) => {
        const list = words(line.text);
        if (line.nonSpeech) return { words: 0, matched: 0, same: markers.has(list.join(' ')) };
        const n = Math.min(3, list.length), covered = new Array<boolean>(list.length).fill(false);
        for (let i = 0; n && i + n <= list.length; i++) if (grams[n - 1].has(list.slice(i, i + n).join(' '))) covered.fill(true, i, i + n);
        const matched = covered.filter(Boolean).length;
        return { words: list.length, matched, same: !list.length || matched / list.length >= matchThreshold };
    };
}

function buildTake(group: TakeGroup, members: [string, DigestClip][], lines: Map<string, DigestLine[] | null>): DigestTake {
    const position = (camera: string) => { const index = cameraOrder.indexOf(camera); return index >= 0 ? index : camera ? cameraOrder.length : cameraOrder.length + 1; };
    const ordered = [...members].sort(([a, left], [b, right]) => position(left.attributes.camera) - position(right.attributes.camera) ||
        byText(left.attributes.camera, right.attributes.camera) || time(left) - time(right) || byText(a, b));
    const labels = new Map<string, string>(), used = new Map<string, number>();
    for (const [key, entry] of ordered) {
        const base = entry.attributes.camera || 'unassigned', count = (used.get(base) ?? 0) + 1;
        used.set(base, count); labels.set(key, count === 1 ? base : `${base}-${count}`);
    }
    const label = (key: string) => labels.get(key)!;
    // The primary angle is picture. Separately recorded audio leads only a take that has nothing else.
    const picture = ordered.filter(([, entry]) => entry.technical.media !== 'audio' && entry.attributes.camera !== 'W');
    const candidates = picture.some(([, entry]) => entry.attributes.camera === 'A') ? picture.filter(([, entry]) => entry.attributes.camera === 'A') : picture.length ? picture : ordered;
    const [primary, primaryEntry] = [...candidates].sort(([a, left], [b, right]) => rankOrder(left.attributes.rank) - rankOrder(right.attributes.rank) ||
        right.technical.durationMs - left.technical.durationMs || time(left) - time(right) || byText(a, b))[0];
    const warnings: string[] = [];
    const angles: Record<string, DigestAngle> = {};
    for (const [key, entry] of ordered) angles[label(key)] = { clip: key, camera: entry.attributes.camera, durationMs: entry.technical.durationMs, rank: entry.attributes.rank, role: entry.attributes.role ?? null, dialogueMatch: null };
    for (const [key] of ordered) if (lines.get(key) === null) warnings.push(`${label(key)}: dialogue is unavailable because its transcript is not in the export folder.`);
    const keyAudio = { dialogue: ordered.filter(([, entry]) => entry.attributes.keyAudio === 'dialogue').map(([key]) => key),
        music: ordered.filter(([, entry]) => entry.attributes.keyAudio === 'music').map(([key]) => key) };
    const dialogue: Record<string, DigestLine[]> = {};
    const angleDifferences: DigestTake['angleDifferences'] = [];
    if (keyAudio.dialogue.length) {
        for (const key of keyAudio.dialogue) dialogue[label(key)] = lines.get(key) ?? [];
        // Music only says there is a music track to use. Words found on it are listed too, under its own angle.
        for (const key of keyAudio.music) if (lines.get(key)?.length) dialogue[label(key)] = lines.get(key)!;
    } else {
        const main = lines.get(primary) ?? [];
        dialogue[label(primary)] = main;
        const match = matcher(main);
        for (const [key] of ordered) {
            const own = lines.get(key);
            if (key === primary || !own) continue;
            let total = 0, matched = 0;
            for (const line of own) {
                const result = match(line);
                total += result.words; matched += result.matched;
                if (!result.same) angleDifferences.push({ angle: label(key), ...line });
            }
            angles[label(key)].dialogueMatch = total ? Math.round(matched / total * 100) / 100 : null;
        }
        angleDifferences.sort((a, b) => byText(a.angle, b.angle) || a.startMs - b.startMs);
    }
    const byPrimary = [primaryEntry, ...ordered.map(([, entry]) => entry)];
    const scenes = [...new Set(byPrimary.map(entry => entry.attributes.scene).filter(Boolean))];
    if (!scenes.length) warnings.push('No clip in this take has a Scene.');
    else if (scenes.length > 1) warnings.push(`Angles have different Scenes; scene uses the first: ${scenes.map(scene => JSON.stringify(scene)).join(', ')}.`);
    // A note every angle shares reads as written. Otherwise it names its angles, so a W clip's "music bed" stays with that clip.
    const noteAngles = new Map<string, string[]>();
    for (const [key, entry] of [[primary, primaryEntry] as const, ...ordered.filter(([key]) => key !== primary)]) if (entry.attributes.notes)
        noteAngles.set(entry.attributes.notes, [...noteAngles.get(entry.attributes.notes) ?? [], label(key)]);
    return { ...group, angles, primary, role: primaryEntry.attributes.role ?? null, keyAudio, scene: scenes[0] ?? null,
        notes: [...noteAngles].map(([note, labels]) => labels.length === ordered.length ? note : labels.join(', ') + ': ' + note),
        dialogue, angleDifferences, warnings };
}

export interface DigestFolder {
    present: (path: string) => Promise<boolean>;
    // The other angles' dialogue, from their transcripts in the export folder.
    readLines: (id: string, entry: DigestClip) => Promise<DigestLine[] | null>;
    // Frame images present for a clip, or null when its Frames folder is missing.
    frameFiles: (id: string) => Promise<Set<string> | null>;
    // Remove a dropped clip's Frames folder and the files this app wrote for it.
    dropClip: (id: string) => Promise<void>;
}
// visual lists the Context/Visual/ files to write before the digest: spans that a version 1 digest kept in its takes.
export interface DigestMerge { digest: Digest; dropped: { id: string; media: string | null }[]; visual: { id: string; name: string; content: string }[] }
// Merge one exported clip into the digest by fingerprint, check every entry against the
// export folder, then rebuild the takes whose members changed.
export async function mergeDigest(existing: Digest | undefined, id: string, clip: DigestClip, content: ExportedContent, exportedAt: string,
    sessionNotices: string[], folder: DigestFolder, contents: ExportContents = 'full', sessionFailures: DigestFailure[] = [],
    hierarchy: DigestHierarchy = emptyHierarchy()): Promise<DigestMerge> {
    if (existing && digestContents(existing) !== contents) throw new Error(contentsMismatch(contents, contents === 'context' ? mediaEvidenceFor(existing, false, false) : undefined));
    const { present, readLines } = folder;
    const name = (key: string, entry: Partial<DigestClip>) => `${typeof entry?.originalFilename === 'string' ? entry.originalFilename : 'Clip'} (${key.slice(0, 8)})`;
    const notices = keptNotices(existing, exportedAt);
    notices.push(...sessionNotices);
    const failed = sessionFailed(existing, exportedAt, sessionFailures).filter(failure => failure.clip !== id);
    notices.push(...failed.map(failureNotice));
    const dropped: DigestMerge['dropped'] = [];
    const clips = new Map<string, DigestClip>(), changed = new Set([id]);
    for (const [key, entry] of Object.entries(existing?.clips ?? {})) {
        if (key === id) continue;
        // A full export's clips are anchored by their media, a Context export's by their transcript.
        const media = contents === 'context' ? entry?.paths?.transcript : entry?.paths?.media;
        if (typeof media !== 'string' || !entry.attributes || !entry.technical || !await present(media)) {
            // The folder is the record: a clip whose media is gone is cleaned up without a warning.
            dropped.push({ id: key, media: typeof media === 'string' ? media : null });
            if (/^[a-f0-9]{64}$/.test(key)) {
                try { await folder.dropClip(key); }
                catch (error) { notices.push(`${name(key, entry)}: its exported files could not all be removed. ${error instanceof Error ? error.message : String(error)}`); }
            }
            continue;
        }
        delete (entry.paths as unknown as Record<string, unknown>).frames;
        for (const role of ['proxy', 'subtitles', 'transcript', 'thumbnail', 'visual'] as const) {
            const path: unknown = entry.paths[role];
            // A version 1 digest has no paths.visual: its spans are still in the takes, moved below.
            if (role === 'visual' && path === undefined) continue;
            if (path === null || path === undefined) { entry.paths[role] = null; continue; }
            if (typeof path !== 'string' || !await present(path)) {
                entry.paths[role] = null; changed.add(key);
                notices.push(`${name(key, entry)}: ${typeof path === 'string' ? path : 'paths.' + role} is no longer in the export folder.`);
            }
        }
        clips.set(key, entry);
    }
    clips.set(id, clip);

    // Group by Production, Sequence, Shot and Take. A clip without a Shot is related to no other clip.
    const ordered = [...clips].sort(([a, left], [b, right]) => time(left) - time(right) || byText(a, b));
    type Group = { label: string; values: TakeGroup; members: [string, DigestClip][] };
    const grouped = new Map<string, Group>();
    for (const [key, entry] of ordered) {
        const { production, sequence, shot, take } = entry.attributes;
        const groupKey = shot ? JSON.stringify([production ?? '', sequence, shot, take ?? '']) : 'clip:' + key;
        if (!grouped.has(groupKey)) grouped.set(groupKey, { label: `${production ?? ''}/${sequence}/${shot || '#' + key.slice(0, 8)}/${take ?? ''}`,
            values: { production, sequence, shot, take }, members: [] });
        grouped.get(groupKey)!.members.push([key, entry]);
    }
    // Only a Camera makes a clip an angle. Clips without one are takes of their own, labelled in recording
    // order below, after the take their Shot and Take's labelled angles form. Recording times never decide this.
    const groups: Group[] = [];
    for (const group of grouped.values()) {
        const angles = group.members.filter(([, entry]) => entry.attributes.camera);
        if (angles.length) groups.push({ ...group, members: angles });
        for (const member of group.members) if (!member[1].attributes.camera) groups.push({ ...group, members: [member] });
    }
    const labels = new Set<string>();
    for (const group of groups) {
        let label = group.label;
        for (let count = 2; labels.has(label); count++) label = `${group.label} (${count})`;
        labels.add(label); group.label = label;
    }
    // A version 1 digest kept spans in its takes. They move to their clip's Context/Visual/ file,
    // without the frame links that are no longer in the export folder.
    const previous = new Map<string, DigestTake>(Object.entries(existing?.takes ?? {}));
    const visual: DigestMerge['visual'] = [];
    for (const take of previous.values()) {
        const legacy = (take as { visual?: Record<string, DigestSpan[]> })?.visual;
        if (legacy && typeof legacy === 'object') for (const [label, angle] of Object.entries(take.angles ?? {})) {
            const entry = typeof angle?.clip === 'string' && angle.clip !== id ? clips.get(angle.clip) : undefined;
            const spans = legacy[label];
            if (!entry || entry.paths.visual !== undefined || !Array.isArray(spans) || !spans.length) continue;
            const files = spans.some(span => span?.frame) ? await folder.frameFiles(angle.clip) : null;
            const kept = spans.filter(span => span && typeof span.description === 'string')
                .map(span => ({ ...span, frame: span.frame && files?.has(span.frame) ? span.frame : null }));
            entry.paths.visual = visualFileName(angle.clip, hierarchy.contextRoot);
            visual.push({ id: angle.clip, name: entry.paths.visual, content: visualDocument(angle.clip, entry, kept) });
        }
        delete (take as { visual?: unknown })?.visual;
    }
    for (const entry of clips.values()) entry.paths.visual ??= null;
    // Takes are rebuilt from their members. Only takes whose members changed are rebuilt now;
    // other angles' dialogue comes from their exported transcripts.
    const takes: [string, DigestTake][] = [];
    for (const group of groups) {
        const members = group.members.map(([key]) => key).sort();
        const before = previous.get(group.label);
        let take = before && !members.some(key => changed.has(key)) &&
            JSON.stringify(Object.values(before.angles ?? {}).map(angle => angle?.clip).sort()) === JSON.stringify(members) ? before : undefined;
        if (!take) {
            const lines = new Map<string, DigestLine[] | null>();
            for (const [key, entry] of group.members) lines.set(key, key === id ? content.lines : await readLines(key, entry));
            take = buildTake(group.values, group.members, lines);
        }
        for (const [, entry] of group.members) entry.take = group.label;
        takes.push([group.label, take]);
    }
    for (const [, take] of takes) addTimecodes(take, clips);
    return { digest: assemble(contents, exportedAt, takes, ordered, notices, failed, hierarchy), dropped, visual };
}

// The reading order and conventions, with paths as they are where this export keeps its agent files.
export function digestText(contents: ExportContents, contextRoot: '' | 'Context/' = 'Context/') {
    const atRoot = (text: string) => contextRoot === '' ? text.replace('the folder that contains Context/', 'the folder that holds digest.json').replaceAll('Context/', '') : text;
    return { readingOrder: readingOrders[contents].map(atRoot), conventions: Object.fromEntries(Object.entries(conventions).map(([key, text]) => [key, atRoot(text)])) };
}
function assemble(contents: ExportContents, exportedAt: string, takes: [string, DigestTake][], ordered: [string, DigestClip][],
    notices: string[], failed: DigestFailure[], hierarchy: DigestHierarchy, legacyVersion?: 1): Digest {
    const values = (field: 'brand' | 'series' | 'production') => [...new Set(ordered.map(([, entry]) => entry.attributes[field])
        .filter((value): value is string => typeof value === 'string' && !!value))].sort();
    const { links, primary } = hierarchy;
    notices = [...notices];
    const brandNames = [...new Set([...values('brand'), ...(primary.brand ? [primary.brand] : [])])].sort();
    const seriesNames = [...new Set([...values('series'), ...(primary.series ? [primary.series] : [])])].sort();
    const productionNames = [...new Set([...values('production'), ...(primary.production ? [primary.production] : [])])].sort();
    const key = (name: string) => brandKey(name);
    const named = <T,>(names: string[], entry: (name: string) => T) => Object.fromEntries(names.map(name => [name, entry(name)]));
    for (const name of brandNames) if (!key(name)) notices.push(`Brand ${name} has no key. Rename it with only letters, numbers, spaces and dashes, and export again.`);
    const unnamed = ordered.filter(([, entry]) => !entry.attributes.brand).map(([key, entry]) => `${entry.originalFilename} (${key.slice(0, 8)})`);
    if (unnamed.length) notices.push(`${unnamed.length === 1 ? 'This clip has' : `${unnamed.length} clips have`} no Brand: ${unnamed.slice(0, 10).join(', ')}${unnamed.length > 10 ? ', …' : ''}.`);
    if (!primary.brand) notices.push('No primary Brand was chosen for this export.');
    return {
        schema: digestSchema, schemaVersion: legacyVersion ?? digestSchemaVersion, generator: `Shot Manager ${version}`, exportedAt, contents,
        ...digestText(contents, hierarchy.contextRoot), scope: { brands: values('brand'), series: values('series'), productions: values('production') },
        primary: {
            brand: primary.brand ? { name: primary.brand, key: key(primary.brand) } : null,
            series: primary.series ? { name: primary.series, slug: optionSlug(primary.series) } : null,
            production: primary.production ? { name: primary.production, slug: optionSlug(primary.production) } : null,
        },
        brands: named(brandNames, name => ({ key: key(name) })),
        series: named(seriesNames, name => ({ slug: optionSlug(name), brands: links.series[name]?.brands ?? [] })),
        productions: named(productionNames, name => ({ slug: optionSlug(name), brands: links.productions[name]?.brands ?? [], series: links.productions[name]?.series ?? null })),
        roles: ordered.reduce((counts, [, entry]) => { counts[entry.attributes.role ?? 'unassigned']++; return counts; },
            Object.fromEntries([...Object.keys(roleLabels), 'unassigned'].map(key => [key, 0])) as Record<ClipRole | 'unassigned', number>),
        roleLegend,
        takes: Object.fromEntries(takes), clips: Object.fromEntries(ordered), failed, warnings: [...new Set(notices)],
    };
}

// One entry per line down to a depth: small to read, and still readable in parts by an agent that reads files by line.
type Depth = number | { [key: string]: Depth };
function layout(value: unknown, depth: Depth): string {
    if (!depth || !value || typeof value !== 'object' || !Object.keys(value).length) return JSON.stringify(value);
    const inner = (key: string) => typeof depth === 'number' ? depth - 1 : depth[key] ?? 0;
    return Array.isArray(value) ? '[\n' + value.map(item => layout(item, typeof depth === 'number' ? depth - 1 : 0)).join(',\n') + '\n]'
        : '{\n' + Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => JSON.stringify(key) + ': ' + layout(item, inner(key))).join(',\n') + '\n}';
}

// What the index says about a take, to choose the ones worth opening. Fields that would be empty are left out.
function indexTake(file: string, take: DigestTake, clips: Digest['clips']): IndexTake {
    const label = (id: string) => Object.entries(take.angles).find(([, angle]) => angle.clip === id)?.[0] ?? id;
    const said = Object.values(take.dialogue).flat().filter(line => !line.nonSpeech);
    const warnings = [...take.warnings, ...Object.entries(take.angles).flatMap(([angle, { clip }]) => [...clips[clip].warnings,
        ...(clips[clip].analysis.status === 'complete-with-warnings' ? ['Analysis completed with warnings.'] : [])].map(warning => `${angle}: ${warning}`))];
    const { dialogue, music } = take.keyAudio;
    return { file, production: take.production, sequence: take.sequence, shot: take.shot, take: take.take, role: take.role ?? null, scene: take.scene,
        ...(take.notes.length ? { notes: take.notes } : {}), primaryAngle: label(take.primary),
        ...(dialogue.length || music.length ? { keyAudioAngles: { dialogue: dialogue.map(label), music: music.map(label) } } : {}),
        sentences: said.length, speechMs: said.reduce((sum, line) => sum + line.endMs - line.startMs, 0),
        angles: Object.fromEntries(Object.entries(take.angles).map(([angle, { clip, durationMs, rank }]) =>
            [angle, { clip, originalFilename: clips[clip].originalFilename, durationMs, ...(rank ? { rank } : {}) }])),
        ...(warnings.length ? { warnings } : {}) };
}

// The files that hold a digest: the index, and one file per take named after its contents. A take that changes gets a
// new name, so files are never overwritten and digest.json, written last, always lists files that match it.
export function digestDocuments(digest: Digest, contextRoot: '' | 'Context/' = 'Context/'): { content: string; takes: { name: string; content: string }[] } {
    if (digest.schemaVersion === 1) return { content: JSON.stringify(digest, null, 2) + '\n', takes: [] };
    const takes: { name: string; content: string }[] = [], index: Record<string, IndexTake> = {};
    for (const [label, take] of Object.entries(digest.takes)) {
        const members = Object.values(take.angles).map(angle => angle.clip);
        const document: TakeDocument = { schema: takeSchema, schemaVersion: takeSchemaVersion, key: label, take,
            clips: Object.fromEntries(members.map(id => [id, digest.clips[id]])) };
        const content = layout(document, { take: { angles: 1, dialogue: 2, angleDifferences: 1 }, clips: 1 }) + '\n';
        const slug = optionSlug(label)?.slice(0, 60).replace(/-$/, '');
        const name = `${contextRoot}Takes/${slug ? slug + '-' : ''}${createHash('sha256').update(content).digest('hex').slice(0, 16)}.json`;
        takes.push({ name, content });
        index[label] = indexTake(name, take, digest.clips);
    }
    const { clips: _, ...rest } = digest;
    return { content: layout({ ...rest, takes: index }, { export: { sessions: 3 }, readingOrder: 1, conventions: 1, brands: 1, series: 1, productions: 1, roleLegend: 1, takes: 1, failed: 1, warnings: 1 }) + '\n', takes };
}

// This session's earlier notices, except those that are worked out again from the clips and failures at every write.
const derivedNotice = /^(?:Failed |No primary Brand was chosen|(?:This clip has|\d+ clips have) no Brand: |Brand .* has no key\.)/;
function keptNotices(existing: Digest | undefined, exportedAt: string) {
    return existing?.exportedAt === exportedAt && Array.isArray(existing.warnings)
        ? existing.warnings.filter(item => typeof item === 'string' && !derivedNotice.test(item)) : [];
}
const failureNotice = (failure: DigestFailure) =>
    `Failed ${failure.originalFilename} (${failure.clip.slice(0, 8)}): ${failure.error}${/[.!?]$/.test(failure.error) ? '' : '.'} It is not in this export.`;
// This session's failures: those already recorded in the digest and those the session still holds, one per clip, latest last.
function sessionFailed(existing: Digest | undefined, exportedAt: string, session: DigestFailure[]) {
    const recorded = existing?.exportedAt === exportedAt && Array.isArray(existing.failed) ? existing.failed.filter(failure =>
        typeof failure?.clip === 'string' && typeof failure.originalFilename === 'string' && typeof failure.error === 'string') : [];
    const byClip = new Map<string, DigestFailure>();
    for (const failure of [...recorded, ...session]) { byClip.delete(failure.clip); byClip.set(failure.clip, failure); }
    return [...byClip.values()];
}

const isSelection = (item: unknown): item is DigestSelection =>
    typeof (item as DigestSelection | undefined)?.clip === 'string' && typeof (item as DigestSelection).originalFilename === 'string';
const isSession = (item: unknown): item is DigestSession => {
    const session = item as DigestSession | undefined;
    return typeof session?.startedAt === 'string' && ['running', 'finished', 'cancelled'].includes(session.status) &&
        Number.isSafeInteger(session.selected) && Array.isArray(session.notExported) && session.notExported.every(isSelection);
};
// The digest with its export record brought up to date by one session. exported is the clip this write adds, which no
// session is missing any more. live names the sessions running in this app now, by startedAt: any other that still says
// running was cut short.
export function recordSession(digest: Digest, previous: DigestExport | undefined, session: DigestSession, live: ReadonlySet<string>, exported?: string): Digest {
    const recorded = (Array.isArray(previous?.sessions) ? previous.sessions : []).filter(isSession);
    // Another session can export a clip that failed in this one while this one is still running.
    const own = recorded.find(item => item.startedAt === session.startedAt);
    if (own) session = { ...session, notExported: session.notExported.filter(({ clip }) => own.notExported.some(item => item.clip === clip)) };
    const others = recorded.filter(item => item !== own)
        .map((item): DigestSession => ({ ...item, status: item.status === 'running' && !live.has(item.startedAt) ? 'cancelled' : item.status,
            notExported: item.notExported.filter(({ clip }) => clip !== exported) }));
    const ordered = [...others, session].sort((a, b) => byText(a.startedAt, b.startedAt));
    const sessions = ordered.filter((item, index) => index === ordered.length - 1 || item.status === 'running' || item.notExported.length)
        .map(({ startedAt, endedAt, status, selected, notExported }): DigestSession =>
            ({ startedAt, endedAt: endedAt ?? null, status, selected, exported: selected - notExported.length, notExported }));
    const { schema, schemaVersion, generator, exportedAt, contents, export: _, ...rest } = digest;
    return { schema, schemaVersion, generator, exportedAt, contents,
        export: { complete: sessions.every(item => item.status === 'finished' && !item.notExported.length), sessions }, ...rest };
}

// Record a clip that failed to export, without touching the clips and takes already in the digest.
// Returns undefined when there is nothing to write: the folder holds the other kind of export, or this
// session already published the clip, so the error came after its digest entry was written.
export function recordFailure(existing: Digest | undefined, failure: DigestFailure, exportedAt: string,
    sessionFailures: DigestFailure[], contents: ExportContents, hierarchy: DigestHierarchy = emptyHierarchy()): Digest | undefined {
    if (existing && digestContents(existing) !== contents) return;
    if (existing?.clips?.[failure.clip]?.exportedAt === exportedAt) return;
    return restateDigest(existing, exportedAt, [], [...sessionFailures, failure], contents, hierarchy);
}

// The digest as a session finds it, for a write that adds no clip: when the session starts, ends, or fails to export one.
// The folder's clips and takes stay as they are.
export function restateDigest(existing: Digest | undefined, exportedAt: string, sessionNotices: string[],
    sessionFailures: DigestFailure[], contents: ExportContents, hierarchy: DigestHierarchy = emptyHierarchy()): Digest {
    const notices = [...keptNotices(existing, exportedAt), ...sessionNotices];
    const failed = sessionFailed(existing, exportedAt, sessionFailures);
    notices.push(...failed.map(failureNotice));
    const ordered = Object.entries(existing?.clips ?? {}).filter(([, entry]) => entry?.attributes && entry.technical)
        .sort(([a, left], [b, right]) => time(left) - time(right) || byText(a, b));
    // A version 1 digest keeps its schema version, and its spans, until a clip is exported into it.
    return assemble(contents, exportedAt, Object.entries(existing?.takes ?? {}), ordered, notices, failed, hierarchy, (existing?.schemaVersion as number | undefined) === 1 ? 1 : undefined);
}

function timecodeAt(timing: Partial<DigestClip['time']> | undefined) {
    const rate = rational(timing?.timecodeRate), start = timing?.startTimecode;
    return (ms: number) => start && rate && Number.isFinite(ms) ? offsetTimecode(start, rate, Math.round(ms * rate / 1000)) ?? null : null;
}
// Source timecode for each sentence, from its clip's start timecode and rate.
function addTimecodes(take: DigestTake, clips: Map<string, DigestClip>) {
    const at = (key: string | undefined) => timecodeAt(key ? clips.get(key)?.time : undefined);
    const mark = (item: DigestLine, timecode: (ms: number) => string | null) => {
        item.startTimecode = timecode(item.startMs); item.endTimecode = timecode(item.endMs);
    };
    for (const [label, lines] of Object.entries(take.dialogue ?? {})) { const timecode = at(take.angles?.[label]?.clip); for (const line of lines ?? []) mark(line, timecode); }
    for (const line of take.angleDifferences ?? []) mark(line, at(take.angles?.[line.angle]?.clip));
}
