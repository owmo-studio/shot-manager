import type { VideoShot } from './shots';

// Discovery warnings that mean the file itself cannot be trusted. These block a shot;
// other metadata warnings are informational and only go to session diagnostics.
export const UNREADABLE_MEDIA_WARNING = 'Media metadata unavailable. The file may be unsupported, damaged, or FFprobe unavailable.';
export const NO_VIDEO_WARNING = 'No video stream was confirmed; inspect this file before committing.';

export function blockingMediaWarning(warnings: readonly string[] | undefined): string | undefined {
    return warnings?.find(warning => warning === UNREADABLE_MEDIA_WARNING || warning === NO_VIDEO_WARNING);
}

// Why an Import shot cannot be committed until its file changes, or undefined when it can be read.
// Commit skips these. A thumbnail that is still being prepared is not a failure.
export function unreadableShot(shot: Pick<VideoShot, 'available' | 'thumbnailStatus' | 'warnings'>): string | undefined {
    if (!shot.available) return 'The source file is not available.';
    if (shot.thumbnailStatus === 'failed') return blockingMediaWarning(shot.warnings) ?? 'No thumbnail could be made from the file. It may be unsupported or damaged.';
}
