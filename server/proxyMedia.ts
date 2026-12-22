import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseTimecode } from './sourceTimecode';
import { readEmbeddedContainer } from './embedded';
import { rational, sonyMetadata } from './videoMetadata';
import { proxyColor, verifyProxyColor, type StreamColor } from './proxyColor';

const execute = promisify(execFile);
type Tags = Record<string, string>;
type Stream = StreamColor & {
    sample_rate?: string; channels?: number; index: number; codec_type: string; codec_tag_string: string; id?: string; tags?: Tags;
    time_base: string; start_pts?: number; duration_ts?: number;
    start_time?: string; duration?: string; nb_frames?: string; r_frame_rate: string; avg_frame_rate: string;
};

async function probe(path: string, signal: AbortSignal) {
    const entries = [
        'stream=index,id,sample_rate,channels,codec_type,codec_tag_string,time_base,start_pts,duration_ts,start_time,duration,nb_frames,r_frame_rate,avg_frame_rate,pix_fmt,color_range,color_space,color_primaries,color_transfer',
        'stream_tags=timecode,com.apple.quicktime.colorSpace',
        'format_tags=timecode,com.apple.quicktime.colorSpace,CaptureGammaEquation,CaptureColorPrimaries,CodingEquations',
    ];
    const { stdout } = await execute('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file',
        '-show_entries', entries.join(':'),
        '-of', 'json', '-i', path], { signal, timeout: 30000, maxBuffer: 1024 * 1024 });
    const info: { streams: Stream[]; format?: { tags?: Tags } } = JSON.parse(stdout);
    const video = info.streams.find(stream => stream.codec_type === 'video'); // Same stream as -map 0:v:0.
    if (!video) throw new Error('Proxy timing check could not find a video stream.');
    return { video, streams: info.streams, tags: info.format?.tags };
}

function timecodeTag(tags?: Tags) {
    const label = Object.entries(tags ?? {}).find(([name]) => name.toLowerCase() === 'timecode')?.[1];
    // FFprobe uses a single frame digit at low rates (e.g. 10 fps).
    return label?.replace(/^([0-9]{2}:[0-9]{2}:[0-9]{2}[:;])([0-9])$/, (_, prefix, frame) => prefix + '0' + frame);
}

function sameRate(actual: string, expected: string) {
    const left = /^(\d+)\/(\d+)$/.exec(actual), right = /^(\d+)\/(\d+)$/.exec(expected);
    return !!left && !!right && BigInt(left[2]) > 0n && BigInt(right[2]) > 0n &&
        BigInt(left[1]) * BigInt(right[2]) === BigInt(right[1]) * BigInt(left[2]);
}

type LtcTable = NonNullable<ReturnType<typeof sonyMetadata>>['ltcTables'][number];

function sonyStart(table: LtcTable, playbackRate: number | null) {
    const { fps, halfStep, starts } = table;
    if (starts.length !== 1 || !starts[0] || !/^[\da-f]{8}$/i.test(starts[0])) {
        throw new Error('Sony LTC table has no unambiguous frame-zero timecode.');
    }
    const paired = halfStep === 'true';
    if ((halfStep !== 'false' && !paired) || !fps || !playbackRate || Math.round(playbackRate) !== fps * (paired ? 2 : 1)) {
        throw new Error('Sony LTC counting base does not match the video playback rate.');
    }
    const [ff, ss, mm, hh] = Buffer.from(starts[0], 'hex');
    const bcd = (byte: number, mask: number, max: number) => {
        const value = byte & mask;
        const decimal = (value >> 4) * 10 + (value & 15);
        if ((value & 15) > 9 || decimal > max) throw new Error('Invalid BCD in Sony frame-zero timecode.');
        return decimal;
    };
    const hours = bcd(hh, 0x3f, 23), minutes = bcd(mm, 0x7f, 59), seconds = bcd(ss, 0x7f, 59);
    let frames = bcd(ff, 0x3f, fps - 1);
    // SMPTE 12M counts frame pairs above 30 fps. At 50 fps the field bit is in the hours byte.
    if (paired) frames = frames * 2 + ((fps === 25 ? hh : ss) >> 7);
    const drop = (ff & 0x40) !== 0;
    if (drop && (fps !== 30 || playbackRate !== (paired ? 60000 : 30000) / 1001 ||
        (minutes % 10 !== 0 && seconds === 0 && frames < (paired ? 4 : 2)))) {
        throw new Error('Invalid drop-frame label or playback rate in Sony frame-zero timecode.');
    }
    const pad = (n: number) => String(n).padStart(2, '0');
    return [hours, minutes, seconds].map(pad).join(':') + (drop ? ';' : ':') + pad(frames);
}

// The playable length of an audio-only source, from its first audio stream or the container.
export async function audioDuration(path: string, signal: AbortSignal) {
    const { stdout } = await execute('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file', '-select_streams', 'a:0',
        '-show_entries', 'stream=duration:format=duration', '-of', 'json', '-i', path], { signal, timeout: 30000, maxBuffer: 1024 * 1024 });
    const info: { streams?: { duration?: string }[]; format?: { duration?: string } } = JSON.parse(stdout);
    if (!info.streams?.length) throw new Error('Audio proxy source has no audio stream.');
    const duration = Number(info.streams[0].duration ?? info.format?.duration);
    if (!Number.isFinite(duration) || duration <= 0) throw new Error('Audio proxy source has no playable duration.');
    return duration;
}

// A black-video proxy must hold ProRes picture for the whole recording and every audio stream.
export async function verifyAudioProxy(path: string, duration: number, signal: AbortSignal) {
    const { streams } = await probe(path, signal);
    const video = streams.find(stream => stream.codec_type === 'video')!;
    const length = Number(video.duration);
    if (video.codec_tag_string !== 'apco' || !streams.some(stream => stream.codec_type === 'audio') ||
        !Number.isFinite(length) || Math.abs(length - duration) > 0.1) throw new Error('Audio proxy verification failed.');
}

export async function inspectProxySource(path: string, signal: AbortSignal) {
    const { video, streams, tags } = await probe(path, signal);
    const embedded = await readEmbeddedContainer(path, signal);
    const track = embedded.tracks.find(item => item.handler === 'vide' && item.id === Number(video.id));
    const timing = track?.timing;
    // Some demuxers report the nominal rate as the average even for variable-rate material.
    const constantRate = timing && track.timeScale && timing.minimumDelta === timing.maximumDelta
        ? `${track.timeScale}/${timing.minimumDelta}` : undefined;
    const variable = timing ? timing.minimumDelta !== timing.maximumDelta : !sameRate(video.avg_frame_rate, video.r_frame_rate);
    const tracks = streams.filter(stream => stream.codec_tag_string === 'tmcd');
    // A VFR picture has no single counting rate. A QuickTime timecode track declares its own.
    const timecodeRate = variable ? (tracks.length === 1 ? tracks[0].avg_frame_rate : undefined)
        : constantRate ?? (rational(video.r_frame_rate) ? video.r_frame_rate : video.avg_frame_rate);
    const rate = rational(timecodeRate);
    const sony = sonyMetadata(embedded);
    const appleLog = !!track?.logProfiles.includes('com.apple.rec2020.apple-log') ||
        (tags?.['com.apple.quicktime.colorSpace'] ?? video.tags?.['com.apple.quicktime.colorSpace']) === 'apple_log';
    const starts = new Set<string>();
    let invalidCamera = false;
    for (const table of sony?.ltcTables ?? []) {
        try { starts.add(sonyStart(table, rate)); } catch { invalidCamera = true; }
    }
    const camera = starts.size === 1 ? [...starts][0] : undefined;
    const labels = new Set([...tracks.map(stream => timecodeTag(stream.tags)), timecodeTag(video.tags), timecodeTag(tags)]
        .filter((label): label is string => label !== undefined));
    let uncertainDropMode = false;
    for (const stream of streams.filter(stream => stream.codec_tag_string === 'rtmd')) {
        const label = timecodeTag(stream.tags);
        if (label === undefined) continue;
        if (!tracks.length && !label.includes(';') && (rate === 30000/1001 || rate === 60000/1001)) uncertainDropMode = true;
        labels.add(label);
    }
    const wrapper = labels.size === 1 ? [...labels][0] : undefined;
    const timecode = camera ?? (!starts.size && wrapper && rate && !uncertainDropMode && parseTimecode(wrapper, rate) ? wrapper : undefined);
    const zeroWithoutClock = !rate && !tracks.length && !invalidCamera && /^00:00:00[:;]00$/.test(wrapper ?? '');
    const unresolvedTimecode = !timecode && !zeroWithoutClock && !!(labels.size || tracks.length || starts.size || invalidCamera);
    const tickSeconds = rational(video.time_base);
    return {
        color: proxyColor(video, sony ?? {
            gamma: tags?.CaptureGammaEquation, primaries: tags?.CaptureColorPrimaries, matrix: tags?.CodingEquations,
        }, appleLog),
        timecode, timecodeRate, unresolvedTimecode,
        copyTimecodeStream: variable && timecode && tracks.length === 1 && timecodeTag(tracks[0].tags) === timecode
            ? tracks[0].index : undefined,
        audioRate: Number(streams.find(stream => stream.codec_type === 'audio')?.sample_rate),
        hasAudio: streams.some(stream => stream.codec_type === 'audio'),
        audioStreams: streams.filter(stream => stream.codec_type === 'audio').map(stream => ({ rate: Number(stream.sample_rate), channels: Number(stream.channels) })),
        pictureStart: tickSeconds && video.start_pts !== undefined ? video.start_pts * tickSeconds : Number(video.start_time),
        constantRate,
        reportedRate: !timing && rational(video.r_frame_rate) && sameRate(video.r_frame_rate, video.avg_frame_rate) ? video.r_frame_rate : undefined,
        videoRate: video.r_frame_rate,
        durationSeconds: tickSeconds && video.duration_ts !== undefined ? video.duration_ts * tickSeconds : Number(video.duration),
        frameCount: Number(video.nb_frames) > 0 ? Number(video.nb_frames) : undefined,
        variable,
    };
}

export async function verifyProxy(path: string, expected: Awaited<ReturnType<typeof inspectProxySource>>, signal: AbortSignal) {
    const { video, streams, tags } = await probe(path, signal);
    const tracks = streams.filter(stream => stream.codec_tag_string === 'tmcd');
    if (tracks.length !== (expected.timecode ? 1 : 0) || timecodeTag(tracks[0]?.tags) !== expected.timecode ||
        timecodeTag(video.tags) !== expected.timecode) {
        throw new Error(`Proxy timecode verification failed (expected ${expected.timecode ?? 'untagged'}, found ${timecodeTag(tracks[0]?.tags) ?? 'no timecode track'}).`);
    }
    if (expected.variable && expected.timecode && expected.timecodeRate && !sameRate(tracks[0].avg_frame_rate, expected.timecodeRate))
        throw new Error('Proxy timecode counting rate differs from the source.');
    // Without a source sample table (e.g. fragmented MP4), compare the reported rate
    // when both files agree internally. VFR averages can differ from their nominal rates.
    const rate = expected.constantRate ?? (sameRate(video.r_frame_rate, video.avg_frame_rate) ? expected.reportedRate : undefined);
    if (rate && (!sameRate(video.r_frame_rate, rate) || !sameRate(video.avg_frame_rate, rate) ||
        (tracks.length && !sameRate(tracks[0].avg_frame_rate, rate)))) {
        throw new Error('Proxy frame rate differs from the source.');
    }
    if (expected.frameCount !== undefined && Number(video.nb_frames) !== expected.frameCount) {
        throw new Error(`Proxy frame count differs from the source (expected ${expected.frameCount}, found ${video.nb_frames ?? 'unknown'}).`);
    }
    verifyProxyColor(expected.color, video, tags);
}
