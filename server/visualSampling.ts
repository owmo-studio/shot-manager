import { execFile, spawn } from 'node:child_process';
import { stat, writeFile } from 'node:fs/promises';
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

// Export one JPEG per described frame, at the analysis size and quality. Times are milliseconds
// from the first picture and were rounded from the frame's timestamp, so seeking to half a
// millisecond earlier lands on that same frame.
export async function exportFrameImages(input: string, timesMs: number[], pictureStart: number, signal: AbortSignal) {
    if (!Number.isFinite(pictureStart)) throw new Error('Unknown picture timing.');
    const images = new Map<number, Buffer>();
    for (const timeMs of [...new Set(timesMs)].sort((a, b) => a - b)) {
        signal.throwIfAborted();
        const seconds = Math.max(0, pictureStart + (timeMs - 0.5) / 1000);
        const { stdout } = await execute('ffmpeg', ['-nostdin', '-v', 'error', '-seek_timestamp', '1', '-ss', seconds.toFixed(6), '-i', input,
            '-map', '0:v:0', '-frames:v', '1', '-vf', "scale='min(960,iw)':-2", '-q:v', '3', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'],
            { signal, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 });
        if (!stdout.length) throw new Error(`No picture at ${timeMs} ms.`);
        images.set(timeMs, stdout);
    }
    return images;
}
