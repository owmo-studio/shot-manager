import { useEffect, useRef, useState } from 'react';
import { errorMessage } from '../../shared/errors';
import { processingKinds, type ProcessingKind } from '../../shared/library';
import { ClipReviewRow, ShotList, ShotName } from './ClipReviewRow';
import { ModalDialog } from './ModalDialog';
import { dangerButton, secondaryButton } from './buttonStyles';

export function ReprocessDialog({ ids, onClose }: { ids: string[]; onClose: () => void }) {
    const [review, setReview] = useState<Awaited<ReturnType<typeof window.desktop.reviewReprocess>>>();
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const submitting = useRef(false);
    const [excluded, setExcluded] = useState<string[]>([]);
    const [kinds, setKinds] = useState<ProcessingKind[]>([...processingKinds]);
    const included = review?.clips.filter(clip => !excluded.includes(clip.id)) ?? [];
    useEffect(() => {
        let active = true;
        window.desktop.reviewReprocess(ids).then(data => { if (active) setReview(data); })
            .catch(reason => { if (active) setError(errorMessage(reason, 'Could not review the selected Library shots.')); });
        return () => { active = false; };
    }, [ids]);
    async function submit() {
        if (!review || !included.length || !kinds.length || submitting.current) return;
        submitting.current = true;
        setBusy(true);
        // The shots lock and the rebuild continues in the background. Diagnostics reports its progress.
        try { await window.desktop.startReprocess(review.token, included.map(clip => clip.id), kinds); onClose(); }
        catch (reason) { setReview(undefined); setError(errorMessage(reason, 'Could not start Rebuild Shot Outputs. Nothing was changed.')); }
        finally { submitting.current = false; setBusy(false); }
    }
    return <ModalDialog titleId="reprocess-title" title="Rebuild Shot Outputs" busy={busy} onCancel={onClose}>
        {review && <p className="mt-3 text-sm text-zinc-400">{included.length} {included.length === 1 ? 'shot' : 'shots'}</p>}
        <p className="mt-2 text-sm text-zinc-500">Checked outputs will be rebuilt for each included shot. Existing tags are kept.</p>
        {review && <fieldset disabled={busy} className="my-3 flex gap-5 text-sm">
            <legend className="sr-only">Outputs to rebuild</legend>
            {processingKinds.map(kind => <label key={kind} className="flex items-center gap-2">
                <input type="checkbox" checked={kinds.includes(kind)} onChange={event => {
                    const checked = event.currentTarget.checked;
                    setKinds(current => checked ? [...current, kind] : current.filter(item => item !== kind));
                }} />
                {kind === 'proxy' ? 'Proxy' : 'Analysis'}
            </label>)}
        </fieldset>}
        {review && <ShotList label="Shots to rebuild">
            {review.clips.map(clip => <ClipReviewRow key={clip.id} filename={clip.filename} included={!excluded.includes(clip.id)}
                busy={busy} onToggle={() => setExcluded(current => current.includes(clip.id)
                    ? current.filter(id => id !== clip.id) : [...current, clip.id])}>
                <ShotName name={clip.filename} />
            </ClipReviewRow>)}
        </ShotList>}
        {!!review?.skipped?.length && <p className="mt-2 text-xs text-amber-300" title={review.skipped.map(item => `${item.filename}: ${item.reason}`).join('\n')}>
            {review.skipped.length} selected {review.skipped.length === 1 ? 'shot is' : 'shots are'} left out: {review.skipped[0].reason}{review.skipped.length > 1 ? ' Hover for details.' : ''}</p>}
        {!review && !error && <p className="mt-3 text-sm">Checking selected shots…</p>}
        {error && <p role="alert" className="mt-3 text-sm text-red-300">{error}</p>}
        <div className="mt-5 flex items-center justify-end gap-3">
            <button autoFocus disabled={busy} onClick={onClose} className={secondaryButton}>{error ? 'Close' : 'Cancel'}</button>
            {review && <button disabled={busy || !included.length || !kinds.length} onClick={() => void submit()} className={dangerButton}>
                {busy ? 'Starting…' : 'Rebuild Shot Outputs'}</button>}
        </div>
    </ModalDialog>;
}
