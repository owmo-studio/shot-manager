import type { VideoShot } from '../../shared/shots';
import type { StopScope } from '../../shared/ingestion';

// Waiting and transferring Commits share the same edit lock and Stop action.
export function hasPendingCommit(shot: Pick<VideoShot, 'ingestState'>) {
    return shot.ingestState === 'queued' || shot.ingestState === 'processing';
}

// The operation holding a shot's edit lock, as the interface names it.
export function lockingWork(shot: Pick<VideoShot, 'workKind'>) {
    return shot.workKind === 'sync' ? 'Export' : shot.workKind === 'delete' ? 'Delete'
        : shot.workKind === 'rebuild' ? 'Rebuild Shot Outputs' : shot.workKind === 'cleanup' ? 'Clean Orphaned Data' : 'Commit';
}

export function canStopClip(shot: VideoShot, kind: StopScope) {
    if (!hasPendingCommit(shot)) return false;
    if (kind === 'library') return shot.workKind === 'sync' || shot.workKind === 'commit' || shot.workKind === 'metadata';
    return shot.workKind === (kind === 'sync' ? 'sync' : undefined);
}
