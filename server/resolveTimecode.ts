import type { SourceTiming } from './exportPlan';
import { inspectProxySource } from './proxyMedia';
import { parseTimecode } from './sourceTimecode';
import { rational } from './videoMetadata';

// Resolve's Media Pool CSV uses the boundary after the final frame for End TC.
export function resolveTimecodeFields(start: string, rate: number, frames: number): Record<string, string> {
    const parsed = parseTimecode(start, rate);
    if (!parsed || !Number.isSafeInteger(frames) || frames < 1) return {};
    const { fps, skipped, startFrame, drop } = parsed;
    const tenMinutes = 600 * fps - 9 * skipped;
    const endFrame = (startFrame + frames) % (144 * tenMinutes);
    // The first minute in each ten-minute cycle retains all its frame labels.
    const withinCycle = endFrame % tenMinutes;
    const shortenedMinutes = Math.max(0, Math.floor((withinCycle - skipped) / (60 * fps - skipped)));
    const label = endFrame + skipped * (9 * Math.floor(endFrame / tenMinutes) + shortenedMinutes);
    const seconds = Math.floor(label / fps);
    const pad = (n: number) => String(n).padStart(2, '0');
    const end = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(pad).join(':')
        + (drop ? ';' : ':') + pad(label % fps);
    return { 'Start TC': start, 'End TC': end };
}

export async function readResolveTimecode(path: string, signal: AbortSignal, knownTiming?: SourceTiming): Promise<Record<string, string>> {
    // Older Libraries lack stored timing. Read the exported clip's original and reuse the encoder's Sony LTC interpretation.
    let source;
    try { source = knownTiming ?? await inspectProxySource(path, signal); }
    catch { signal.throwIfAborted(); return {}; }
    const rate = rational(source.timecodeRate) ?? rational(source.videoRate);
    if (source.variable && source.timecode && !source.unresolvedTimecode && rate)
        return resolveTimecodeFields(source.timecode, rate, Math.round(source.durationSeconds * rate));
    if (source.unresolvedTimecode || !rate || !source.frameCount) return {};
    if (source.variable) {
        // Keep a VFR range only when its sample count and duration agree on the playback frame grid.
        if (!source.durationSeconds || Math.round(source.durationSeconds * rate) !== source.frameCount) return {};
    }
    return resolveTimecodeFields(source.timecode ?? '00:00:00:00', rate, source.frameCount);
}
