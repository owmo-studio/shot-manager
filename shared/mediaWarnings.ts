// Discovery warnings that mean the file itself cannot be trusted. These block a shot;
// other metadata warnings are informational and only go to session diagnostics.
export const UNREADABLE_MEDIA_WARNING = 'Media metadata unavailable. The file may be unsupported, damaged, or FFprobe unavailable.';
export const NO_VIDEO_WARNING = 'No video stream was confirmed; inspect this file before committing.';

export function blockingMediaWarning(warnings: readonly string[] | undefined): string | undefined {
    return warnings?.find(warning => warning === UNREADABLE_MEDIA_WARNING || warning === NO_VIDEO_WARNING);
}
