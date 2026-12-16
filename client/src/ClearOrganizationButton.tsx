import { useClipView } from "./ClipViewContext";
import { secondaryButton, dangerButton, smallDangerButton } from "./buttonStyles";
import { errorMessage } from '../../shared/errors';
import { useEffect, useRef, useState } from 'react';
import type { ShotCollection, VideoShot } from '../../shared/shots';

export function ClearOrganizationButton({ shots, onUpdated }: { shots: VideoShot[]; onUpdated: (collection: ShotCollection) => void }) {
    const { api } = useClipView();
    const [targets, setTargets] = useState<VideoShot[] | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const dialog = useRef<HTMLDialogElement>(null);
    const hasAttributes = shots.some(({ organization }) => organization && (
        organization.identity || organization.series || organization.project || organization.scene || organization.sequence || organization.shot || organization.take || organization.camera || organization.rank || organization.role || organization.primaryAudio || organization.notes || organization.tags.length
    ));
    const disabled = !hasAttributes || shots.some(shot => !shot.editable || !shot.fingerprint || !shot.organization);
    useEffect(() => {
        if (!targets) return;
        const element = dialog.current;
        element?.showModal();
        return () => element?.close();
    }, [targets]);

    async function clear() {
        if (!targets || busy || disabled) return;
        setBusy(true); setError(null);
        try {
            const ids = targets.map(shot => shot.id);
            const result = await api.updateOrganization(ids, { field: 'all', operation: 'clear', value: '' });
            onUpdated(result.collection);
            window.dispatchEvent(new CustomEvent('organization-cleared', { detail: ids }));
            setTargets(null);
        } catch (error) { setError(errorMessage(error, 'Could not clear attributes.')); }
        finally { setBusy(false); }
    }

    return <>
        <button type="button" aria-label="Clear selected shot information" title="Clear all assigned attributes"
            disabled={disabled || busy} onClick={() => { setError(null); setTargets([...shots]); }}
            className={smallDangerButton}>Clear</button>
        {targets && <dialog ref={dialog} role="alertdialog" aria-labelledby="clear-organization-title" aria-describedby="clear-organization-description"
            onCancel={event => { event.preventDefault(); if (!busy) setTargets(null); }}
            className="m-auto w-full max-w-md rounded-2xl border border-white/10 bg-[#1b2029] p-6 text-zinc-200 shadow-2xl backdrop:bg-black/60">
            <h2 id="clear-organization-title" className="text-lg font-medium">Clear Attributes?</h2>
            <p id="clear-organization-description" className="mt-3 text-sm leading-6 text-zinc-400">
                Clear all assigned attributes for {targets.length} selected {targets.length === 1 ? 'shot' : 'shots'}.
            </p>
            {error && <p role="alert" className="mt-3 text-xs text-red-300">{error}</p>}
            <div className="mt-6 flex justify-end gap-3">
                <button autoFocus type="button" disabled={busy} onClick={() => setTargets(null)} className={secondaryButton}>Cancel</button>
                <button type="button" aria-label="Confirm clear shot information" disabled={busy || disabled} onClick={() => void clear()}
                    className={dangerButton}>{busy ? 'Clearing…' : 'Clear'}</button>
            </div>
        </dialog>}
    </>;
}
