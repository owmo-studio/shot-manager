import { useState } from 'react';
import type { VideoShot } from '../../shared/shots';
import { matchShotList, parseShotList, shotListFilename } from '../../shared/shotList';
import { errorMessage } from '../../shared/errors';
import { ModalDialog } from './ModalDialog';
import { ErrorDialog } from './ErrorDialog';
import { primaryButton, secondaryButton } from './buttonStyles';

interface Outcome { name: string; selected: number; hidden: number; missing: string[]; ambiguous: string[] }
const short = (reference: string) => reference.length > 12 ? reference.slice(0, 12) + '…' : reference;

// Import Shot List selects the Library clips a script names, usually from a Context export's
// Context/shot-list.json, so an Export with media copies only those.
export function ShotListButton({ shots, visibleIds, disabled, onSelect }: {
    shots: VideoShot[]; visibleIds: string[]; disabled: boolean; onSelect: (ids: string[]) => void;
}) {
    const [busy, setBusy] = useState(false);
    const [outcome, setOutcome] = useState<Outcome | null>(null);
    const [error, setError] = useState<string | null>(null);
    async function importList() {
        setBusy(true);
        try {
            const file = await window.desktop.openShotList();
            if (!file) return;
            const references = parseShotList(file.text);
            if (!references.length) throw new Error('The file names no shots. A Shot List lists clip fingerprints, as in ' + shotListFilename + '.');
            const match = matchShotList(references, shots.map(shot => shot.id));
            const visible = new Set(visibleIds);
            const shown = match.ids.filter(id => visible.has(id));
            onSelect(shown);
            setOutcome({ name: file.name, selected: shown.length, hidden: match.ids.length - shown.length, missing: match.missing, ambiguous: match.ambiguous });
        } catch (reason) { setError(errorMessage(reason, 'Could not import the Shot List.')); }
        finally { setBusy(false); }
    }
    return <>
        <button aria-label="Import Shot List" title={`Select the shots named in a Shot List, such as ${shotListFilename} from a Context export`}
            className={secondaryButton} disabled={disabled || busy} onClick={() => void importList()}>
            Import Shot List
        </button>
        {outcome && <ModalDialog titleId="shot-list-title" title="Shot List imported" busy={false} width="w-[min(520px,90vw)]" onCancel={() => setOutcome(null)}>
            <p className="mt-4 text-sm text-zinc-300">
                Selected {outcome.selected} {outcome.selected === 1 ? 'shot' : 'shots'} from {outcome.name}.
                {outcome.selected > 0 && ' Export now copies media for just these shots.'}
            </p>
            {outcome.hidden > 0 && <p className="mt-3 text-sm text-amber-300">{outcome.hidden} {outcome.hidden === 1 ? 'shot is' : 'shots are'} hidden by the current filters and {outcome.hidden === 1 ? 'was' : 'were'} not selected. Clear the filters and import again to include {outcome.hidden === 1 ? 'it' : 'them'}.</p>}
            {outcome.missing.length > 0 && <p className="mt-3 text-sm text-amber-300">Not in the Library: {outcome.missing.map(short).join(', ')}</p>}
            {outcome.ambiguous.length > 0 && <p className="mt-3 text-sm text-amber-300">Matches more than one shot, so use a longer fingerprint: {outcome.ambiguous.join(', ')}</p>}
            <div className="mt-5 flex justify-end">
                <button autoFocus className={outcome.selected ? primaryButton : secondaryButton} onClick={() => setOutcome(null)}>OK</button>
            </div>
        </ModalDialog>}
        {error && <ErrorDialog title="Shot List" message={error} onDismiss={() => setError(null)} />}
    </>;
}
