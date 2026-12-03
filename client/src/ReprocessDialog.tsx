import { useEffect, useRef, useState } from 'react';
import { errorMessage } from '../../shared/errors';
import { processingKinds, type ProcessingKind, type ReprocessProgress } from '../../shared/library';
import { ConfirmationOption } from './ConfirmationOption';
import { ClipReviewRow, ShotList, ShotName } from './ClipReviewRow';
import { ModalDialog } from './ModalDialog';
import { dangerButton, secondaryButton } from './buttonStyles';

export function ReprocessDialog({ ids, onClose }: { ids: string[]; onClose: () => void }) {
    const [review, setReview] = useState<Awaited<ReturnType<typeof window.desktop.reviewReprocess>>>();
    const [error, setError] = useState('');
    const [progress, setProgress] = useState<ReprocessProgress | null>(null);
    const busy = progress !== null;
    const submitting = useRef(false);
    const [excluded, setExcluded] = useState<string[]>([]);
    const [selected, setSelected] = useState<Record<ProcessingKind, boolean>>({ proxy: true, transcript: true });
    const kinds = processingKinds.filter(kind => selected[kind]);
    const included = review?.clips.filter(clip => !excluded.includes(clip.id)) ?? [];
    useEffect(() => {
        let active = true;
        window.desktop.reviewReprocess(ids).then(data => { if (active) setReview(data); })
            .catch(reason => { if (active) setError(errorMessage(reason, 'Could not review the selected Library shots.')); });
        return () => { active = false; };
    }, [ids]);
    useEffect(() => {
        if (!review) return;
        return window.desktop.onReprocessProgress(update => {
            if (update.token === review.token && submitting.current) setProgress(update);
        });
    }, [review]);
    async function submit() {
        if (!review || !included.length || !kinds.length || submitting.current) return;
        submitting.current = true;
        setProgress({ token: review.token, total: included.length, checked: 0, cleared: 0 });
        try { await window.desktop.startReprocess(review.token, included.map(clip => clip.id), kinds); onClose(); }
        catch (reason) { setReview(undefined); setError(errorMessage(reason, 'Could not clear processing results. Refresh the Library before trying again.')); }
        finally { submitting.current = false; setProgress(null); }
    }
    return <ModalDialog titleId="reprocess-title" title="Reprocess Shots?" busy={busy} onCancel={onClose}>
        {review && <p className="mt-3 text-sm text-zinc-400">{included.length} {included.length === 1 ? 'shot' : 'shots'}</p>}
        <p className="mt-2 text-sm text-zinc-500">An available Worker will rebuild the checked items from the Library originals. Export waits for both results.</p>
        {review && <div className="mt-4 space-y-3">
            <ConfirmationOption label="Proxies" detail="Clear and regenerate the Library proxies." action="Reprocess proxies"
                checked={selected.proxy} disabled={busy} onChange={proxy => setSelected(current => ({ ...current, proxy }))} />
            <ConfirmationOption label="Transcripts" detail="Clear and regenerate transcripts, including “no transcript” results." action="Reprocess transcripts"
                checked={selected.transcript} disabled={busy} onChange={transcript => setSelected(current => ({ ...current, transcript }))} />
        </div>}
        {review && <ShotList label="Shots to reprocess">
            {review.clips.map(clip => <ClipReviewRow key={clip.id} filename={clip.filename} included={!excluded.includes(clip.id)}
                busy={busy} onToggle={() => setExcluded(current => current.includes(clip.id)
                    ? current.filter(id => id !== clip.id) : [...current, clip.id])}>
                <ShotName name={clip.filename} />
            </ClipReviewRow>)}
        </ShotList>}
        {!review && !error && <p className="mt-3 text-sm">Checking selected shots…</p>}
        {error && <p role="alert" className="mt-3 text-sm text-red-300">{error}</p>}
        <div className="mt-5 flex items-center justify-end gap-3">
            {progress && <label className="mr-auto flex min-w-0 w-52 flex-col gap-1 text-xs tabular-nums text-zinc-300">
                <span>{progress.cleared} of {progress.total} {progress.total === 1 ? 'shot' : 'shots'} cleared</span>
                <progress aria-label="Shots cleared" max={progress.total} value={progress.cleared}
                    className="h-1.5 w-full overflow-hidden rounded-full accent-blue-400" />
                {progress.checked < progress.total && <span className="text-zinc-400">Checking shots ({progress.checked}/{progress.total})…</span>}
                {progress.cleared === progress.total && <span className="text-zinc-400">Refreshing Library…</span>}
            </label>}
            <button autoFocus disabled={busy} onClick={onClose} className={secondaryButton}>{error ? 'Close' : 'Cancel'}</button>
            {review && <button disabled={busy || !included.length || !kinds.length} onClick={() => void submit()} className={dangerButton}>
                {busy ? 'Clearing…' : 'Reprocess Shots'}</button>}
        </div>
    </ModalDialog>;
}
