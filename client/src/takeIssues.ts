import type { VideoShot } from '../../shared/shots';
import { deviceLabel } from './mediaInfo';

const clipKey = (clip: VideoShot) => clip.fingerprint?.value ?? clip.id;
// The same grouping as the agent digest's takes: Production, Sequence and Shot.
function shotKey(clip: VideoShot) {
    const data = clip.organization;
    return data?.shot ? JSON.stringify([data.production ?? '', data.sequence, data.shot]) : null;
}
// What can record a take only once: the Camera, or the recognized device when no Camera is set. Separately recorded
// audio is left out, since one take can have several transmitters.
function recorder(clip: VideoShot) {
    if (clip.mediaKind === 'audio' || clip.organization?.camera === 'W') return null;
    if (clip.organization?.camera) return `Camera ${clip.organization.camera}`;
    const device = deviceLabel(clip.metadata.device, true);
    return device && `${device}, no Camera set`;
}

// Why each selected clip's Take looks wrong, by clip ID. Advice only: nothing is changed or blocked.
// `clips` is every clip to compare with. A clip listed twice, as in Import and the Library, counts once and the first wins.
export function takeIssues(selected: VideoShot[], clips: VideoShot[]): Map<string, string> {
    const issues = new Map<string, string>();
    const wanted = new Set(selected.map(shotKey).filter(key => key !== null));
    if (!wanted.size) return issues;
    const groups = new Map<string, VideoShot[]>();
    const seen = new Set<string>();
    for (const clip of [...selected, ...clips]) {
        const id = clipKey(clip), key = shotKey(clip);
        if (seen.has(id)) continue;
        seen.add(id);
        if (key === null || !wanted.has(key)) continue;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key)!.push(clip);
    }
    for (const clip of selected) {
        const key = shotKey(clip);
        if (key === null) continue;
        const { shot, take } = clip.organization!;
        const others = groups.get(key)!.filter(other => clipKey(other) !== clipKey(clip));
        const takes = new Set(others.map(other => other.organization!.take).filter(value => value !== null));
        if (take === null) {
            if (takes.size) issues.set(clip.id, `This clip has no Take, but other clips of Shot ${shot} do.`);
            continue;
        }
        const reasons: string[] = [];
        const source = recorder(clip);
        const repeats = source ? others.filter(other => other.organization!.take === take && recorder(other) === source) : [];
        if (repeats.length) {
            const names = repeats.slice(0, 3).map(other => other.filename).join(', ') + (repeats.length > 3 ? ` and ${repeats.length - 3} more` : '');
            reasons.push(`Shot ${shot}, Take ${take} is already used by ${names} (${source}). One camera records a take once, so check the Take and Camera.`);
        }
        if (take > 1 && !takes.has(take - 1)) {
            const below = Math.max(0, ...[...takes].filter(value => value < take));
            const first = below + 1, last = take - 1;
            reasons.push(`Shot ${shot} has a Take ${take} but no Take ${first === last ? first : `${first} to ${last}`}.`);
        }
        if (reasons.length) issues.set(clip.id, reasons.join('\n'));
    }
    return issues;
}
