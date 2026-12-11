import { ClipReviewRow, ShotList, ShotName } from './ClipReviewRow';
import { useEffect, useRef, useState } from 'react';
import { errorMessage } from '../../shared/errors';
import type { OrphanDataReview } from '../../shared/library';
import { dangerButton, inspectorButton, secondaryButton } from './buttonStyles';
import { ModalDialog } from './ModalDialog';

export function OrphanCleanupDialog({ onClose }: { onClose: () => void }) {
    const request = useRef<Promise<OrphanDataReview> | undefined>(undefined);
    const deleting = useRef(false);
    const [review, setReview] = useState<OrphanDataReview | null>(null);
    const [excluded, setExcluded] = useState(new Set<number>());
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const files = review?.files.filter(file => !excluded.has(file.id)) ?? [];

    useEffect(() => {
        let cancelled = false;
        request.current ??= window.desktop.reviewOrphanedData();
        void request.current.then(value => {
            if (!cancelled) setReview(value);
        }).catch(reason => {
            if (!cancelled) setError(errorMessage(reason, 'Could not scan the Library for orphaned files.'));
        });
        return () => { cancelled = true; };
    }, []);

    async function confirm() {
        if (!review || !files.length || deleting.current || error) return;
        deleting.current = true;
        setBusy(true);
        // The files are checked and deleted in the background. Diagnostics reports the outcome.
        try {
            await window.desktop.deleteOrphanedData(review.token, files.map(file => file.id));
            onClose();
        } catch (reason) {
            setError(errorMessage(reason, 'Could not start orphan cleanup. Nothing was deleted.'));
        } finally {
            deleting.current = false;
            setBusy(false);
        }
    }

    return <ModalDialog titleId="orphan-cleanup-title" title="Clean Orphaned Data" busy={busy} onCancel={onClose}>
        {!review && !error && <p role="status" className="mt-3 text-sm text-zinc-400">Scanning the Library…</p>}
        {review && !error && <>
            <p className="mt-3 text-sm text-zinc-400">
                {files.length ? `Permanently delete ${files.length} orphaned ${files.length === 1 ? 'file' : 'files'} from the Library?`
                    : review.files.length ? 'All files were excluded.' : 'No orphaned files available for cleanup.'}
            </p>
            {files.length > 0 && <ShotList label="Orphaned files">
                {files.map(file => <ClipReviewRow key={file.id} filename={file.filename}>
                    <div className="min-w-0 flex-1"><ShotName name={file.filename} /></div>
                    <button type="button" className={inspectorButton} disabled={busy}
                        aria-label={`Keep ${file.filename}`} title="Keep file"
                        onClick={() => setExcluded(current => new Set(current).add(file.id))}>×</button>
                </ClipReviewRow>)}
            </ShotList>}
        </>}
        {error && <p role="alert" className="mt-3 text-sm text-red-300">{error}</p>}
        <div className="mt-5 flex justify-end gap-3">
            <button autoFocus type="button" disabled={busy} onClick={onClose} className={secondaryButton}>{error ? 'Close' : 'Cancel'}</button>
            {!error && <button type="button" disabled={busy || !files.length} onClick={() => void confirm()} className={dangerButton}>
                {busy ? 'Starting…' : 'Confirm'}
            </button>}
        </div>
    </ModalDialog>;
}
