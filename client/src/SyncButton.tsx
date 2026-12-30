import { ClipReviewRow, ShotList, ShotName } from './ClipReviewRow';
import { useEffect, useRef, useState } from 'react';
import type { VideoShot } from '../../shared/shots';
import { exportContents, type ExportContents, type SyncReview } from '../../shared/sync';
import { errorMessage } from '../../shared/errors';
import { ModalDialog } from './ModalDialog';
import { PreparingBackdrop } from './PreparingBackdrop';
import { primaryButton, secondaryButton } from './buttonStyles';
import { offeredFor, suggestPrimary, withOptionDefaults, type ExportPrimary, type TagVocabulary } from '../../shared/organization';

const sizeLabel = (bytes: number) => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.ceil(bytes / 1000)} KB`;

export function SyncButton({ shots }: { shots: VideoShot[] }) {
    const [requested, setRequested] = useState<VideoShot[] | null>(null);
    return <>
        <button aria-label="Export" title="Export" className={secondaryButton} disabled={!shots.length || !!requested} onClick={() => setRequested([...shots])}>
            Export
        </button>
        {requested && <ExportDialog shots={requested} onClose={() => setRequested(null)} />}
    </>;
}

type Reviews = Partial<Record<ExportContents, SyncReview>>;
type Refusals = Partial<Record<ExportContents, string>>;

// Opens the destination picker as soon as it mounts, then reviews the folder for both kinds of export, so Media Delivery
// switches between them at once. Unchecked, Export writes only the agent files: digest, transcripts and frames. Checked, it
// copies media with them. A folder that suits only one kind says why when the other is chosen.
export function ExportDialog({ shots, onClose }: { shots: VideoShot[]; onClose: () => void }) {
    const [selection, setSelection] = useState<VideoShot[] | null>(null);
    const [reviews, setReviews] = useState<Reviews>({});
    const [refusals, setRefusals] = useState<Refusals>({});
    // The folder last chosen, shown even when its review is refused, so the message names a visible folder.
    const [chosenPath, setChosenPath] = useState<string | null>(null);
    const [excluded, setExcluded] = useState<string[]>([]);
    const [busy, setBusy] = useState(true);
    const [starting, setStarting] = useState(false);
    // Off each time the dialog opens, so media is never copied unless asked for.
    const [mediaDelivery, setMediaDelivery] = useState(false);
    const contents: ExportContents = mediaDelivery ? 'full' : 'context';
    const [error, setError] = useState<string | null>(null);
    const [vocabulary, setVocabulary] = useState<TagVocabulary | null>(null);
    const [primary, setPrimary] = useState<ExportPrimary>({ brand: null, series: null, production: null });
    // Pick the destination once per dialog, including under StrictMode's repeated effects.
    const started = useRef(false);
    useEffect(() => {
        if (started.current) return;
        started.current = true;
        void choose(shots, true);
        void window.desktop.getLibraryVocabulary().then(withOptionDefaults).then(value => {
            setVocabulary(value);
            setPrimary(suggestPrimary(shots.map(shot => ({ attributes: shot.organization, seconds: shot.durationSeconds })), value.links));
        }).catch(() => setError('Could not load Brands. Close and try again.'));
    }, []);
    const review = reviews[contents] ?? null;
    const included = review?.clips.filter(c => !excluded.includes(c.id)) ?? [];
    // A Brand is required once any exists; with none, the digest notes that it has none.
    const unbranded = !vocabulary || (!primary.brand && vocabulary.brand.length > 0);
    const ready = included.length > 0 && !included.some(c => c.issue) && !unbranded;
    // The server reviews one export at a time, so the two reviews run in turn.
    async function prepare(clips: VideoShot[], token: string) {
        setReviews({}); setRefusals({});
        const next: Reviews = {}, refused: Refusals = {};
        for (const contents of exportContents) {
            try { next[contents] = await window.desktop.reviewLibrarySync(clips.map(s => s.id), token, contents); }
            catch (reason) { refused[contents] = errorMessage(reason, 'Could not prepare Export.'); }
        }
        setSelection(clips);
        setExcluded([]);
        setReviews(next);
        setRefusals(refused);
    }
    // Cancelling the first destination picker closes without showing the dialog.
    async function choose(clips: VideoShot[], initial = false) {
        setBusy(true); setError(null);
        try {
            const destination = await window.desktop.chooseSyncDestination();
            if (!destination) { if (initial) onClose(); return; }
            setChosenPath(destination.path);
            await prepare(clips, destination.token);
        } catch (reason) { setSelection(clips); setError(errorMessage(reason, 'Could not prepare Export.')); }
        finally { setBusy(false); }
    }
    async function start() {
        if (!review || !ready) return;
        setBusy(true); setStarting(true); setError(null);
        try {
            const ids = included.map(c => c.id);
            try { await window.desktop.startLibrarySync(review.token, ids, primary); }
            catch (reason) {
                const status = await window.desktop.getIngestStatus();
                if (!status.acceptedReviews?.includes(review.token)) throw reason;
            }
            onClose();
        } catch (reason) { setError(errorMessage(reason, 'Could not queue Export.')); }
        finally { setBusy(false); setStarting(false); }
    }
    const display = review?.clips ?? selection?.map(s => ({ id: s.id, filename: s.filename, issue: undefined, waiting: false, bytes: 0, mode: 'new' as const })) ?? [];
    const alert = error ?? refusals[contents];
    return <>
        {busy && !selection && <PreparingBackdrop label="Preparing Export" />}
        {selection && <ModalDialog titleId="sync-title" title="Ready to Export?" busy={busy} onCancel={onClose}>
            <div className="mt-4 flex items-center gap-3">
                <button disabled={busy} onClick={() => void choose(selection)} className={`${secondaryButton} shrink-0`}>{review || chosenPath ? 'Change Destination' : 'Choose Destination'}</button>
                {(review?.destinationPath ?? chosenPath) && <p className="min-w-0 flex-1 break-all text-sm text-zinc-500">{review?.destinationPath ?? chosenPath}</p>}
            </div>
            {vocabulary && <PrimaryFields vocabulary={vocabulary} value={primary} disabled={busy} onChange={setPrimary}
                mediaDelivery={mediaDelivery} onMediaDelivery={setMediaDelivery} />}
            {review && <p className="mt-6 text-xs text-zinc-400">{included.length} {included.length === 1 ? 'shot' : 'shots'} · {mediaDelivery ? sizeLabel(included.reduce((sum, c) => sum + c.bytes, 0)) : 'No media'}</p>}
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
            {included.some(c => c.mode === 'replace') && <p className="mt-3 text-xs text-zinc-500">Existing files marked Update will be replaced.</p>}
            {included.some(c => c.issue) && <p className="mt-3 text-xs text-zinc-400">Exclude or fix the shots marked above.</p>}
            {alert && <p role="alert" className="mt-3 text-sm text-red-300">{alert}</p>}
            <div className="mt-5 flex justify-end gap-3">
                <button autoFocus className={secondaryButton} disabled={busy} onClick={onClose}>Cancel</button>
                <button className={primaryButton} disabled={busy || !ready} onClick={() => void start()}>{starting ? 'Preparing…' : 'Export'}</button>
            </div>
        </ModalDialog>}
    </>;
}

// The Brand, Series and Production this export is for. Pre-filled from the footage; a Production brings its
// Brand and Series, and a Brand or Series leaves out the options that belong elsewhere. Media Delivery ends the row.
function PrimaryFields({ vocabulary, value, disabled, onChange, mediaDelivery, onMediaDelivery }: {
    vocabulary: TagVocabulary; value: ExportPrimary; disabled: boolean; onChange: (value: ExportPrimary) => void;
    mediaDelivery: boolean; onMediaDelivery: (checked: boolean) => void;
}) {
    const links = vocabulary.links;
    // The one Brand a Series or Production belongs to, if only one.
    const only = (link: { brands: string[] } | undefined) => link?.brands.length === 1 ? link.brands[0] : null;
    const series = vocabulary.series.filter(name => offeredFor(links?.series[name], value.brand));
    const productions = vocabulary.production.filter(name => {
        const link = links?.productions[name];
        if (!link) return true;
        if (value.series) return link.series === value.series || (!link.series && offeredFor(link, value.brand));
        return offeredFor(link, value.brand);
    });
    const field = 'mt-1 block h-8 w-full min-w-0 rounded-lg border border-white/10 bg-black/10 px-2 text-xs text-zinc-200 outline-none focus:border-blue-400/50';
    const fits = (production: string | null, next: ExportPrimary) => {
        const link = production ? links?.productions[production] : undefined;
        return !link || (offeredFor(link, next.brand) && (!link.series || link.series === next.series));
    };
    return <fieldset className="mt-5 grid grid-cols-[repeat(3,minmax(0,1fr))_auto] items-end gap-2" aria-label="Export for">
        <label className="text-xs text-zinc-400">Brand
            <select aria-label="Primary Brand" className={field} disabled={disabled} value={value.brand ?? ''} onChange={event => {
                const brand = event.target.value || null;
                const next = { ...value, brand, series: value.series && !offeredFor(links?.series[value.series], brand) ? null : value.series };
                onChange({ ...next, production: fits(next.production, next) ? next.production : null });
            }}>
                <option value="" disabled>Choose…</option>
                {vocabulary.brand.map(name => <option key={name} value={name}>{name}</option>)}
            </select>
        </label>
        <label className="text-xs text-zinc-400">Series
            <select aria-label="Primary Series" className={field} disabled={disabled} value={value.series ?? ''} onChange={event => {
                const chosen = event.target.value || null;
                const next = { ...value, series: chosen, brand: (offeredFor(chosen ? links?.series[chosen] : undefined, value.brand) ? value.brand : null) ?? only(chosen ? links?.series[chosen] : undefined) };
                onChange({ ...next, production: fits(next.production, next) ? next.production : null });
            }}>
                <option value="">None</option>
                {series.map(name => <option key={name} value={name}>{name}</option>)}
            </select>
        </label>
        <label className="text-xs text-zinc-400">Production
            <select aria-label="Primary Production" className={field} disabled={disabled} value={value.production ?? ''} onChange={event => {
                const production = event.target.value || null;
                const link = production ? links?.productions[production] : undefined;
                onChange({ production, brand: (offeredFor(link, value.brand) ? value.brand : null) ?? only(link), series: link ? link.series : value.series });
            }}>
                <option value="">None</option>
                {productions.map(name => <option key={name} value={name}>{name}</option>)}
            </select>
        </label>
        <label title="Also copies source and proxy media, into Media/. The agent files go in Context/ beside it." className="ml-2 flex h-8 cursor-pointer items-center gap-2 text-xs text-zinc-200">
            <input type="checkbox" checked={mediaDelivery} disabled={disabled} onChange={event => onMediaDelivery(event.currentTarget.checked)} className="accent-blue-500" />
            Media Delivery
        </label>
        {!value.brand && <p className="col-span-full text-xs text-amber-300">{vocabulary.brand.length ? 'Choose the Brand this export is for.' : 'No Brands yet. Set one on the shots.'}</p>}
    </fieldset>;
}
