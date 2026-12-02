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
