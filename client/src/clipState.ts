import type { VideoShot } from '../../shared/shots';
import type { StopScope } from '../../shared/ingestion';

// Waiting and transferring Commits share the same edit lock and Stop action.
export function hasPendingCommit(shot: Pick<VideoShot, 'ingestState'>) {
    return shot.ingestState === 'queued' || shot.ingestState === 'processing';
}

export function canStopClip(shot: VideoShot, kind: StopScope) {
    if (!hasPendingCommit(shot)) return false;
    if (kind === 'library') return shot.workKind === 'sync' || shot.workKind === 'commit' || shot.workKind === 'metadata';
    return shot.workKind === (kind === 'sync' ? 'sync' : undefined);
}
