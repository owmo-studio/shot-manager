import { useEffect, useRef, useState } from 'react';
import { errorMessage } from '../../shared/errors';
import { ClipReviewRow, ShotList, ShotName } from './ClipReviewRow';
import { ModalDialog } from './ModalDialog';
import { dangerButton, secondaryButton } from './buttonStyles';

export function ReprocessDialog({ ids, onClose }: { ids: string[]; onClose: () => void }) {
    const [review, setReview] = useState<Awaited<ReturnType<typeof window.desktop.reviewReprocess>>>();
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const submitting = useRef(false);
    const [excluded, setExcluded] = useState<string[]>([]);
    const included = review?.clips.filter(clip => !excluded.includes(clip.id)) ?? [];
    useEffect(() => {
        let active = true;
        window.desktop.reviewReprocess(ids).then(data => { if (active) setReview(data); })
            .catch(reason => { if (active) setError(errorMessage(reason, 'Could not review the selected Library shots.')); });
        return () => { active = false; };
    }, [ids]);
    async function submit() {
        if (!review || !included.length || submitting.current) return;
        submitting.current = true; setBusy(true);
        try { await window.desktop.startReprocess(review.token, included.map(clip => clip.id)); onClose(); }
        catch (reason) { setReview(undefined); setError(errorMessage(reason, 'Could not clear processing results. Refresh the Library before trying again.')); }
        finally { setBusy(false); }
    }
    return <ModalDialog titleId="reprocess-title" title="Reprocess Shots?" busy={busy} onCancel={onClose}>
        {review && <p className="mt-3 text-sm text-zinc-400">{included.length} {included.length === 1 ? 'shot' : 'shots'}</p>}
        <p className="mt-2 text-sm text-zinc-500">This removes the selected shots’ Library proxies and transcript records. An available Worker will regenerate both from the originals. Export waits until both results are ready.</p>
        {review && <ShotList label="Shots to reprocess">
            {review.clips.map(clip => <ClipReviewRow key={clip.id} filename={clip.filename} included={!excluded.includes(clip.id)}
                busy={busy} onToggle={() => setExcluded(current => current.includes(clip.id)
                    ? current.filter(id => id !== clip.id) : [...current, clip.id])}>
                <ShotName name={clip.filename} />
            </ClipReviewRow>)}
        </ShotList>}
        {!review && !error && <p className="mt-3 text-sm">Checking selected shots…</p>}
        {error && <p role="alert" className="mt-3 text-sm text-red-300">{error}</p>}
        <div className="mt-5 flex justify-end gap-3">
            <button autoFocus disabled={busy} onClick={onClose} className={secondaryButton}>{error ? 'Close' : 'Cancel'}</button>
            {review && <button disabled={busy || !included.length} onClick={() => void submit()} className={dangerButton}>
                {busy ? 'Clearing…' : 'Reprocess Shots'}</button>}
        </div>
    </ModalDialog>;
}
