import type { IngestStatus } from '../../shared/ingestion';
import { roleLabels } from '../../shared/organization';
import { useClipView } from "./ClipViewContext";
import type { MouseEvent } from "react";
import { useEffect, useRef, useState } from "react";
import type { ShotCollection, VideoShot } from "../../shared/shots";
import { cardDuration, deviceLabel } from "./mediaInfo";
import { analysisReadiness, type AnalysisState } from '../../shared/analysis';
import { orderedShots } from "./shotSelection";
import { lockingWork } from "./clipState";

const readinessLabels = {
    none: 'Not queued', empty: 'Queued for processing', claimed: 'Processing media', filled: 'Media ready', exporting: 'Exporting', unavailable: 'Unavailable',
};
const qualityIndicators = {
    preferred: { symbol: '★', label: 'Preferred', color: 'text-yellow-300' },
    approved: { symbol: '✓', label: 'Approved', color: 'text-blue-300' },
    fallback: { symbol: '▼', label: 'Fallback', color: 'text-red-400' },
};

const progressLabels = {
    proxy: 'Generating proxy', analysis: 'Analyzing shot', export: 'Exporting to destination', commit: 'Committing to Library',
};
type ShotProgress = { kind: keyof typeof progressLabels; percent?: number; remote?: boolean };

function ShotProgressBar({ job, label }: { job: ShotProgress; label?: string }) {
    const value = job.percent === undefined ? (job.remote ? undefined : 0) : Math.max(0, Math.min(100, job.percent));
    const title = progressLabels[job.kind] + (value === undefined ? '' : `: ${value}%`);
    return <progress data-shot-progress data-work-type={job.kind} data-remote={job.remote || undefined}
        title={title} aria-label={label ?? progressLabels[job.kind]} max={100} value={value}
        className="shot-work-progress absolute bottom-0 left-0 z-20 block h-[6px] w-full" />;
}

function ProxyIcon({state}: {state: 'processing' | 'ready' | 'missing'}) {
    const label = 'Proxy: ' + ({processing: 'Processing', ready: 'Ready', missing: 'Not ready'})[state];
    return <span role="img" aria-label={label} title={label} className={state === 'missing' ? 'text-white/40' : 'text-white'}>
        <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"
            className={`size-4 ${state === 'processing' ? 'motion-safe:animate-spin' : ''}`}>
            {state === 'processing' ? <path d="M10 2a8 8 0 1 1-8 8" />
                : <path fill="currentColor" fillRule="evenodd" stroke="none"
                    d="M1 2h18v16H1z M3 4v2h2V4z M3 9v2h2V9z M3 14v2h2v-2z M15 4v2h2V4z M15 9v2h2V9z M15 14v2h2v-2z M7 5v4h6V5z M7 11v4h6v-4z" />}
        </svg>
    </span>;
}

function InsightsIndicator({ state }: { state: Exclude<AnalysisState, 'error'> }) {
    const label = state === 'pending' ? 'Insights: Not ready'
        : state === 'processing' ? 'Processing insights' : 'Insights ready';
    return <span role="img" aria-label={label} title={label} data-analysis-readiness={state}
        className={state === 'pending' ? 'text-white/40' : 'text-white'}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"
            className={'size-4 ' + (state === 'processing' ? 'motion-safe:animate-spin' : '')} aria-hidden="true">
            {state === 'processing' ? <path d="M12 3a9 9 0 1 1-9 9" />
                : <path fill="currentColor" stroke="none"
                    d="M12 1C14 8.5 15.5 10 23 12C15.5 14 14 15.5 12 23C10 15.5 8.5 14 1 12C8.5 10 10 8.5 12 1Z" />}
        </svg>
    </span>;
}

export function ShotCard({
    shot, failure,
    selected,
    onSelect,
}: {
    shot: VideoShot;
    failure?: string;
    selected: boolean;
    onSelect: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
    const { api, mode } = useClipView();
    const [thumbnail, setThumbnail] = useState<{ url: string; revision?: number } | null>(null);
    const [failedImage, setFailedImage] = useState(false);
    const card = useRef<HTMLButtonElement>(null);
    const quality = shot.organization?.rank ? qualityIndicators[shot.organization.rank] : null;
    const roleKey = shot.organization?.role ?? shot.suggestedRole;
    const role = roleKey ? roleLabels[roleKey] : null;
    const roleSuggested = !shot.organization?.role && !!shot.suggestedRole;
    // Sequence sits top left, clear of the task icons at top right. Shot and Take share the bottom-left badge.
    const { sequence, shot: shotName, take, camera } = shot.organization ?? {};
    const shotLabel = [shotName && `Shot: ${shotName}`, take && `Take: ${take}`].filter(Boolean).join(', ');
    const sequenceWidth = mode === 'library' ? (failure ? 'max-w-[calc(100%-5rem)]' : 'max-w-[calc(100%-3.5rem)]') : failure ? 'max-w-[calc(100%-2.25rem)]' : 'max-w-[calc(100%-0.75rem)]';
    const unavailable = !shot.available;
    const inactive = !unavailable && !shot.editable;
    const needsAttention = mode === 'library' && shot.mediaReadiness?.state === 'unavailable' && !shot.mediaReadiness.retryTask;
    const cardStyle = needsAttention
        ? `bg-red-500/15 group-hover/shot:bg-red-500/20 ${selected ? "ring-2 ring-red-300" : "ring-red-400/65"}`
        : unavailable
            ? `${selected ? "ring-red-400" : "ring-red-500/30"} bg-red-500/8 group-hover/shot:bg-red-500/15 group-hover/shot:ring-red-400/60`
            : inactive
                ? `cursor-default ${selected ? "ring-zinc-300" : "ring-transparent"}`
                : selected
                    ? "bg-blue-400/5 ring-blue-400/80 group-hover/shot:bg-blue-400/15 group-hover/shot:ring-blue-300"
                    : "ring-transparent group-hover/shot:bg-white/10 group-hover/shot:ring-white/25";
    const discovering = !shot.hasThumbnail && !shot.editable && !shot.ingestState && shot.thumbnailStatus !== "failed";
    const statusCardStyle =
        unavailable || needsAttention
            ? ""
            : shot.ingestState === "processing"
              ? "ingest-card-busy ingest-card-active"
              : shot.ingestState === "queued"
                ? "ingest-card-busy ingest-card-queued"
                : shot.ingestState === "synced"
                  ? "ingest-card-synced"
                  : shot.ingestState === "changes-pending" && !inactive
                    ? "ingest-card-needs-sync"
                    : "";
    const proxyReady = shot.libraryProxyReady ?? (shot.proxyState === "ready" && shot.proxyLocation === "library");
    const proxyEncoding = shot.proxyState === "encoding";
    const analysisRunning = mode === 'library' && shot.analysisTasks?.shot === 'processing';
    const processing = proxyEncoding || analysisRunning;
    const readiness = shot.mediaReadiness ?? { state: 'none' as const };
    const exporting = shot.workKind === 'sync' && shot.ingestState === 'processing';
    const readinessState = readiness.state === 'unavailable' ? 'unavailable'
        : exporting ? 'exporting' : readiness.state;
    const retryTask = readiness.retryTask;
    const analysisState = analysisReadiness(shot.analysisTasks ?? { shot: 'pending' });
    const readinessLabel = retryTask ? `${retryTask === 'proxy' ? 'Proxy encoding' : 'Analysis'} failed. Retry in the inspector.` : `Media readiness: ${readinessLabels[readinessState]}${readiness.detail ? ` — ${readiness.detail}` : ''}`;
    const metadataSaving = shot.ingestState === "processing" && shot.workKind === 'metadata';
    const transferring = shot.ingestState === "processing" && !metadataSaving;
    const working = transferring || metadataSaving;
    const thumbnailState = processing ? 'processing' : !shot.editable ? 'locked'
        : mode === 'library' && readiness.state !== 'filled' ? 'not-ready' : 'ready';
    // Pending changes keep their yellow card while media processes; the thumbnail still shows the work.
    const dimCard = thumbnailState !== 'ready' && statusCardStyle !== 'ingest-card-needs-sync';
    const transfer: ShotProgress | undefined = transferring
        ? {kind: shot.workKind === 'sync' ? 'export' : 'commit', percent: shot.transferPercent ?? 0} : undefined;
    const progress: ShotProgress | undefined = proxyEncoding
        ? {kind: 'proxy', percent: shot.proxyPercent, remote: shot.remoteProxy}
        : analysisRunning ? {kind: 'analysis', percent: shot.analysisPercent, remote: shot.remoteAnalysis} : transfer;
    const taskLabel = mode === 'library' && processing ? (proxyEncoding ? 'Proxy' : 'Analysis') : undefined;
    const activity =
        metadataSaving
            ? "Saving metadata"
            : shot.ingestState === "processing"
              ? `${shot.workKind === 'sync' ? 'Exporting' : 'Committing'}: ${shot.transferPercent ?? 0}%`
              : shot.ingestState === "queued"
                ? shot.workKind === 'delete' || shot.workKind === 'rebuild' || shot.workKind === 'cleanup'
                    ? `Locked during ${lockingWork(shot)}`
                    : shot.workKind === 'metadata'
                    ? "Queued to save metadata"
                    : shot.workKind !== 'sync' || readiness.state === 'filled'
                      ? "Queued for transfer"
                      : "Queued: waiting for media"
                : shot.ingestState === "synced"
                  ? "Synced"
                  : shot.ingestState === "changes-pending"
                    ? shot.pendingProxy ? "Update · Replacement proxy ready to commit" : "Needs Syncing"
                    : discovering
                      ? "Discovering: preparing thumbnail"
                      : "Editable";

    useEffect(() => {
        // Keep the displayed image while a refreshed revision loads. Clearing it first
        // makes the cached Library view flash a second time on tab entry.
        if (
            (unavailable && mode === "import") ||
            (thumbnail && thumbnail.revision === shot.thumbnailRevision) ||
            shot.thumbnailStatus === "pending" ||
            shot.thumbnailStatus === "failed" ||
            !card.current
        )
            return;
        let disposed = false;
        const observer = new IntersectionObserver(
            (entries) => {
                if (!entries.some((entry) => entry.isIntersecting)) return;
                observer.disconnect();
                api
                    .getShotThumbnail(shot.id)
                    .then((data) => {
                        if (!disposed && data) {
                            setThumbnail({ url: data, revision: shot.thumbnailRevision });
                            setFailedImage(false);
                        }
                    })
                    .catch(() => undefined);
            },
            { rootMargin: "200px" },
        );
        observer.observe(card.current);
        return () => {
            disposed = true;
            observer.disconnect();
        };
    }, [shot.id, shot.hasThumbnail, shot.thumbnailStatus, shot.thumbnailRevision, unavailable, thumbnail]);

    function thumbnailFailed() {
        setFailedImage(true);
    }

    return (
        <div data-shot-card className="shot-card-enter group/shot relative min-w-0">
            <button
                id={`shot-${shot.id}`}
                ref={card}
                type="button"
                onClick={onSelect}
                aria-label={`Inspect ${shot.filename}`}
                aria-description={`${activity}. ${readinessLabel}`}
                aria-pressed={selected}
                aria-controls="clip-inspector"
                data-editable={shot.editable}
                data-shot-status={shot.ingestState ?? (discovering ? "discover" : "editable")}
                className={`-m-2 w-[calc(100%+16px)] min-w-0 rounded-lg p-2 text-left ring-1 transition duration-75 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400 disabled:cursor-not-allowed ${cardStyle} ${statusCardStyle} ${dimCard ? 'shot-card-dimmed' : ''}`}
                title={[
                    shot.filePath ?? shot.relativePath,
                    activity,
                    ...(mode === 'library' ? [readinessLabel] : []),
                    ...(unavailable
                        ? ["Source unavailable. Attributes and cached file information remain accessible."]
                        : inactive
                          ? ["Shot is queued for a Library commit or being rescanned. Editing is temporarily locked."]
                          : []),
                    ...shot.warnings,
                ].join("\n")}
            >
                <span
                    data-shot-thumbnail
                    data-media-readiness={mode === 'library' ? readinessState : undefined}
                    data-proxy-location={shot.proxyLocation}
                    className={`relative flex aspect-video w-full items-center justify-center overflow-hidden rounded-lg ring-1 ring-inset transition-opacity duration-150 ${unavailable ? "ring-red-500/30 bg-red-500/5"  : "ring-white/8 bg-white/4"}`}
                >
                    {!shot.editable && <svg role="img" aria-label="Editing locked" viewBox="0 0 24 24"
                        className="pointer-events-none absolute inset-0 z-10 m-auto size-12 text-black opacity-60 drop-shadow-[0_0_1px_rgb(255_255_255/65%)]">
                        <path d="M6.5 10V7a5.5 5.5 0 0 1 11 0v3" fill="none" stroke="currentColor" strokeWidth="2.5" />
                        <rect x="3" y="9" width="18" height="14" rx="2.5" fill="currentColor" />
                    </svg>}
                    {(working || progress) && (
                        <span data-shot-activity={working ? 'transfer' : progress?.kind} role="status" className="sr-only">
                            {working ? activity : progress && `${progressLabels[progress.kind]}${progress.percent === undefined ? '' : `: ${progress.percent}%`}`}
                        </span>
                    )}
                    <span
                        data-shot-preview
                        data-thumbnail-state={thumbnailState}
                        aria-hidden="true"
                        className="absolute inset-0"
                    >
                        {thumbnail && !failedImage ? (
                            <img
                                data-shot-image
                                src={thumbnail.url}
                                alt=""
                                onError={thumbnailFailed}
                                className="size-full bg-black object-contain"
                            />
                        ) : shot.thumbnailStatus !== "failed" && !failedImage && !unavailable ? (
                            <span
                                aria-hidden="true"
                                className="absolute inset-0 bg-linear-to-r from-transparent via-white/8 to-transparent bg-[length:200%_100%] motion-safe:animate-[thumbnail-shimmer_1.8s_linear_infinite]"
                            />
                        ) : null}
                    </span>
                    {unavailable && (
                        <span className="pointer-events-none absolute inset-0 flex items-center justify-center bg-red-950/30">
                            <span className="rounded-md bg-[#111318]/80 px-3 py-1.5 text-center text-xs font-medium text-red-300">
                                source unavailable
                            </span>
                        </span>
                    )}
                    {sequence && <span data-shot-tag="sequence" title={`Sequence: ${sequence}`} aria-label={`Sequence: ${sequence}`}
                        className={`${badgeStyle} absolute top-2 left-1.5 z-10 truncate ${sequenceWidth}`}>{sequence}</span>}
                    {(shotLabel || camera) && <span className="absolute inset-x-1.5 bottom-2 z-10 flex items-end justify-between gap-1.5">
                        {shotLabel ? <span data-shot-tag="shot" title={shotLabel} aria-label={shotLabel} className={`${badgeStyle} flex min-w-0`}>
                            {shotName && <span className="truncate">{shotName}</span>}
                            {take && <span className="shrink-0 whitespace-pre">{shotName ? ' · ' : ''}T{take}</span>}
                        </span> : <span />}
                        {camera && <span data-shot-tag="camera" title={`Camera: ${camera}`} aria-label={`Camera: ${camera}`}
                            className={`${badgeStyle} max-w-[45%] shrink-0 truncate`}>{camera}</span>}
                    </span>}
                    {progress && <ShotProgressBar key={progress.kind} job={progress} label={taskLabel} />}
                </span>
                <span className="mt-2 flex items-center justify-between gap-2">
                    <span
                        data-shot-filename
                        className="min-w-0 truncate text-[13px] text-zinc-200"
                    >
                        {shot.filename}
                    </span>
                    {(quality || role) && <span className="flex shrink-0 items-center gap-1.5">
                    {role && <span data-shot-role={roleKey} data-role-suggested={roleSuggested || undefined}
                        title={`${roleSuggested ? 'Suggested role' : 'Role'}: ${role.letter} — ${role.title}`} aria-label={`${roleSuggested ? 'Suggested role' : 'Role'}: ${role.title}`}
                        className={'rounded border px-1 text-[10px] font-semibold leading-4 ' + (roleSuggested ? 'border-dashed border-white/25 text-zinc-500' : 'border-white/25 text-zinc-200')}>{role.letter}</span>}
                    {quality && <span data-shot-quality={shot.organization?.rank}
                        role="img" aria-label={`Rank: ${quality.label}`} title={`Rank: ${quality.label}`}
                        className={`shrink-0 text-sm font-bold leading-none ${quality.color}`}>
                        <span aria-hidden="true">{quality.symbol}</span>
                    </span>}
                    </span>}
                </span>
                <span className="mt-0.5 flex items-baseline justify-between gap-2 text-xs text-zinc-500">
                    <span className="min-w-0 truncate">{deviceLabel(shot.metadata.device) ?? (shot.mediaKind === 'audio' ? "Audio" : "Video")}</span>
                    <span className="shrink-0 text-right" title="Duration">
                        {cardDuration(shot.durationSeconds)}
                    </span>
                </span>
                {!unavailable && shot.warnings.length > 0 && (
                    <span className="mt-1 block text-xs text-amber-300">Metadata incomplete</span>
                )}
            </button>
            {(mode === 'library' || failure) && <div className="shot-task-icons pointer-events-none absolute top-1.5 right-1.5 z-20 flex items-center gap-1.5">
                {failure && <span role="img" aria-label={failure} title={failure}
                    className="grid size-4 place-items-center rounded-full bg-red-500 text-xs font-bold text-white">!</span>}
                {mode === 'library' && <>
                    <ProxyIcon state={proxyEncoding ? 'processing' : proxyReady ? 'ready' : 'missing'} />
                    <InsightsIndicator state={analysisState === 'error' ? 'pending' : analysisState} />
                </>}
            </div>}
        </div>
    );
}

const badgeStyle = 'rounded bg-black/65 px-1.5 py-0.5 text-[10px] font-medium leading-4 text-white whitespace-nowrap';

export function ShotGrid({
    collection, failures = [],
    newestFirst,
    selectedShotIds,
    onSelect,
}: {
    collection: ShotCollection; failures?: IngestStatus['errors'];
    newestFirst: boolean;
    selectedShotIds: string[];
    onSelect: (id: string, event: MouseEvent<HTMLButtonElement>) => void;
}) {
    const groups = new Map<string, VideoShot[]>();
    const selectedIds = new Set(selectedShotIds);
    const problems = new Map(failures.filter(f => f.kind !== 'proxy').map(f => [f.id, `${f.kind === 'sync' ? 'Export' : 'Commit'} failed · ${f.message}`]));
    const sortedShots = orderedShots(collection.shots, newestFirst);
    for (const shot of sortedShots) {
        const day = shot.timestamp.slice(0, 10);
        const group = groups.get(day) ?? [];
        group.push(shot);
        groups.set(day, group);
    }
    const activeScans = collection.scans.filter(scan => scan.state === "queued" || scan.state === "scanning");
    const busy = activeScans.length > 0;
    return (
        <div className="w-full shrink-0 self-start p-5 pr-8 pb-12 text-left">
            {busy && <div role="status" aria-label="Discovery progress" title={activeScans.map(scan => scan.path).filter(Boolean).join("\n")}
                className="mb-4 rounded-lg bg-white/4 px-3 py-2 text-left text-xs text-zinc-400">
                {activeScans.length > 1 ? `Scanning ${activeScans.length} folders…` : "Scanning…"} · {activeScans.reduce((total, scan) => total + scan.clipCount, 0)} shots found
            </div>}
            {!collection.shots.length && (
                <p className="mt-20 text-center text-sm text-zinc-500">
                    {busy ? "Looking for videos…" : "No matching shots."}
                </p>
            )}
            {[...groups].map(([day, shots]) => (
                <section key={day} data-shot-day aria-label={day} className="mb-8 last:mb-0">
                    <h3 className="mb-4 border-b border-white/8 pb-2 text-sm font-medium text-zinc-400">
                        {new Date(`${day}T12:00:00`).toLocaleDateString(undefined, {
                            year: "numeric",
                            month: "long",
                            day: "numeric",
                        })}{" "}
                        <span className="ml-2 font-normal text-zinc-600">{shots.length} {shots.length === 1 ? 'shot' : 'shots'}</span>
                    </h3>
                    <div className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-x-5 gap-y-6">
                        {shots.map((shot) => (
                            <ShotCard
                                key={shot.id}
                                shot={shot} failure={problems.get(shot.id)}
                                selected={selectedIds.has(shot.id)}
                                onSelect={(event) => onSelect(shot.id, event)}
                            />
                        ))}
                    </div>
                </section>
            ))}
        </div>
    );
}
