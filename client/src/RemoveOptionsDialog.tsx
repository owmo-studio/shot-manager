import { secondaryButton, dangerButton } from "./buttonStyles";
import { ModalDialog } from './ModalDialog';
import { ShotName } from './ClipReviewRow';
import type { OptionRemovalPlan } from '../../shared/organization';

export function RemoveOptionsDialog({ plan, busy, onCancel, onConfirm }: {
    plan: OptionRemovalPlan; busy: boolean; onCancel: () => void; onConfirm: () => void;
}) {
    return <ModalDialog role="alertdialog" titleId="remove-options-title" title="Remove Saved Values?" busy={busy} onCancel={onCancel}>
        <p className="mt-3 text-sm text-zinc-400">Remove these values from saved options and {plan.clips.length.toLocaleString()} shot {plan.clips.length === 1 ? 'draft' : 'drafts'}.</p>
        <div className="mt-4 max-h-[45vh] overflow-auto rounded-lg border border-white/10">
            <table aria-label="Shots affected by removal" className="w-full table-fixed text-left text-xs">
                <thead className="sticky top-0 bg-[#1b2029] text-zinc-400"><tr><th className="w-1/2 p-3 font-medium">Shot</th><th className="w-1/2 p-3 font-medium">Metadata to Remove</th></tr></thead>
                <tbody>{plan.clips.map(clip => <tr key={clip.key} className="border-t border-white/5 align-top">
                    <td title={clip.path} className="break-all p-3 text-zinc-300"><div className="flex min-w-0 items-start gap-2">
                        <span title={clip.status === 'active' ? 'Active: loaded in the workspace' : 'Saved: local record from a previous session'}
                            aria-label={clip.status === 'active' ? 'Active shot' : 'Saved shot'} className="mt-0.5 shrink-0 text-zinc-500">
                            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" className="size-3.5" aria-hidden="true">
                                {clip.status === 'active' ? <><rect x="2" y="3" width="16" height="11" rx="2" /><path d="M6 17h8M10 14v3" /></> : <><path d="M4 2h8l4 4v12H4zM12 2v5h4M7 11h6M7 14h6" /></>}
                            </svg>
                        </span><ShotName name={clip.name} title={clip.path} />
                    </div></td>
                    <td className="break-words p-3 text-zinc-400">
                        {clip.removals.brand.length > 0 && <div>Brand: {clip.removals.brand.join(', ')}</div>}
                        {clip.removals.series?.length > 0 && <div>Series: {clip.removals.series.join(', ')}</div>}
                        {clip.removals.production.length > 0 && <div>Production: {clip.removals.production.join(', ')}</div>}
                    </td>
                </tr>)}</tbody>
            </table>
        </div>
        <p className="mt-3 text-xs text-zinc-500">Library files are unchanged.</p>
        <div className="mt-6 flex justify-end gap-3">
            <button autoFocus type="button" disabled={busy} onClick={onCancel} className={secondaryButton}>Cancel</button>
            <button type="button" aria-label="Confirm remove saved values" disabled={busy} onClick={onConfirm}
                className={dangerButton}>{busy ? 'Removing…' : 'Remove'}</button>
        </div>
    </ModalDialog>;
}
