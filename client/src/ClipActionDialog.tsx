import { ClipReviewRow, ShotList, ShotName } from './ClipReviewRow';
import { secondaryButton, dangerButton } from "./buttonStyles";
import type { VideoShot } from "../../shared/shots";
import type { StopScope } from "../../shared/ingestion";
import { ModalDialog } from './ModalDialog';

export function ClipActionDialog({ shots, action, busy, error, onCancel, onConfirm }: {
    shots: VideoShot[]; action: "eject" | StopScope; busy: boolean; error: string | null; onCancel: () => void; onConfirm: () => void;
}) {
    const ejecting = action === "eject";
    const verb = ejecting ? "eject" : "stop";
    const work = action === 'sync' ? 'Export' : action === 'library' && shots.some(shot => shot.workKind === 'sync') ? 'Commits and Exports' : 'Commit';
    const selection = shots.length === 1 ? "this shot" : "these shots";
    return <ModalDialog titleId={`${verb}-title`} busy={busy} onCancel={onCancel} width="w-[min(440px,90vw)]"
        title={ejecting ? `Eject ${shots.length === 1 ? "shot" : `${shots.length} shots`}?` : `Stop ${work}?`}>
        <p className="mt-3 text-sm text-zinc-400">{ejecting ? `Remove ${selection} from the workspace.` : `Stop queued or active work on ${selection}.`}</p>
        <ShotList label="Affected shots">{shots.map(shot => <ClipReviewRow key={shot.id} filename={shot.filename}><ShotName name={shot.filename} /></ClipReviewRow>)}</ShotList>
        <p className="mt-2 text-xs text-zinc-500">{ejecting ? "Files and cached data are kept." : action !== 'commit' ? "Shots stay in the Library." : "Shots stay in the workspace."}</p>
        {error && <p role="alert" className="mt-3 text-xs text-red-300">{error}</p>}
        <div className="mt-5 flex justify-end gap-3">
            <button autoFocus disabled={busy} onClick={onCancel} className={secondaryButton}>Cancel</button>
            <button aria-label={`Confirm ${verb} shots`} disabled={busy} onClick={onConfirm} className={dangerButton}>
                {ejecting ? (busy ? "Ejecting…" : "Eject") : (busy ? "Stopping…" : "Stop")}
            </button>
        </div>
    </ModalDialog>;
}
