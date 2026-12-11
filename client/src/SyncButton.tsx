import { ClipReviewRow, ShotList, ShotName } from './ClipReviewRow';
import { useState } from 'react';
import type { VideoShot } from '../../shared/shots';
import type { ExportContents, SyncReview } from '../../shared/sync';
import { errorMessage } from '../../shared/errors';
import { ModalDialog } from './ModalDialog';
import { PreparingBackdrop } from './PreparingBackdrop';
import { primaryButton, secondaryButton } from './buttonStyles';

const sizeLabel = (bytes: number) => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.ceil(bytes / 1000)} KB`;
export function SyncButton({ shots }: { shots: VideoShot[] }) {
    const [selection, setSelection] = useState<VideoShot[] | null>(null);
    const [review, setReview] = useState<SyncReview | null>(null);
    const [excluded, setExcluded] = useState<string[]>([]);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    // Export Context writes the digest, transcripts and frames without copying media, for drafting a script first.
    const [contents, setContents] = useState<ExportContents>('full');
    const [destinationToken, setDestinationToken] = useState<string | null>(null);
    const context = contents === 'context';
    const included = review?.clips.filter(c => !excluded.includes(c.id)) ?? [];
    const blocked = included.some(c => c.issue);
    async function prepare(clips: VideoShot[], token: string, kind: ExportContents) {
        setReview(null);
        const prepared = await window.desktop.reviewLibrarySync(clips.map(s => s.id), token, kind);
        setSelection(clips);
        setReview(prepared);
        setExcluded([]);
    }
    async function choose(clips: VideoShot[], kind = contents) {
        setBusy(true); setError(null);
        try {
            const destination = await window.desktop.chooseSyncDestination();
            if (!destination) return;
            setDestinationToken(destination.token);
            await prepare(clips, destination.token, kind);
        } catch (reason) { setSelection(clips); setError(errorMessage(reason, 'Could not prepare Export.')); }
        finally { setBusy(false); }
    }
    // Switching contents reviews the same destination again, since each kind checks the folder differently.
    async function switchContents(kind: ExportContents) {
        setContents(kind);
        if (!selection || !destinationToken) return;
        setBusy(true); setError(null);
        try { await prepare(selection, destinationToken, kind); }
        catch (reason) { setError(errorMessage(reason, 'Could not prepare Export.')); }
        finally { setBusy(false); }
    }
    async function start() {
        if (!review || blocked || !included.length) return;
        setBusy(true); setError(null);
        try {
            try { await window.desktop.startLibrarySync(review.token, included.map(c => c.id)); }
            catch (reason) {
                const status = await window.desktop.getIngestStatus();
                if (!status.acceptedReviews?.includes(review.token)) throw reason;
            }
            setSelection(null);
        } catch (reason) { setError(errorMessage(reason, 'Could not queue Export.')); }
        finally { setBusy(false); }
    }
    const display = review?.clips ?? selection?.map(s => ({ id: s.id, filename: s.filename, issue: undefined, waiting: false, bytes: 0, mode: 'new' as const })) ?? [];
    return <>
        <button aria-label="Export" title="Export" className={secondaryButton} disabled={!shots.length || busy || !!selection} onClick={() => { setReview(null); setExcluded([]); setContents('full'); setDestinationToken(null); void choose([...shots], 'full'); }}>
            Export
        </button>
        {busy && !selection && <PreparingBackdrop label="Preparing Export" />}
        {selection && <ModalDialog titleId="sync-title" title={context ? 'Ready to Export Context?' : 'Ready to Export?'} busy={busy} onCancel={() => setSelection(null)}>
            <div className="mt-4 flex items-center gap-3">
                <button disabled={busy} onClick={() => void choose(selection)} className={`${secondaryButton} shrink-0`}>{review ? 'Change Destination' : 'Choose Destination'}</button>
                {review && <p className="min-w-0 flex-1 break-all text-sm text-zinc-500">{review.destinationPath}</p>}
            </div>
            <details className="mt-4 text-sm text-zinc-400" open={context || undefined}>
                <summary className="cursor-default select-none text-xs text-zinc-500">Advanced</summary>
                <label className="mt-2 flex items-start gap-2">
                    <input type="checkbox" className="mt-0.5" checked={context} disabled={busy} onChange={event => void switchContents(event.target.checked ? 'context' : 'full')} />
                    <span>
                        <span className="text-zinc-200">Export Context only</span>
                        <span className="block text-xs text-zinc-500">Writes the digest, transcripts and frames for drafting a script, without copying source or proxy media. Use its own folder. Import Shot List later selects the shots the script uses for an Export with media.</span>
                    </span>
                </label>
            </details>
            {review && <p className="mt-6 text-xs text-zinc-400">{included.length} {included.length === 1 ? 'shot' : 'shots'} · {context ? 'Context only' : sizeLabel(included.reduce((sum, c) => sum + c.bytes, 0))}</p>}
            <ShotList label="Export shots">
                {display.map(clip => <ClipReviewRow key={clip.id} filename={clip.filename} context="Export" included={!excluded.includes(clip.id)}
                    busy={busy} warning={clip.waiting} onToggle={() => setExcluded(current => current.includes(clip.id)
                        ? current.filter(id => id !== clip.id) : [...current, clip.id])}>
                    <div className="min-w-0 flex-1">
                        <div className="flex min-h-7 items-center gap-3">
                            <span className={`min-w-16 shrink-0 rounded px-2 py-0.5 text-center text-xs ${review ? 'bg-blue-400/10 text-blue-300' : 'bg-white/5 text-zinc-500'}`}>
                                {review ? clip.mode === 'replace' ? 'Update' : 'New' : 'Pending'}
                            </span>
                            <span role="img" aria-label={clip.waiting ? 'Waiting for media' : review && !clip.issue ? 'Media ready' : 'Readiness unavailable'}
                                title={clip.waiting ? 'Waiting for media' : review && !clip.issue ? 'Media ready' : 'Readiness unavailable'}
                                className={`size-3 shrink-0 rounded-full ${clip.waiting ? 'border border-yellow-400' : review && !clip.issue ? 'bg-blue-500' : 'border border-zinc-500'}`} />
                            <ShotName name={clip.filename} title={'outputFilename' in clip && clip.outputFilename && clip.outputFilename !== clip.filename
                                ? `${clip.filename}\nExport as ${clip.outputFilename}` : clip.filename} />
                        </div>
                        {clip.issue && <p className="mt-1 text-xs text-amber-300">{clip.issue}</p>}
                    </div>
                </ClipReviewRow>)}
            </ShotList>
            {included.some(c => c.mode === 'replace') && <p className="mt-3 text-xs text-zinc-500">{context ? 'Existing context files marked Update will be replaced.' : 'Existing files marked Update will be replaced.'}</p>}
            {blocked && <p className="mt-3 text-xs text-zinc-400">Exclude shots that need attention, or cancel to resolve them.</p>}
            {error && <p role="alert" className="mt-3 text-sm text-red-300">{error}</p>}
            <div className="mt-5 flex justify-end gap-3">
                <button autoFocus className={secondaryButton} disabled={busy} onClick={() => setSelection(null)}>Cancel</button>
                <button className={primaryButton} disabled={busy || !review || !included.length || blocked} onClick={() => void start()}>{busy ? 'Preparing…' : context ? 'Export Context' : 'Export'}</button>
            </div>
        </ModalDialog>}
    </>;
}
