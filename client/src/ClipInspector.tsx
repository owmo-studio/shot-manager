import { RetryProcessingButton } from './RetryProcessingButton';
import { useClipView } from "./ClipViewContext";
import { canStopClip, hasPendingCommit, lockingWork } from "./clipState";
import { errorMessage } from '../../shared/errors';
import { useEffect, useRef, useState } from "react";
import type { ShotCollection, ShotDetails, TranscriptLine, VideoShot } from "../../shared/shots";
import { emptyVideoMetadata } from "../../shared/shots";
import { durationRow, primaryMetadataRows, quickMediaSummary } from "./mediaInfo";
import { ResizableInspector } from "./ResizableInspector";
import { PreviewPlayer } from "./PreviewPlayer";
import type { PreviewHandle } from "./PreviewPlayer";
import { AttributeFields } from "./AttributeFields";
import { EjectButton, StopClipButton } from "./EjectButton";
import { DeleteButton } from './DeleteButton';
import { inspectorButton, inspectorChangedButton } from './buttonStyles';
import { ThumbnailIcon } from './ThumbnailIcon';
import { libraryThumbnailChanged } from './libraryDiff';

function bytesLabel(bytes: number) {
    if (!bytes) return "0 B";
    const unit = Math.min(3, Math.floor(Math.log(bytes) / Math.log(1024)));
    return (
        (bytes / 1024 ** unit).toLocaleString(undefined, { maximumFractionDigits: 1 }) +
        " " +
        ["B", "KB", "MB", "GB"][unit]
    );
}

const emptyShot: VideoShot = {
    id: "",
    filePath: "",
    filename: "",
    relativePath: "",
    bytes: 0,
    timestamp: "",
    dateSource: "file-modified",
    dateEvidence: "",
    dateConfidence: "uncertain",
    cameraModel: null,
    metadata: emptyVideoMetadata(),
    durationSeconds: null,
    hasThumbnail: false,
    warnings: [],
    available: false,
    editable: false,
};

export function ClipInspector({
    shot: selectedShot,
    suspendPreview,
    onEject,
    onStop,
    onDelete,
    clipActionBusy,
    width,
    onResize,
    onOrganizationUpdated,
}: {
    shot?: VideoShot;
    suspendPreview?: boolean;
    onEject: () => void;
    onStop: () => void;
    onDelete: () => void;
    clipActionBusy: boolean;
    width: number;
    onResize: (width: number) => void;
    onOrganizationUpdated: (collection: ShotCollection) => void;
}) {
    const { api, mode } = useClipView();
    const empty = !selectedShot;
    const shot = selectedShot ?? emptyShot;
    const stopKind = mode === 'library' ? 'library' : 'commit';
    const thumbnailChanged = libraryThumbnailChanged(shot);
    const [tab, setTab] = useState<"metadata" | "file">("metadata");
    const [details, setDetails] = useState<ShotDetails | null>(null);
    const [detailsError, setDetailsError] = useState<string | null>(null);
    const [thumbnailBusy, setThumbnailBusy] = useState(false);
    const [thumbnailError, setThumbnailError] = useState<string | null>(null);
    const [frameReady, setFrameReady] = useState(false);
    const [thumbnailReady, setThumbnailReady] = useState(false);
    const [scrubbing, setScrubbing] = useState(false);
    const preview = useRef<PreviewHandle>(null);
    const unavailable = !shot.available;
    const locked = !shot.editable;
    const summary = empty ? "" : quickMediaSummary(shot.metadata, shot.mediaKind === 'audio');
    const rawMetadata =
        details?.embeddedMetadata
            .map((entry) => entry.label + " (" + entry.format.toUpperCase() + ")\n\n" + entry.text)
            .join("\n\n────────────────────\n\n") ?? "";

    async function setThumbnail() {
        if (empty || thumbnailBusy) return;
        setThumbnailBusy(true);
        setThumbnailError(null);
        try {
            if (!preview.current) throw new Error("Wait for a preview frame.");
            await api.setShotThumbnail(shot.id, preview.current.captureThumbnail());
        } catch (error) {
            setThumbnailError(errorMessage(error, "Could not update the thumbnail."));
        } finally {
            setThumbnailBusy(false);
        }
    }

    useEffect(() => { setFrameReady(false); setThumbnailError(null); }, [shot.id]);

    useEffect(() => {
        if (!frameReady || scrubbing) {
            setThumbnailReady(false);
            return;
        }
        const timeout = window.setTimeout(() => setThumbnailReady(true), 300);
        return () => window.clearTimeout(timeout);
    }, [frameReady, shot.id, scrubbing]);

    useEffect(() => {
        let disposed = false;
        setDetails(null);
        setDetailsError(null);
        if (empty || locked) return;
        api
            .getShotDetails(shot.id)
            .then((data) => {
                if (!disposed) setDetails(data);
            })
            .catch(() => {
                if (!disposed) setDetailsError("File details unavailable. Check the source.");
            });
        return () => {
            disposed = true;
        };
    }, [shot.id, unavailable, locked, empty]);

    return (
        <ResizableInspector width={width} onResize={onResize}>
            <div inert={empty} className={`single-clip-inspector flex h-full min-h-0 flex-col ${empty ? "opacity-40" : ""}`}>
                <header className="inspector-heading mb-3 flex shrink-0 items-start justify-between gap-3">
                    <div className="min-w-0">
                        <h2
                            className="min-h-5 truncate text-sm font-medium"
                            title={empty ? undefined : shot.filePath ?? shot.relativePath}
                        >
                            {shot.filename}
                        </h2>
                        <p className="mt-1 min-h-4 truncate text-xs text-zinc-500" title={summary || undefined}>
                            {summary}
                        </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                        {mode === 'library' && <RetryProcessingButton shots={selectedShot ? [selectedShot] : []} onUpdated={onOrganizationUpdated} />}
                        <StopClipButton count={canStopClip(shot, stopKind) ? 1 : 0} busy={clipActionBusy} kind={stopKind} onClick={onStop} />
                        <button
                            type="button"
                            onClick={() => void setThumbnail()}
                            disabled={thumbnailBusy || unavailable || locked || scrubbing || !frameReady || !thumbnailReady}
                            aria-label="Set current frame as thumbnail"
                            title={thumbnailChanged ? "Thumbnail differs from Library — set current frame" : "Set current frame as thumbnail"}
                            aria-busy={thumbnailBusy}
                            className={thumbnailChanged ? inspectorChangedButton : inspectorButton}
                        >
                            <ThumbnailIcon />
                        </button>
                        {mode === 'import' ?
                            <EjectButton count={empty ? 0 : 1} disabled={clipActionBusy || hasPendingCommit(shot)} onClick={onEject} />
                            : <DeleteButton shots={empty ? [] : [shot]} onClick={onDelete} />}
                    </div>
                </header>
                {thumbnailError && (
                    <p role="alert" className="mb-3 text-xs text-red-300">
                        {thumbnailError}
                    </p>
                )}
                <div data-inspector-preview className={`relative shrink-0 overflow-hidden rounded-lg border ${!empty && unavailable ? "border-red-500/30 bg-red-500/8" : "border-white/8 bg-black"}`}>

                    {empty ? (
                        <div className="aspect-video" aria-label="No shot selected" />
                    ) : unavailable || locked ? (
                        <div
                            role="status"
                            className={
                                "flex aspect-video items-center justify-center p-5 text-center text-xs " +
                                (unavailable ? "text-red-300" : "text-zinc-500")
                            }
                        >
                            {unavailable
                                ? "source unavailable"
                                : hasPendingCommit(shot)
                                  ? `Locked during ${lockingWork(shot)}.`
                                  : "Preparing shot…"}
                        </div>
                    ) : suspendPreview ? <div className="aspect-video" aria-label="Preview paused for Rebuild Shot Outputs" /> : (
                        <PreviewPlayer key={shot.id} ref={preview} shot={shot} onReady={setFrameReady} onScrubbing={setScrubbing} />
                    )}
                </div>
                <div role="tablist" aria-label="Shot information" className="mt-3 flex shrink-0 rounded-lg bg-white/4 p-1">
                    {(["metadata", "file"] as const).map((choice) => (
                        <button
                            key={choice}
                            id={"inspector-" + choice + "-tab"}
                            role="tab"
                            aria-selected={tab === choice}
                            aria-controls={"inspector-" + choice + "-panel"}
                            tabIndex={tab === choice ? 0 : -1}
                            onClick={() => setTab(choice)}
                            onKeyDown={(event) => {
                                if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                                event.preventDefault();
                                const next =
                                    event.key === "Home"
                                        ? "metadata"
                                        : event.key === "End"
                                          ? "file"
                                          : tab === "metadata"
                                            ? "file"
                                            : "metadata";
                                setTab(next);
                                document.getElementById("inspector-" + next + "-tab")?.focus();
                            }}
                            className={
                                "flex-1 rounded-md px-3 py-2 text-xs " +
                                (tab === choice ? "bg-white/10 text-zinc-200" : "text-zinc-500 hover:text-zinc-300")
                            }
                        >
                            {choice === "metadata" ? "Attributes" : "Data"}
                        </button>
                    ))}
                </div>
                {tab === "metadata" ? (
                    <section
                        role="tabpanel"
                        id="inspector-metadata-panel"
                        aria-labelledby="inspector-metadata-tab"
                        className="attribute-panel mt-2 flex flex-1 flex-col"
                    >
                        <AttributeFields shots={selectedShot ? [selectedShot] : []} onUpdated={onOrganizationUpdated} />
                    </section>
                ) : (
                    <section
                        role="tabpanel"
                        id="inspector-file-panel"
                        aria-labelledby="inspector-file-tab"
                        className="mt-4 space-y-5 text-xs"
                    >
                        <details open className={sectionStyle}>
                        <summary className={sectionTitleStyle}>Summary</summary>
                        <dl className="mt-3 space-y-4 text-zinc-400">
                            {[
                                ...primaryMetadataRows(shot.metadata, shot.mediaKind === 'audio'),
                                durationRow(shot.durationSeconds, shot.metadata),
                                { label: "Filename", value: shot.filename, detail: "" },
                                {
                                    label: "File path",
                                    value: details?.file.path ?? shot.filePath ?? shot.relativePath,
                                    detail: "",
                                },
                                { label: "Size", value: bytesLabel(details?.file.bytes ?? shot.bytes), detail: "" },
                                { label: "Date", value: shot.timestamp, detail: "" },
                            ].map((row) => (
                                <div key={row.label} className="grid grid-cols-[100px_minmax(0,1fr)] gap-3">
                                    <dt className="text-zinc-500">{row.label}</dt>
                                    <dd className="min-w-0 break-words">
                                        <p className="break-all text-zinc-200">{empty ? "" : row.value}</p>
                                        {!empty && row.detail && (
                                            <p className="mt-1 text-[11px] leading-5 text-zinc-500">{row.detail}</p>
                                        )}
                                    </dd>
                                </div>
                            ))}
                        </dl>
                        {shot.metadata.color.conflicts.map((message) => (
                            <p key={message} className="mt-3 leading-5 text-amber-300">
                                {message}
                            </p>
                        ))}
                        </details>
                        {detailsError && (
                            <p role="status" className="text-amber-300">
                                {detailsError}
                            </p>
                        )}
                        {!details && !detailsError && !unavailable && !locked && (
                            <p className="text-zinc-500">Loading embedded metadata…</p>
                        )}
                        {details?.errors.map((error) => (
                            <p key={error} className="text-amber-300">
                                {error}
                            </p>
                        ))}
                        {details?.transcript && <TranscriptSection lines={details.transcript} onSeek={(ms) => preview.current?.seek(ms / 1000)} />}
                        {details?.libraryRecord && <MetadataDisclosure title="Record" rawMetadata={details.libraryRecord} />}
                        <MetadataDisclosure title="Embedded" rawMetadata={rawMetadata}
                            emptyMessage={details && !details.errors.length ? "No embedded metadata could be extracted." : "Embedded metadata is not available."} />
                        {shot.warnings.map((warning) => (
                            <p key={warning} className="leading-5 text-amber-300">
                                {warning}
                            </p>
                        ))}
                    </section>
                )}
            </div>
        </ResizableInspector>
    );
}

const sectionStyle = "rounded-lg border border-white/8 p-3";
const sectionTitleStyle = "cursor-pointer font-medium text-zinc-300";
// Words the recognizer was less sure of are dimmed with a dotted underline. Hover shows the confidence.
const lowConfidence = 0.5;

function transcriptTime(ms: number) {
    const total = Math.floor(ms / 1000), hours = Math.floor(total / 3600), minutes = Math.floor(total / 60) % 60, seconds = total % 60;
    return `${hours ? `${hours}:${String(minutes).padStart(2, "0")}` : minutes}:${String(seconds).padStart(2, "0")}`;
}

function TranscriptSection({ lines, onSeek }: { lines: TranscriptLine[]; onSeek: (ms: number) => void }) {
    return (
        <details className={sectionStyle}>
            <summary className={sectionTitleStyle}>Transcript</summary>
            <ol aria-label="Transcript" className="mt-3 max-h-96 space-y-2 overflow-auto pr-1 leading-5">
                {lines.map((line, index) => (
                    <li key={index} className="grid grid-cols-[3.25rem_minmax(0,1fr)] gap-2">
                        <button type="button" onClick={() => onSeek(line.startMs)} title="Play from here"
                            className="self-start text-left text-zinc-500 tabular-nums hover:text-zinc-200 focus-visible:outline-2 focus-visible:outline-blue-400">
                            <time>{transcriptTime(line.startMs)}</time>
                        </button>
                        <p className={line.nonSpeech ? "italic text-zinc-500" : "text-zinc-200"}>
                            {line.words
                                ? line.words.map((word, position) => {
                                    const low = word.confidence !== null && word.confidence < lowConfidence;
                                    return <span key={position}>{position ? " " : ""}{low
                                        ? <span data-low-confidence title={`Confidence ${Math.round(word.confidence! * 100)}%`}
                                            className="text-zinc-500 underline decoration-dotted underline-offset-2">{word.text}</span>
                                        : word.text}</span>;
                                })
                                : line.text}
                            {line.track ? <span className="ml-1.5 text-zinc-500">Track {line.track}</span> : null}
                        </p>
                    </li>
                ))}
            </ol>
        </details>
    );
}

function MetadataDisclosure({title, rawMetadata, emptyMessage}: {title: string; rawMetadata: string; emptyMessage?: string}) {
    const [copyStatus, setCopyStatus] = useState<"idle" | "copying" | "copied" | "failed">("idle");
    useEffect(() => {
        if (copyStatus !== "copied" && copyStatus !== "failed") return;
        const timeout = window.setTimeout(() => setCopyStatus("idle"), 2000);
        return () => window.clearTimeout(timeout);
    }, [copyStatus]);

    async function copyMetadata() {
        if (!rawMetadata) return;
        setCopyStatus("copying");
        try {
            await navigator.clipboard.writeText(rawMetadata);
            setCopyStatus("copied");
        } catch {
            setCopyStatus("failed");
        }
    }

    return (
        <details className={sectionStyle}>
            <summary className={sectionTitleStyle}>{title}</summary>
            {rawMetadata ? (
                <div className="relative mt-3 rounded-md bg-black/20">
                    <span role="status" className="sr-only">
                        {copyStatus === "copied"
                            ? "Copied"
                            : copyStatus === "failed"
                              ? "Could not copy. Try again."
                              : ""}
                    </span>
                    <button
                        type="button"
                        onClick={() => void copyMetadata()}
                        disabled={copyStatus === "copying"}
                        aria-label={`Copy ${title.toLowerCase()} to clipboard`}
                        title={
                            copyStatus === "copied"
                                ? "Copied"
                                : copyStatus === "failed"
                                  ? "Could not copy. Try again."
                                  : "Copy to clipboard"
                        }
                        className={
                            "absolute top-2 right-6 z-10 grid size-7 place-items-center rounded border border-white/10 bg-[#181b21]/90 transition duration-75 hover:bg-zinc-700 focus-visible:outline-2 focus-visible:outline-blue-400 disabled:opacity-50 " +
                            (copyStatus === "copied"
                                ? "text-green-400"
                                : copyStatus === "failed"
                                  ? "text-amber-300"
                                  : "text-zinc-400 hover:text-zinc-200")
                        }
                    >
                        <svg
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-hidden="true"
                            className="size-4"
                        >
                            {copyStatus === "copied" ? (
                                <path d="m5 12 4 4L19 6" />
                            ) : (
                                <>
                                    <rect x="8" y="8" width="12" height="12" rx="2" />
                                    <path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" />
                                </>
                            )}
                        </svg>
                    </button>
                    <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-all p-3 pr-16 text-[11px] leading-5 text-zinc-500">
                        {rawMetadata}
                    </pre>
                </div>
            ) : (
                <p className="mt-3 text-zinc-500">
                    {emptyMessage}
                </p>
            )}
        </details>
    );
}
