import type { SourceTiming } from './exportPlan';
import { inspectProxySource } from './proxyMedia';
import { offsetTimecode } from './sourceTimecode';
import { rational } from './videoMetadata';

// Resolve's Media Pool CSV uses the boundary after the final frame for End TC.
export function resolveTimecodeFields(start: string, rate: number, frames: number): Record<string, string> {
    const end = frames >= 1 ? offsetTimecode(start, rate, frames) : undefined;
    return end ? { 'Start TC': start, 'End TC': end } : {};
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
