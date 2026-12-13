// SMPTE labels count nominal frames. Drop-frame labels skip numbers, not samples.
export function parseTimecode(start: string, rate: number) {
    const parts = /^(\d{2}):(\d{2}):(\d{2})([:;])(\d{2,3})$/.exec(start);
    const fps = Math.round(rate);
    if (!parts || !Number.isFinite(rate) || fps < 1 || fps > 120 ||
        (rate !== fps && Math.abs(rate - fps * 1000 / 1001) > 1e-6)) return;
    const [h, m, s, f] = [parts[1], parts[2], parts[3], parts[5]].map(Number);
    const drop = parts[4] === ';';
    if (h > 23 || m > 59 || s > 59 || f >= fps || (drop && (rate === fps || (fps !== 30 && fps !== 60)))) return;
    const skipped = drop ? fps / 15 : 0;
    if (m % 10 && !s && f < skipped) return;
    const minutes = h * 60 + m;
    const startFrame = ((minutes * 60 + s) * fps + f) - skipped * (minutes - Math.floor(minutes / 10));
    return { fps, skipped, startFrame, drop };
}

// The label of the frame `frames` after start, wrapping at 24 hours. Drop-frame labels skip
// two (or four) numbers at each minute except every tenth.
export function offsetTimecode(start: string, rate: number, frames: number): string | undefined {
    const parsed = parseTimecode(start, rate);
    if (!parsed || !Number.isSafeInteger(frames) || frames < 0) return;
    const { fps, skipped, startFrame, drop } = parsed;
    const tenMinutes = 600 * fps - 9 * skipped;
    const frame = (startFrame + frames) % (144 * tenMinutes);
    // The first minute in each ten-minute cycle retains all its frame labels.
    const withinCycle = frame % tenMinutes;
    const shortenedMinutes = Math.max(0, Math.floor((withinCycle - skipped) / (60 * fps - skipped)));
    const label = frame + skipped * (9 * Math.floor(frame / tenMinutes) + shortenedMinutes);
    const seconds = Math.floor(label / fps);
    const pad = (n: number) => String(n).padStart(2, '0');
    return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(pad).join(':')
        + (drop ? ';' : ':') + pad(label % fps);
}
