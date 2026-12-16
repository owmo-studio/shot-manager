import { ClipReviewRow, ShotList, ShotName } from './ClipReviewRow';
import { useEffect, useRef, useState } from 'react';
import type { VideoShot } from '../../shared/shots';
import type { ExportContents, SyncReview } from '../../shared/sync';
import { errorMessage } from '../../shared/errors';
import { ModalDialog } from './ModalDialog';
import { PreparingBackdrop } from './PreparingBackdrop';
import { primaryButton, secondaryButton } from './buttonStyles';
import { suggestPrimary, withOptionDefaults, type ExportPrimary, type TagVocabulary } from '../../shared/organization';

const sizeLabel = (bytes: number) => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.ceil(bytes / 1000)} KB`;

// The Export button always exports media and context together.
export function SyncButton({ shots }: { shots: VideoShot[] }) {
    const [requested, setRequested] = useState<VideoShot[] | null>(null);
    return <>
        <button aria-label="Export" title="Export" className={secondaryButton} disabled={!shots.length || !!requested} onClick={() => setRequested([...shots])}>
            Export
        </button>
        {requested && <ExportDialog shots={requested} contents="full" onClose={() => setRequested(null)} />}
    </>;
}

// Opens the destination picker as soon as it mounts, then reviews and queues the Export. Advanced → Export Agent Context
// opens it with contents 'context', which writes only the digest, transcripts and frames for an agent, without media.
export function ExportDialog({ shots, contents, onClose }: { shots: VideoShot[]; contents: ExportContents; onClose: () => void }) {
    const [selection, setSelection] = useState<VideoShot[] | null>(null);
    const [review, setReview] = useState<SyncReview | null>(null);
    // The folder last chosen, shown even when its review is refused, so the message names a visible folder.
    const [chosenPath, setChosenPath] = useState<string | null>(null);
    const [excluded, setExcluded] = useState<string[]>([]);
    const [busy, setBusy] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [vocabulary, setVocabulary] = useState<TagVocabulary | null>(null);
    const [primary, setPrimary] = useState<ExportPrimary>({ identity: null, series: null, project: null });
    const context = contents === 'context';
    const noun = context ? 'Agent Context export' : 'Export';
    // Pick the destination once per dialog, including under StrictMode's repeated effects.
    const started = useRef(false);
    useEffect(() => {
        if (started.current) return;
        started.current = true;
        void choose(shots, true);
        void window.desktop.getLibraryVocabulary().then(withOptionDefaults).then(value => {
            setVocabulary(value);
            setPrimary(suggestPrimary(shots.map(shot => ({ attributes: shot.organization, seconds: shot.durationSeconds })), value.links));
        }).catch(() => setError('Could not load Identities. Close and try again.'));
    }, []);
    const included = review?.clips.filter(c => !excluded.includes(c.id)) ?? [];
    // An Identity is required once any exists; with none, the digest notes that it has none.
    const blocked = included.some(c => c.issue) || !vocabulary || (!primary.identity && vocabulary.identity.length > 0);
    async function prepare(clips: VideoShot[], token: string) {
        setReview(null);
        const prepared = await window.desktop.reviewLibrarySync(clips.map(s => s.id), token, contents);
        setSelection(clips);
        setReview(prepared);
        setExcluded([]);
    }
    // Cancelling the first destination picker closes without showing the dialog.
    async function choose(clips: VideoShot[], initial = false) {
        setBusy(true); setError(null);
        try {
            const destination = await window.desktop.chooseSyncDestination();
            if (!destination) { if (initial) onClose(); return; }
            setChosenPath(destination.path);
            await prepare(clips, destination.token);
        } catch (reason) { setSelection(clips); setError(errorMessage(reason, `Could not prepare ${noun}.`)); }
        finally { setBusy(false); }
    }
    async function start() {
        if (!review || blocked || !included.length) return;
        setBusy(true); setError(null);
        try {
            try { await window.desktop.startLibrarySync(review.token, included.map(c => c.id), primary); }
            catch (reason) {
                const status = await window.desktop.getIngestStatus();
                if (!status.acceptedReviews?.includes(review.token)) throw reason;
            }
            onClose();
        } catch (reason) { setError(errorMessage(reason, `Could not queue ${noun}.`)); }
        finally { setBusy(false); }
    }
    const display = review?.clips ?? selection?.map(s => ({ id: s.id, filename: s.filename, issue: undefined, waiting: false, bytes: 0, mode: 'new' as const })) ?? [];
    return <>
        {busy && !selection && <PreparingBackdrop label={context ? 'Preparing Agent Context Export' : 'Preparing Export'} />}
        {selection && <ModalDialog titleId="sync-title" title={context ? 'Ready to Export Agent Context?' : 'Ready to Export?'} busy={busy} onCancel={onClose}>
            {context && <p className="mt-4 text-sm text-zinc-400">No media. Choose an empty folder or an earlier Agent Context folder to update.</p>}
            <div className="mt-4 flex items-center gap-3">
                <button disabled={busy} onClick={() => void choose(selection)} className={`${secondaryButton} shrink-0`}>{review || chosenPath ? 'Change Destination' : 'Choose Destination'}</button>
                {(review?.destinationPath ?? chosenPath) && <p className="min-w-0 flex-1 break-all text-sm text-zinc-500">{review?.destinationPath ?? chosenPath}</p>}
            </div>
            {vocabulary && <PrimaryFields vocabulary={vocabulary} value={primary} disabled={busy} onChange={setPrimary} />}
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
            {included.some(c => c.issue) && <p className="mt-3 text-xs text-zinc-400">Exclude shots that need attention, or cancel to resolve them.</p>}
            {error && <p role="alert" className="mt-3 text-sm text-red-300">{error}</p>}
            <div className="mt-5 flex justify-end gap-3">
                <button autoFocus className={secondaryButton} disabled={busy} onClick={onClose}>Cancel</button>
                <button className={primaryButton} disabled={busy || !review || !included.length || blocked} onClick={() => void start()}>{busy ? 'Preparing…' : context ? 'Export Agent Context' : 'Export'}</button>
            </div>
        </ModalDialog>}
    </>;
}

// The Identity, Series and Project this export is for. Pre-filled from the footage; a Project brings its
// Identity and Series, and an Identity or Series leaves out the options that belong elsewhere.
function PrimaryFields({ vocabulary, value, disabled, onChange }: { vocabulary: TagVocabulary; value: ExportPrimary; disabled: boolean; onChange: (value: ExportPrimary) => void }) {
    const links = vocabulary.links;
    const code = (name: string) => links?.identities[name]?.code;
    const seriesOf = (name: string | null) => name ? links?.series[name]?.identity ?? null : null;
    const series = vocabulary.series.filter(name => !value.identity || !seriesOf(name) || seriesOf(name) === value.identity);
    const projects = vocabulary.project.filter(name => {
        const link = links?.projects[name];
        if (!link) return true;
        if (value.series) return link.series === value.series || (!link.series && (!link.identity || link.identity === value.identity));
        return !value.identity || !link.identity || link.identity === value.identity;
    });
    const field = 'mt-1 block h-8 w-full min-w-0 rounded-lg border border-white/10 bg-black/10 px-2 text-xs text-zinc-200 outline-none focus:border-blue-400/50';
    const fits = (project: string | null, next: ExportPrimary) => {
        const link = project ? links?.projects[project] : undefined;
        return !link || ((!link.identity || link.identity === next.identity) && (!link.series || link.series === next.series));
    };
    return <fieldset className="mt-5 grid grid-cols-3 gap-2" aria-label="Export for">
        <label className="text-xs text-zinc-400">Identity
            <select aria-label="Primary Identity" className={field} disabled={disabled} value={value.identity ?? ''} onChange={event => {
                const identity = event.target.value || null;
                const next = { ...value, identity, series: value.series && seriesOf(value.series) && seriesOf(value.series) !== identity ? null : value.series };
                onChange({ ...next, project: fits(next.project, next) ? next.project : null });
            }}>
                <option value="" disabled>Choose…</option>
                {vocabulary.identity.map(name => <option key={name} value={name}>{code(name) ? `${name} (${code(name)})` : name}</option>)}
            </select>
        </label>
        <label className="text-xs text-zinc-400">Series
            <select aria-label="Primary Series" className={field} disabled={disabled} value={value.series ?? ''} onChange={event => {
                const chosen = event.target.value || null;
                const next = { ...value, series: chosen, identity: seriesOf(chosen) ?? value.identity };
                onChange({ ...next, project: fits(next.project, next) ? next.project : null });
            }}>
                <option value="">None</option>
                {series.map(name => <option key={name} value={name}>{name}</option>)}
            </select>
        </label>
        <label className="text-xs text-zinc-400">Project
            <select aria-label="Primary Project" className={field} disabled={disabled} value={value.project ?? ''} onChange={event => {
                const project = event.target.value || null;
                const link = project ? links?.projects[project] : undefined;
                onChange({ project, identity: link?.identity ?? value.identity, series: link ? link.series : value.series });
            }}>
                <option value="">None</option>
                {projects.map(name => <option key={name} value={name}>{name}</option>)}
            </select>
        </label>
        {!value.identity && <p className="col-span-3 text-xs text-amber-300">{vocabulary.identity.length ? 'Choose the Identity this export is for.' : 'No Identities yet. Set one on the shots to name the export.'}</p>}
    </fieldset>;
}
