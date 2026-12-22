import { SyncButton } from './SyncButton';
import { useClipView } from "./ClipViewContext";
import { primaryButton } from "./buttonStyles";
import { useState } from "react";
import { errorMessage } from "../../shared/errors";
import type { IngestReview, IngestStatus, WorkQueue } from "../../shared/ingestion";
import type { VideoShot } from "../../shared/shots";
import { ErrorDialog } from "./ErrorDialog";
import { CommitReviewDialog } from "./CommitReviewDialog";
import { PreparingBackdrop } from "./PreparingBackdrop";
import { hasPendingCommit } from "./clipState";
import { unreadableShot } from "../../shared/mediaWarnings";
import { WorkActivity } from "./WorkActivity";

export function CommitControls({
    shots,
    selectedShotIds,
    connected,
    status,
    receiveStatus,
    onRefresh,
    workControlTarget,
    catalogueRefreshing = false,
}: {
    shots: VideoShot[];
    selectedShotIds: string[];
    connected: boolean;
    status: IngestStatus;
    receiveStatus: (status: IngestStatus) => void;
    onRefresh: () => Promise<void>;
    workControlTarget: HTMLDivElement | null;
    catalogueRefreshing?: boolean;
}) {
    const { api, mode } = useClipView();
    const [review, setReview] = useState<IngestReview | null>(null);
    const [busyQueues, setBusyQueues] = useState<ReadonlySet<WorkQueue>>(new Set());
    const [refreshing, setRefreshing] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [errorTitle, setErrorTitle] = useState("Commit error");

    const selected = selectedShotIds.length > 0;
    const selectedIds = new Set(selectedShotIds);
    const scope = selected ? shots.filter(shot => selectedIds.has(shot.id)) : shots;
    const candidates = scope.filter(
        (shot) => mode === "library" ? shot.ingestState === "changes-pending" : shot.ingestState !== "synced" && !hasPendingCommit(shot),
    );
    const syncedCandidates = mode === 'import' ? scope.filter(shot => shot.ingestState === 'synced' && shot.editable) : [];
    // Unreadable shots are listed as skipped in the review. They only stop Commit when nothing else is left.
    const readable = mode === 'import' ? candidates.filter(shot => !unreadableShot(shot)) : candidates;
    const blocked = readable.filter(
        (shot) => !shot.editable || mode === "import" && (!shot.available || !shot.hasThumbnail || shot.thumbnailStatus !== "ready"),
    ).length;

    async function openReview() {
        if (busy) return;
        setBusy(true);
        setError(null);
        setErrorTitle("Commit error");
        try {
            setReview(await api.reviewIngest([...candidates, ...syncedCandidates].map((shot) => shot.id), mode === 'import'));
        } catch (reason) {
            setError(errorMessage(reason, "Could not prepare the commit."));
        } finally {
            setBusy(false);
        }
    }

    async function start(ids: string[]) {
        if (!review || busy) return;
        setBusy(true);
        setError(null);
        setErrorTitle("Commit error");
        try {
            receiveStatus(await api.startIngest(review.token, ids));
            setReview(null);
            await onRefresh();
        } catch (reason) {
            setError(errorMessage(reason, "Could not queue shots for committing."));
            // A lost mutation response must not make the UI assume nothing was queued.
            const next = await api.getIngestStatus().catch(() => null);
            if (next) {
                receiveStatus(next);
                if (next.acceptedReviews?.includes(review.token)) {
                    setReview(null); setError(null); await onRefresh(); return;
                }
                // Existing transfers do not establish whether this appended submission succeeded.
                const collection = await api.getShots().catch(() => null);
                if (collection && ids.every(id => collection.shots.some(shot => shot.id === id &&
                    (hasPendingCommit(shot) || shot.ingestState === "synced")))) setReview(null);
            }
        } finally {
            setBusy(false);
        }
    }

    async function controlQueue(queue: WorkQueue, pause: boolean) {
        setBusyQueues(current => new Set(current).add(queue));
        try {
            receiveStatus(await api.controlQueue(queue, pause));
            if (queue === 'proxy' && !pause) await api.retryProcessing();
        } catch (reason) {
            setErrorTitle(pause ? "Stop error" : "Resume error");
            setError(errorMessage(reason, pause ? "Could not pause the queue." : "Could not resume the queue."));
        } finally {
            setBusyQueues(current => new Set([...current].filter(item => item !== queue)));
        }
    }

    async function refreshLibrary() {
        setRefreshing(true);
        setError(null);
        setErrorTitle("Refresh error");
        try {
            const next = await api.refreshLibrary();
            receiveStatus(next);
            const catalogue = await api.retryProcessing();
            await onRefresh();
            if (next.libraryScan?.state === "unavailable" || catalogue.error) {
                setErrorTitle("Library unavailable");
                setError(
                    next.libraryScan?.error ?? catalogue.error ??
                        "Library folder unavailable. Check Configuration.",
                );
            }
        } catch (reason) {
            setError(errorMessage(reason, "Could not refresh assets."));
        } finally {
            setRefreshing(false);
        }
    }

    const checkingLibrary = status.libraryScan?.state === "checking" || catalogueRefreshing;
    return (
        <>
            <WorkActivity status={status} receiveStatus={receiveStatus} controlTarget={workControlTarget} disabled={!connected} checking={checkingLibrary || refreshing}
                onError={message => { setErrorTitle("Worker Mode"); setError(message); }} onRefresh={() => void refreshLibrary()} onQueueControl={(queue, pause) => void controlQueue(queue, pause)} busyQueues={busyQueues} />
            <div className="col-start-3 row-start-1 flex min-w-0 flex-wrap items-center justify-end gap-x-4 gap-y-2">
                <span role="status" aria-label="Shot selection summary">
                    {scope.length} {scope.length === 1 ? "shot" : "shots"} {selected ? "selected" : "total"}
                </span>
                <div className="flex shrink-0 items-center gap-3">
                    <SyncButton shots={mode === 'library' && selected && connected ? scope : []} />
                    <button
                        onClick={() => void openReview()}
                        disabled={
                            !connected ||
                            busy ||
                            refreshing ||
                            !status.libraryPath ||
                            checkingLibrary ||
                            (!readable.length && !syncedCandidates.length) ||
                            blocked > 0
                        }
                        title={
                            !status.libraryPath
                                ? "Set a Library location in Configuration"
                                : blocked
                                  ? "Each shot needs an available source and a ready thumbnail"
                                  : candidates.length && !readable.length && !syncedCandidates.length
                                    ? "These shots can't be read. Session diagnostics has the details"
                                  : selected && !candidates.length && !syncedCandidates.length
                                    ? "No selected shots need committing"
                                    : selected ? "Commit eligible selected shots" : "Commit eligible visible shots"
                        }
                        className={primaryButton}
                    >
                        Commit
                    </button>
                </div>
            </div>
            {busy && !review && <PreparingBackdrop label="Preparing Commit" />}
            {review && (
                <CommitReviewDialog
                    review={review}
                    busy={busy}
                    error={error}
                    onCancel={() => {
                        setReview(null);
                        setError(null);
                    }}
                    onStart={(ids) => void start(ids)}
                />
            )}
            {!review && error && (
                <ErrorDialog title={errorTitle} message={error} onDismiss={() => setError(null)} />
            )}
        </>
    );
}
