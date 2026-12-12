import type { IngestStatus } from '../../shared/ingestion';
import type { VideoShot } from '../../shared/shots';
import { analysisReadiness } from '../../shared/analysis';
import { blockingMediaWarning } from '../../shared/mediaWarnings';
import { hasPendingCommit } from './clipState';

// One card shows exactly one status. The first match wins.
export type CardStatus = 'failed' | 'working' | 'queued' | 'pending' | 'synced' | 'idle';
export const cardStatusOrder: CardStatus[] = ['failed', 'working', 'queued', 'pending', 'synced', 'idle'];
export const cardStatusLabels: Record<CardStatus, string> = {
    failed: 'Failed', working: 'Working', queued: 'Queued', pending: 'Changes pending', synced: 'Synced', idle: 'Idle',
};

export type TaskState = 'ready' | 'processing' | 'waiting' | 'failed';
export type FailureKind = 'source' | 'library' | 'media' | 'proxy' | 'analysis' | 'rebuild' | 'commit' | 'export';
export interface CardFailure {
    kind: FailureKind;
    label: string;
    message: string;
    // Processing failures can be retried from the card. Commit and Export go through their review dialogs.
    retry?: 'processing';
    // Commit and Export failures can be dismissed from the queue.
    eventId?: string;
}
export type ProgressKind = 'proxy' | 'analysis' | 'export' | 'commit';
export interface CardProgress { kind: ProgressKind; percent?: number; remote?: boolean }
export type TransferFailure = IngestStatus['errors'][number];

export interface CardPresentation {
    status: CardStatus;
    failures: CardFailure[];
    pulse: boolean;
    locked: boolean;
    // The thumbnail is dimmed while it is not ready, whatever the status.
    dimmed: boolean;
    // Library only: the proxy and insights task icons.
    tasks?: { proxy: TaskState; insights: TaskState };
    progress?: CardProgress;
    // Failures that have no task icon of their own get a ! beside the icons.
    flagged: CardFailure[];
}

const failureLabels: Record<FailureKind, string> = {
    source: 'Source file missing', library: 'Library error', media: "File can't be read", proxy: 'Proxy failed',
    analysis: 'Analysis failed', rebuild: 'Needs Rebuild Shot Outputs', commit: 'Commit failed', export: 'Export failed',
};

function failure(kind: FailureKind, message: string, extra: Partial<CardFailure> = {}): CardFailure {
    return { kind, label: failureLabels[kind], message, ...extra };
}

export function cardFailures(shot: VideoShot, mode: 'import' | 'library', transfer?: TransferFailure): CardFailure[] {
    const failures: CardFailure[] = [];
    const readiness = shot.mediaReadiness;
    const libraryProblem = mode === 'library' && readiness?.state === 'unavailable' && !readiness.retryTask && readiness.reason !== 'job';
    // When the Library itself cannot be read, its sources are unavailable too. Report the cause once.
    if (!shot.available && !libraryProblem) failures.push(failure('source', 'The source file is not available.'));
    if (mode === 'library' && readiness?.state === 'unavailable') {
        const detail = readiness.detail ?? '';
        if (readiness.retryTask) failures.push(failure(readiness.retryTask, detail, { retry: 'processing' }));
        else if (readiness.reason === 'job') failures.push(failure('rebuild', detail));
        else failures.push(failure('library', detail));
    }
    const media = blockingMediaWarning(shot.warnings);
    if (media) failures.push(failure('media', media));
    // A queued or running retry supersedes an earlier transfer failure. The Library shows proxy failures through readiness.
    if (transfer && !hasPendingCommit(shot) && (transfer.kind !== 'proxy' || mode === 'import'))
        failures.push(failure(transfer.kind === 'sync' ? 'export' : transfer.kind === 'proxy' ? 'proxy' : 'commit', transfer.message, { eventId: transfer.eventId }));
    return failures;
}

export function cardPresentation(shot: VideoShot, mode: 'import' | 'library', transfer?: TransferFailure): CardPresentation {
    const library = mode === 'library';
    const failures = cardFailures(shot, mode, transfer);
    const readiness = shot.mediaReadiness ?? { state: 'none' as const };
    const proxyEncoding = shot.proxyState === 'encoding';
    const analysisRunning = library && shot.analysisTasks?.shot === 'processing';
    const transferring = shot.ingestState === 'processing' && shot.workKind !== 'metadata';
    const working = shot.ingestState === 'processing' || proxyEncoding || analysisRunning;
    const locked = !shot.editable;
    const status: CardStatus = failures.length ? 'failed'
        : working ? 'working'
        : shot.ingestState === 'queued' || locked ? 'queued'
        : shot.ingestState === 'changes-pending' ? 'pending'
        : shot.ingestState === 'synced' ? 'synced'
        : 'idle';
    const progress: CardProgress | undefined = proxyEncoding ? { kind: 'proxy', percent: shot.proxyPercent, remote: shot.remoteProxy }
        : analysisRunning ? { kind: 'analysis', percent: shot.analysisPercent, remote: shot.remoteAnalysis }
        : transferring ? { kind: shot.workKind === 'sync' ? 'export' : 'commit', percent: shot.transferPercent ?? 0 }
        : undefined;
    let tasks: CardPresentation['tasks'];
    if (library) {
        const proxyReady = shot.libraryProxyReady ?? (shot.proxyState === 'ready' && shot.proxyLocation === 'library');
        const analysis = analysisReadiness(shot.analysisTasks ?? { shot: 'pending' });
        tasks = {
            proxy: readiness.retryTask === 'proxy' ? 'failed' : proxyEncoding ? 'processing' : proxyReady ? 'ready' : 'waiting',
            insights: readiness.retryTask === 'analysis' || analysis === 'error' ? 'failed'
                : analysis === 'processing' ? 'processing' : analysis === 'complete' ? 'ready' : 'waiting',
        };
    }
    const withIcon = new Set<FailureKind>(library ? ['proxy', 'analysis'] : []);
    return {
        status, failures,
        pulse: status === 'working',
        locked,
        dimmed: locked || proxyEncoding || analysisRunning || (library && readiness.state !== 'filled'),
        tasks, progress,
        flagged: failures.filter(item => !withIcon.has(item.kind)),
    };
}

export function cardStatus(shot: VideoShot, mode: 'import' | 'library', transfer?: TransferFailure): CardStatus {
    return cardPresentation(shot, mode, transfer).status;
}
