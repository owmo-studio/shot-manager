import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
export const visualSamplingMethod = 'adaptive-2hz-1-per-second-max-15s-v3';
const width = 160, height = 96, channels = 3;
const previewBytes = width * height * channels;
// A view that holds this many half-second checks is sampled again, so a locked-off shot of someone
// demonstrating something is still described every 15 seconds.
const maxRunPreviews = 30;

export type SampleSpan = [number, number];

// Compare against the first preview of the run, not the previous preview:
// slow changes accumulate instead of disappearing between successive checks.
function hasChanged(anchor: Buffer, preview: Buffer) {
    const columns = 8, rows = 6;
    const tileBytes = previewBytes / (columns * rows);
    const totals = new Uint32Array(columns * rows);
    let offset = 0;
    for (let y = 0; y < height; y++) {
        const row = Math.floor(y / (height / rows)) * columns;
        for (let x = 0; x < columns; x++) {
            let sum = 0;
            const end = offset + tileBytes / (height / rows);
            while (offset < end) {
                sum += Math.abs(anchor[offset] - preview[offset]);
                offset++;
            }
            totals[row + x] += sum;
        }
    }
    let changedTiles = 0, total = 0;
    const strong = 60 * tileBytes;
    for (const [tile, sum] of totals.entries()) {
        if (sum >= strong && ((tile % columns !== 0 && totals[tile - 1] >= strong) ||
            (tile >= columns && totals[tile - columns] >= strong))) return true;
        if (sum >= 24 * tileBytes) changedTiles++;
        total += sum;
    }
    return changedTiles >= 8 && total >= 22 * previewBytes;
}

// FFmpeg limits expression nesting. Branch on the sorted frame numbers so even
// long, variable-rate shots need only logarithmic nesting and comparisons.
function frameSelection(indices: number[], first = 0, last = indices.length): string {
    if (last - first === 1) return `eq(n,${indices[first]})`;
    const mid = Math.floor((first + last) / 2);
    return `if(lt(n,${indices[mid]}),${frameSelection(indices, first, mid)},${frameSelection(indices, mid, last)})`;
}

async function selectionFilter(scratch: string, name: string, indices: number[], scale: string, signal: AbortSignal) {
    const path = join(scratch, name + '.ffgraph');
    await writeFile(path, `select='${frameSelection(indices)}',scale=${scale}`, {flag:'wx', signal});
    return path;
}

async function previewRuns(input: string, filter: string, count: number, signal: AbortSignal) {
    const child = spawn('ffmpeg', ['-nostdin','-v','error','-i',input,'-map','0:v:0','-/filter:v',filter,
        '-fps_mode','passthrough','-f','rawvideo','-pix_fmt','rgb24','pipe:1'], {signal, stdio:['ignore','pipe','pipe']});
    let diagnostic = '';
    child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-4096); });
    const closed = new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, reason) => {
            if (code === 0) resolve();
            else reject(new Error('Visual preview failed: ' + (diagnostic.trim() || reason || code)));
        });
    });
    const runs: {first: number; last: number}[] = [];
    let index = 0, first = 0;
    async function readPreviews() {
        let anchor: Buffer | undefined;
        let preview = Buffer.allocUnsafe(previewBytes), filled = 0;
        for await (const chunk of child.stdout) {
            for (let offset = 0; offset < chunk.length;) {
                const bytes = Math.min(previewBytes - filled, chunk.length - offset);
                chunk.copy(preview, filled, offset, offset + bytes);
                filled += bytes;
                offset += bytes;
                if (filled !== previewBytes) continue;
                if (!anchor || index - first >= maxRunPreviews || hasChanged(anchor, preview)) {
                    if (anchor) runs.push({first, last:index - 1});
                    first = index;
                    anchor = preview;
                    preview = Buffer.allocUnsafe(previewBytes);
                }
                filled = 0;
                index++;
            }
        }
        if (filled || index !== count) throw new Error(`Expected ${count} visual previews, received ${index} complete frames.`);
        runs.push({first, last:index - 1});
    }
    try { await Promise.all([closed, readPreviews()]); }
    finally { if (child.exitCode === null && child.signalCode === null) child.kill(); }
    return runs;
}

export async function extractFrames(input: string, scratch: string, duration: number, start: number, signal: AbortSignal) {
    // Map the half-second grid to actual presentation timestamps, including held VFR frames.
    const { stdout } = await execute('ffprobe', ['-v','error','-select_streams','v:0','-show_entries',
        'frame=best_effort_timestamp_time','-of','csv=p=0',input], { signal, maxBuffer: 64 * 1024 * 1024 });
    const times = stdout.split(/\r?\n/).map(line => line.split(',')[0]).filter(Boolean).map(Number);
    if (!times.length || times.some(time => !Number.isFinite(time))) throw new Error('Unknown frame timestamps.');
    const checks: number[] = [];
    let frame = 0;
    for (let point = 0; point < duration; point += 0.5) {
        while (frame + 1 < times.length && times[frame + 1] <= start + point + 0.000001) frame++;
        if (frame !== checks.at(-1)) checks.push(frame);
    }
    if (!checks.length) throw new Error('No playable frames to sample.');
    const previewFilter = await selectionFilter(scratch, 'previews', checks, width + ':' + height + ':flags=area', signal);
    const runs = await previewRuns(input, previewFilter, checks.length, signal);
    const timeMs = (index: number) => Math.max(0, Math.round((times[index] - start) * 1000));
    const bySecond = new Map<number, {index: number; span: SampleSpan}>();
    for (const {first, last} of runs) {
        const index = checks[Math.ceil((first + last) / 2)];
        const second = Math.floor(timeMs(index) / 1000);
        const span: SampleSpan = [timeMs(checks[first]), timeMs(checks[last])];
        const previous = bySecond.get(second);
        // Prefer the longer stable view; keep the earlier frame on a tie.
        // Never extend a description's span over a visually different run.
        if (!previous || span[1] - span[0] > previous.span[1] - previous.span[0]) {
            bySecond.set(second, {index, span});
        }
    }
    const selected = Array.from(bySecond.values());
    const filter = await selectionFilter(scratch, 'representatives', selected.map(frame => frame.index), "'min(960,iw)':-2", signal);
    const warnings: string[] = [];
    try {
        await execute('ffmpeg', ['-nostdin','-v','error','-n','-i',input,'-map','0:v:0','-/filter:v',filter,
            '-fps_mode','passthrough','-q:v','3',join(scratch,'frame-%06d.jpg')], { signal });
    } catch (error) {
        signal.throwIfAborted();
        if (!await stat(join(scratch,'frame-000001.jpg')).then(file => file.size > 0, () => false)) throw error;
        warnings.push('Frame extraction ended early. Remaining samples are recorded individually.');
    }
    const frames = selected.map(({index, span}, i) => ({
        timeMs: timeMs(index),
        sampleSpanMs: span,
        path: join(scratch, 'frame-' + String(i + 1).padStart(6,'0') + '.jpg')
    }));
    return {frames, warnings};
}

// Exported frame images carry a key in a JPEG comment: the Library proxy they came from, the frame's time
// and how the image was made. A later Export keeps an image whose key still matches instead of extracting it again.
const frameKeyPrefix = 'shot-manager-frame:';
const frameExportMethod = 'mjpeg-q3-960w-v1';
export function exportFrameKey(proxyIdentity: string, timeMs: number) {
    // The proxy's file ID, size and modification time. The volume number changes when a share is mounted again.
    const [, inode, size, modified] = proxyIdentity.split(':');
    return createHash('sha256').update(JSON.stringify([frameExportMethod, inode, size, modified, timeMs])).digest('hex').slice(0, 32);
}
// The comment goes after the JFIF header, which readers expect straight after the start of the image.
export function withFrameKey(jpeg: Buffer, key: string) {
    if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error('Frame image is not a JPEG.');
    let offset = 2;
    if (jpeg[2] === 0xff && jpeg[3] === 0xe0 && jpeg.length >= 6) offset = 4 + jpeg.readUInt16BE(4);
    const payload = Buffer.from(frameKeyPrefix + key, 'latin1');
    const header = Buffer.alloc(4);
    header.writeUInt16BE(0xfffe, 0); header.writeUInt16BE(payload.length + 2, 2);
    return Buffer.concat([jpeg.subarray(0, offset), header, payload, jpeg.subarray(offset)]);
}
// Reads the key from the first bytes of an exported image, or null when it has none.
export const frameKeyBytes = 512;
export function frameKeyOf(head: Buffer) {
    if (head.length < 4 || head[0] !== 0xff || head[1] !== 0xd8) return null;
    for (let offset = 2; offset + 4 <= head.length && head[offset] === 0xff;) {
        const marker = head[offset + 1], length = head.readUInt16BE(offset + 2);
        // Stop at the image data or the first frame header: the key is written before both.
        if (marker === 0xda || (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) || length < 2) return null;
        if (marker === 0xfe && offset + 2 + length <= head.length) {
            const text = head.subarray(offset + 4, offset + 2 + length).toString('latin1');
            if (text.startsWith(frameKeyPrefix)) return text.slice(frameKeyPrefix.length);
        }
        offset += 2 + length;
    }
    return null;
}

// Each image is seeked from the start of the proxy as one ffmpeg run, which pays for opening the
// proxy every time. One pass decodes every picture up to the last one needed. Over a network share,
// a seek costs about half a second when two run at once, and a pass reads the proxy at about 80 MB/s.
const seekSeconds = 0.5, passBytesPerSecond = 80e6, seekConcurrency = 2;
function preferPass(count: number, lastSeconds: number, durationSeconds?: number, proxyBytes?: number) {
    if (count < 8 || !durationSeconds || !proxyBytes || !(durationSeconds > 0)) return false;
    const passBytes = proxyBytes * Math.min(1, (lastSeconds + 5) / durationSeconds);
    return passBytes / passBytesPerSecond + 2 < count * seekSeconds;
}

// The number of sorted targets at or before x, as a binary search with logarithmic nesting.
function countAtOrBefore(targets: string[], first = 0, last = targets.length): string {
    if (first === last) return String(first);
    const mid = Math.floor((first + last) / 2);
    return `if(lt(t,${targets[mid]}),${countAtOrBefore(targets, first, mid)},${countAtOrBefore(targets, mid + 1, last)})`;
}

// One decoding pass that keeps, for each target, the first picture at or after it, as a seek would.
// The select filter keeps the count of targets already passed, so a picture is kept when it passes another.
// showinfo reports each kept picture's timestamp, which says which targets it stands for.
async function extractInOnePass(input: string, targets: number[], pictureStart: number, signal: AbortSignal, found: (timesMs: number[]) => void) {
    const scratch = await mkdtemp(join(tmpdir(), 'shot-manager-frames-'));
    const images = new Map<number, Buffer>();
    try {
        const seconds = targets.map(timeMs => (pictureStart + (timeMs - 0.5) / 1000).toFixed(6));
        const limits = seconds.map(Number);
        const filter = join(scratch, 'frames.ffgraph');
        await writeFile(filter, `select='st(1,${countAtOrBefore(seconds)});st(2,gt(ld(1),ld(0)));st(0,ld(1));ld(2)',showinfo,scale='min(960,iw)':-2`, { flag: 'wx', signal });
        // Reading stops a few seconds past the last target. A picture this misses is seeked on its own.
        const duration = Math.max(1, limits.at(-1)! - pictureStart + 5);
        const child = spawn('ffmpeg', ['-nostdin', '-hide_banner', '-nostats', '-loglevel', 'info', '-copyts', '-t', duration.toFixed(3), '-i', input,
            '-map', '0:v:0', '-/filter:v', filter, '-fps_mode', 'passthrough', '-q:v', '3', '-f', 'image2', join(scratch, 'frame-%06d.jpg')],
            { signal, stdio: ['ignore', 'ignore', 'pipe'] });
        const outputs: number[][] = [];
        let timeBase: number | undefined, passed = 0, pending = '', diagnostic = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk: string) => {
            const lines = (pending + chunk).split(/\r?\n/);
            pending = lines.pop() ?? '';
            for (const line of lines) {
                const base = /\[Parsed_showinfo_\d+ @ [^\]]+\] config in time_base: (\d+)\/(\d+)/.exec(line);
                const shown = /\[Parsed_showinfo_\d+ @ [^\]]+\] n:\s*\d+ pts:\s*(-?\d+) /.exec(line);
                if (base) timeBase = Number(base[1]) / Number(base[2]);
                else if (shown && timeBase) {
                    // The same arithmetic as the select filter's t, so each picture stands for the targets it passed.
                    const time = Number(shown[1]) * timeBase, start = passed;
                    while (passed < limits.length && limits[passed] <= time) passed++;
                    outputs.push(targets.slice(start, passed));
                    found(targets.slice(start, passed));
                } else if (!line.includes('Parsed_showinfo')) diagnostic = (diagnostic + line + '\n').slice(-4096);
            }
        });
        await new Promise<void>((resolve, reject) => {
            child.once('error', reject);
            child.once('close', (code, reason) => code === 0 ? resolve() : reject(new Error('Frame extraction failed: ' + (diagnostic.trim().split('\n').at(-1) || reason || code))));
        });
        for (const [index, times] of outputs.entries()) {
            const image = await readFile(join(scratch, `frame-${String(index + 1).padStart(6, '0')}.jpg`)).catch(() => undefined);
            if (image?.length) for (const timeMs of times) images.set(timeMs, image);
        }
        return images;
    } finally { await rm(scratch, { recursive: true, force: true }); }
}

// Whether the proxy ends before a time: pictures can be read near it, and none is at or after it.
// The read starts at the keyframe before that time, or at the last one when the time is past the end.
async function endsBefore(input: string, seconds: number, signal: AbortSignal) {
    const { stdout } = await execute('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file', '-select_streams', 'v:0',
        '-read_intervals', seconds.toFixed(6) + '%', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', input], { signal, maxBuffer: 64 * 1024 * 1024 });
    const times = stdout.split(/\r?\n/).map(line => line.split(',')[0]).filter(Boolean).map(Number);
    return times.length > 0 && times.every(time => time < seconds);
}

// Returns undefined when the proxy has no picture at or after the time. Other failures are thrown.
async function seekFrame(input: string, timeMs: number, pictureStart: number, signal: AbortSignal) {
    const seconds = Math.max(0, pictureStart + (timeMs - 0.5) / 1000);
    try {
        const { stdout } = await execute('ffmpeg', ['-nostdin', '-v', 'error', '-seek_timestamp', '1', '-ss', seconds.toFixed(6), '-i', input,
            '-map', '0:v:0', '-frames:v', '1', '-vf', "scale='min(960,iw)':-2", '-q:v', '3', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'],
            { signal, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 });
        return stdout.length ? stdout : undefined;
    } catch (error) {
        signal.throwIfAborted();
        // Past the last picture, ffmpeg 9 fails where earlier versions wrote nothing and succeeded.
        if (await endsBefore(input, seconds, signal).catch(() => false)) return undefined;
        signal.throwIfAborted();
        throw error;
    }
}

// Export one JPEG per described frame, at the analysis size and quality. Times are milliseconds
// from the first picture and were rounded from the frame's timestamp, so the first picture at or after
// half a millisecond earlier is that same frame. Times without a picture, such as past the end, are missing.
// progress is called as each image is found.
export async function exportFrameImages(input: string, timesMs: number[], pictureStart: number, signal: AbortSignal,
    options: { durationSeconds?: number; proxyBytes?: number; progress?: (done: number, total: number) => void } = {}) {
    if (!Number.isFinite(pictureStart)) throw new Error('Unknown picture timing.');
    const targets = [...new Set(timesMs)].sort((a, b) => a - b);
    let images = new Map<number, Buffer>();
    const report = () => options.progress?.(images.size, targets.length);
    let method: 'pass' | 'seek' = 'seek';
    if (targets.length && preferPass(targets.length, targets.at(-1)! / 1000, options.durationSeconds, options.proxyBytes)) {
        method = 'pass';
        let done = 0;
        try { images = await extractInOnePass(input, targets, pictureStart, signal, times => { done += times.length; options.progress?.(done, targets.length); }); }
        catch { signal.throwIfAborted(); images = new Map(); }
        report();
    }
    // Seek whatever one pass did not find, a few at a time.
    const remaining = targets.filter(timeMs => !images.has(timeMs));
    const missing: number[] = [];
    await Promise.all(Array.from({ length: Math.min(seekConcurrency, remaining.length) }, async () => {
        for (let timeMs = remaining.shift(); timeMs !== undefined; timeMs = remaining.shift()) {
            signal.throwIfAborted();
            const image = await seekFrame(input, timeMs, pictureStart, signal);
            if (image) images.set(timeMs, image); else missing.push(timeMs);
            report();
        }
    }));
    return { images, missing: missing.sort((a, b) => a - b), method };
}
