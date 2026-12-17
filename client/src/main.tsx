import { ClipViewProvider } from "./ClipViewContext";
import type { LibraryCollection } from "../../shared/library";
import { canStopClip, hasPendingCommit } from "./clipState";
import { AppError, errorMessage } from '../../shared/errors';
import type { StopScope } from '../../shared/ingestion';
import type { DragEvent } from "react";
import { StrictMode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { BackendStatus } from "../../shared/desktop";
import type { DirectoryAvailability, ShotCollection, VideoShot } from "../../shared/shots";
import { ClipInspector } from "./ClipInspector";
import { Configuration } from "./Configuration";
import { SaveStatusBanner } from "./SaveStatusBanner";
import { initializeDesktop } from "./desktop";
import { CollectionUpdates } from "./collectionUpdates";
import { MultiClipInspector } from "./MultiClipInspector";
import { orderedShots, useShotSelection } from "./shotSelection";
import { ClipFilterPanel } from './ClipFilterPanel';
import { useClipWorklist } from './clipWorklist';
import { emptyClipFilters } from './clipFilters';
import { MIN_INSPECTOR_WIDTH } from "./ResizableInspector";
import { Diagnostics } from "./Diagnostics";
import { ApplicationIndicator, applicationStatus } from "./ApplicationIndicator";
import { CommitControls } from "./CommitControls";
import { ShotListSelection } from "./ShotListSelection";
import { ExportDialog } from "./SyncButton";
import { useWorkStatus } from "./useWorkStatus";
import { latestTransferFailures, ShotGrid } from "./ShotGrid";
import type { CardActions } from "./ShotGrid";
import { scrollShotIntoView } from "./scrollShotIntoView";
import { ErrorDialog } from "./ErrorDialog";
import { ClipActionDialog } from "./ClipActionDialog";
import { LibraryDeleteDialog } from "./DeleteButton";
import { ReprocessDialog } from "./ReprocessDialog";
import { OrphanCleanupDialog } from "./OrphanCleanupDialog";
import { DirectoryUnavailableDialog } from "./DirectoryUnavailableDialog";
import "./styles.css";

function appClosing(error: unknown) {
    return error instanceof AppError && error.code === 'APP_CLOSING';
}

function App() {
    const [status, setStatus] = useState<BackendStatus>({ state: "starting", message: "Starting backend…" });
    const workStatus = useWorkStatus(status.state === 'connected');
    const [hasDiagnostics, setHasDiagnostics] = useState(false);
    useEffect(() => {
        let version = 0;
        const refresh = () => {
            const current = ++version;
            void window.desktop.getDiagnostics?.().then(entries => {
                if (current === version) setHasDiagnostics(entries.length > 0);
            }).catch(() => undefined);
        };
        const unsubscribe = window.desktop.onDiagnosticsChanged?.(refresh);
        refresh();
        return () => { version++; unsubscribe?.(); };
    }, []);
    const [workspaceLoaded, setWorkspaceLoaded] = useState(false);
    const [tab, setTab] = useState<'import' | 'library'>('import');
    const newestFirst = true;
    const [workControlTarget, setWorkControlTarget] = useState<HTMLDivElement | null>(null);
    const [inspectorWidth, setInspectorWidth] = useState(MIN_INSPECTOR_WIDTH);
    const transfers = useMemo(() => latestTransferFailures(workStatus.status.errors), [workStatus.status.errors]);
    const { collection: importCollection, visible: importVisible, receive: setShotCollection, ...importQuery } =
        useClipWorklist<ShotCollection>({ revision: 0, shots: [], scans: [] }, { mode: 'import', transfers });
    const { collection: libraryCollection, visible: libraryVisible, receive: setLibraryCollection, ...libraryQuery } =
        useClipWorklist<LibraryCollection>({ revision: 0, shots: [], scans: [], libraryPath: null, refreshing: false, warnings: [] }, { mode: 'library', transfers });
    const activeQuery = tab === 'import' ? importQuery : libraryQuery;
    const [libraryStarting, setLibraryStarting] = useState(true);
    const latestLibraryRevision = useRef(-1);
    const shotCollection = tab === 'import' ? importCollection : libraryCollection;
    const latestShotRevision = useRef(-1);
    const visibleCollection = tab === 'import' ? importVisible : libraryVisible;
    const importSelection = useShotSelection(importCollection.shots, importVisible.shots);
    const librarySelection = useShotSelection(libraryCollection.shots, libraryVisible.shots);
    const selection = tab === 'import' ? importSelection : librarySelection;
    const selectedIds = new Set(selection.editingIds);
    const selectedShots = visibleCollection.shots.filter((shot) => selectedIds.has(shot.id));
    const inspectedShot = selectedShots.length === 1 ? selectedShots[0] : undefined;
    const displayedShots = orderedShots(visibleCollection.shots, newestFirst);
    const selectableShots = displayedShots
        .filter((shot) => shot.editable);
    const navigationKey = JSON.stringify({ orderedIds: displayedShots.map((shot) => shot.id), selectableIds: selectableShots.map((shot) => shot.id) });
    const keyboardNavigation = useRef(false);

    const clearEditingSelection = useCallback(() => {
        keyboardNavigation.current = false;
        selection.dispatch({ type: "clear" });
        const focused = document.activeElement;
        if (focused instanceof HTMLElement && focused.closest("[data-shot-card], #clip-inspector")) focused.blur();
    }, [selection.dispatch]);

    function selectShot(id: string, modifiers: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) {
        keyboardNavigation.current = false;
        if (!modifiers.ctrlKey && !modifiers.metaKey && !modifiers.shiftKey && selectedShots.length === 1 && selectedShots[0].id === id) {
            clearEditingSelection();
            return;
        }
        selection.dispatch({ type: "select", id, orderedIds: displayedShots.map((shot) => shot.id),
            additive: modifiers.ctrlKey || modifiers.metaKey, range: modifiers.shiftKey });
    }

    useEffect(() => {
        const blockTab = (event: KeyboardEvent) => {
            if (event.key !== "Tab") return;
            if (event.target instanceof Element && event.target.closest('[data-tag-input]')) return;
            event.preventDefault();
            event.stopPropagation();
        };
        const escape = (event: KeyboardEvent) => {
            if (event.key !== "Escape" || event.defaultPrevented || document.querySelector('[aria-modal="true"], dialog[open]')) return;
            if (event.target instanceof Element && event.target.closest('textarea, select, input:not([type="checkbox"]):not([type="range"]), [contenteditable="true"]')) return;
            clearEditingSelection();
        };
        window.addEventListener("keydown", blockTab, true);
        window.addEventListener("keydown", escape);
        return () => {
            window.removeEventListener("keydown", blockTab, true);
            window.removeEventListener("keydown", escape);
        };
    }, [clearEditingSelection]);

    useEffect(() => {
        const navigate = (event: KeyboardEvent) => {
            if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key) || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !selection.editingIds.length) return;
            if (document.querySelector('[aria-modal="true"], dialog[open]')) return;
            if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable], video, audio, .preview-player, [role="separator"], [role="slider"], [role="tab"]')) return;
            event.preventDefault();
            keyboardNavigation.current = true;
            const navigation: { orderedIds: string[]; selectableIds: string[] } = JSON.parse(navigationKey);
            const vertical = event.key === "ArrowUp" || event.key === "ArrowDown";
            const layout = vertical ? navigation.orderedIds.flatMap((id) => {
                const card = document.getElementById(`shot-${id}`);
                if (!card) return [];
                const rect = card.getBoundingClientRect();
                return [{ id, x: rect.left + rect.width / 2, y: rect.top }];
            }) : undefined;
            selection.dispatch({ type: "navigate", direction: event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1, ...navigation, layout });
        };
        window.addEventListener("keydown", navigate);
        return () => window.removeEventListener("keydown", navigate);
    }, [selection.dispatch, selection.editingIds.length, navigationKey]);

    useEffect(() => {
        if (!keyboardNavigation.current) return;
        keyboardNavigation.current = false;
        if (selection.editingIds.length !== 1) return;
        const card = document.getElementById(`shot-${selection.editingIds[0]}`);
        if (card) scrollShotIntoView(card);
        card?.focus({ preventScroll: true });
    }, [selection.editingIds]);

    const [addingClips, setAddingClips] = useState(false);
    const [workspaceError, setWorkspaceError] = useState<string | null>(null);
    const [communicationError, setCommunicationError] = useState(false);
    const [deleteTargets, setDeleteTargets] = useState<VideoShot[] | null>(null);
    const [reprocessIds, setReprocessIds] = useState<string[] | null>(null);
    const reprocessEnabled = tab === 'library' && selectedShots.length > 0 && !reprocessIds &&
        selectedShots.every(shot => shot.available && shot.editable && !shot.pendingProxy &&
            shot.proxyState !== 'encoding' && shot.analysisTasks?.shot !== 'processing');
    useEffect(() => {
        void window.desktop.setReprocessEnabled(reprocessEnabled).catch(error => setWorkspaceError(errorMessage(error, 'Could not update the Advanced menu.')));
    }, [reprocessEnabled]);
    useEffect(() => window.desktop.onReprocessRequested(() => {
        if (reprocessEnabled && !document.querySelector('dialog[open]')) setReprocessIds(selectedShots.map(shot => shot.id));
    }), [reprocessEnabled, selectedShots]);
    const [agentContextShots, setAgentContextShots] = useState<VideoShot[] | null>(null);
    const [orphanCleanupOpen, setOrphanCleanupOpen] = useState(false);
    useEffect(() => window.desktop.onOrphanCleanupRequested(() => setOrphanCleanupOpen(true)), []);
    const [clipAction, setClipAction] = useState<{ kind: 'eject' | StopScope; shots: VideoShot[] } | null>(null);
    // Advanced → Select by Shot List and Export Agent Context act on the Library tab, so they wait while its dialogs are open.
    const libraryMenuAvailable = tab === 'library' && status.state === 'connected' &&
        !agentContextShots && !deleteTargets && !reprocessIds && !orphanCleanupOpen && !clipAction;
    // Export Agent Context opens the Export dialog for the selected Library shots, writing only the agent files.
    const agentContextEnabled = libraryMenuAvailable && selectedShots.length > 0;
    useEffect(() => {
        void window.desktop.setAgentContextExportEnabled(agentContextEnabled).catch(error => setWorkspaceError(errorMessage(error, 'Could not update the Advanced menu.')));
    }, [agentContextEnabled]);
    useEffect(() => window.desktop.onAgentContextExportRequested(() => {
        if (agentContextEnabled && !document.querySelector('dialog[open]')) setAgentContextShots([...selectedShots]);
    }), [agentContextEnabled, selectedShots]);
    const [clipActionError, setClipActionError] = useState<string | null>(null);
    const [clipActionBusy, setClipActionBusy] = useState(false);
    const clipActionMutation = useRef(false);
    const [unavailableDirectories, setUnavailableDirectories] = useState<DirectoryAvailability[]>([]);
    const notifiedUnavailable = useRef(new Set<string>());
    const [draggingClips, setDraggingClips] = useState(false);
    const dragDepth = useRef(0);
    const workspaceMutation = useRef(false);
    const workspaceStatus = applicationStatus(status, communicationError);
    const canAcceptDroppedClips = workspaceLoaded && !addingClips && !clipActionBusy && status.state === "connected"
        && !!status.application && workspaceStatus.level !== "error";
    const canAddClips = tab === "import" && canAcceptDroppedClips;

    function receiveShots(collection: ShotCollection) {
        if (collection.revision < latestShotRevision.current) return;
        latestShotRevision.current = collection.revision;
        setShotCollection(collection);
    }

    function receiveLibrary(collection: ShotCollection) {
        if (collection.revision < latestLibraryRevision.current) return;
        latestLibraryRevision.current = collection.revision;
        setLibraryCollection(collection as LibraryCollection);
    }
    const receiveView = tab === 'library' ? receiveLibrary : receiveShots;

    // The ! menu on a failed card.
    const importCardActions: CardActions = {
        showInLog: id => void window.desktop.openDiagnostics(id).catch(error => setWorkspaceError(errorMessage(error, 'Could not open diagnostics.'))),
        dismissFailure: eventId => void window.desktop.dismissIngestError(eventId).catch(error => setWorkspaceError(errorMessage(error, 'Could not dismiss the failure.'))),
    };
    const libraryCardActions: CardActions = {
        ...importCardActions,
        retryProcessing: id => void window.desktop.retryProcessing([id]).then(collection => {
            receiveLibrary(collection);
            if (collection.error) setWorkspaceError(collection.error);
        }).catch(error => setWorkspaceError(errorMessage(error, 'Could not retry processing.'))),
    };

    // A shot named in Session diagnostics: show its tab, make sure no filter hides it, then select it.
    const [revealing, setRevealing] = useState<{ id: string; tab: 'import' | 'library' } | null>(null);
    const revealContext = useRef({ importCollection, libraryCollection, tab });
    revealContext.current = { importCollection, libraryCollection, tab };
    useEffect(() => window.desktop.onRevealShot?.(id => {
        const { importCollection: imported, libraryCollection: library, tab: current } = revealContext.current;
        const inLibrary = library.shots.some(shot => shot.id === id), inImport = imported.shots.some(shot => shot.id === id);
        if (!inLibrary && !inImport) return;
        const target = current === 'library' ? (inLibrary ? 'library' : 'import') : (inImport ? 'import' : 'library');
        setTab(target); setRevealing({ id, tab: target });
    }), []);
    useEffect(() => {
        if (!revealing || tab !== revealing.tab) return;
        const query = tab === 'import' ? importQuery : libraryQuery;
        if (!visibleCollection.shots.some(shot => shot.id === revealing.id)) {
            if (query.filters.search || Object.entries(query.filters).some(([key, value]) => key !== 'search' && (Array.isArray(value) ? value.length : value)))
                query.query(emptyClipFilters());
            else setRevealing(null);
            return;
        }
        selection.dispatch({ type: "select", id: revealing.id, orderedIds: displayedShots.map(shot => shot.id), additive: false, range: false });
        setRevealing(null);
        requestAnimationFrame(() => {
            const card = document.getElementById(`shot-${revealing.id}`);
            if (card) { scrollShotIntoView(card); card.focus({ preventScroll: true }); }
        });
    }, [revealing, tab, visibleCollection]);

    useEffect(() => {
        // Verify the startup catalogue before publishing its rows to the UI.
        // Subsequent tab switches use the subscribed snapshot.
        if (status.state !== 'connected' || !window.desktop.getLibrary) return;
        let disposed = false;
        let initializing = true;
        let latestNotice = -1;
        const receive = (collection: ShotCollection) => { if (!disposed) receiveLibrary(collection); };
        const updates = new CollectionUpdates(() => window.desktop.getLibrary(), receive, () => latestLibraryRevision.current);
        const unsubscribe = window.desktop.onLibraryChanged(change => {
            if (initializing) latestNotice = Math.max(latestNotice, change.revision);
            else updates.notify(change.revision);
        });
        async function refresh() {
            const cached = await window.desktop.getLibrary();
            if (disposed) return;
            try {
                receive(cached.libraryPath ? await window.desktop.refreshCatalogue() : cached);
            } catch (error) {
                receive(cached);
                throw error;
            }
        }
        const reportError = (error: unknown) => {
            if (!disposed && !appClosing(error)) setWorkspaceError(errorMessage(error, 'Could not refresh the Library.'));
        };
        const configurationChanged = () => void refresh().catch(reportError);
        window.addEventListener('configuration-changed', configurationChanged);
        void refresh().catch(reportError).finally(() => {
            if (disposed) return;
            initializing = false;
            setLibraryStarting(false);
            updates.notify(latestNotice);
        });
        return () => { disposed = true; updates.dispose(); unsubscribe(); window.removeEventListener('configuration-changed', configurationChanged); };
    }, [status.state]);

    useEffect(() => {
        const updates = new CollectionUpdates(() => window.desktop.getShots(), receiveShots, () => latestShotRevision.current);
        const unsubscribe = window.desktop.onShotsChanged(change => updates.notify(change.revision));
        return () => { unsubscribe(); updates.dispose(); };
    }, []);

    useEffect(() => {
        const missing = (importCollection.directories ?? []).filter(directory => !directory.available && directory.clipIds.length);
        const currentKeys = new Set(missing.map(directory => `${directory.path}:${directory.outage}`));
        for (const key of notifiedUnavailable.current) if (!currentKeys.has(key)) notifiedUnavailable.current.delete(key);
        const additions = missing.filter(directory => !notifiedUnavailable.current.has(`${directory.path}:${directory.outage}`));
        additions.forEach(directory => notifiedUnavailable.current.add(`${directory.path}:${directory.outage}`));
        setUnavailableDirectories(current => [
            ...current.flatMap(directory => missing.find(item => item.path === directory.path && item.outage === directory.outage) ?? []),
            ...additions,
        ]);
    }, [importCollection.directories]);

    async function addClips(droppedFiles?: File[], droppedFromLibrary = false) {
        if (workspaceMutation.current) return;
        if (!(droppedFromLibrary ? canAcceptDroppedClips : canAddClips)) {
            setWorkspaceError(workspaceStatus.level === "error" ? `${workspaceStatus.message}. Resolve this issue before adding shots.` : "Please wait for the application status check before adding shots.");
            return;
        }
        workspaceMutation.current = true; setAddingClips(true); setWorkspaceError(null);
        try {
            if (droppedFiles) {
                const errors: string[] = [];
                for (const file of droppedFiles) {
                    try { await window.desktop.addDroppedClips(file); }
                    catch (error) { errors.push(errorMessage(error, "Drop supported video files, readable folders, or card roots.")); }
                }
                if (errors.length) setWorkspaceError(`${errors.length} dropped item${errors.length === 1 ? " could" : "s could"} not be added. ${[...new Set(errors)].join(" ")}`);
            } else await window.desktop.chooseClips();
            receiveShots(await window.desktop.getShots());
        } catch (error) { setWorkspaceError(errorMessage(error, "Could not add shots. Check that the file or folder is connected and readable.")); }
        finally { setAddingClips(false); workspaceMutation.current = false; }
    }

    function requestEject(ids: string[]) {
        if (clipActionMutation.current) return;
        const selected = new Set(ids);
        const targets = importCollection.shots.filter(shot => selected.has(shot.id));
        if (!targets.length) return;
        if (targets.some(hasPendingCommit)) {
            setWorkspaceError("Stop queued or active work before ejecting the selected shots.");
            return;
        }
        setClipActionError(null);
        setClipAction({ kind: 'eject', shots: targets });
    }

    function requestStop() {
        if (clipActionMutation.current) return;
        const kind = tab === 'library' ? 'library' : 'commit';
        const shots = selectedShots.filter(shot => canStopClip(shot, kind));
        if (!shots.length) return;
        setClipActionError(null);
        setClipAction({ kind: kind === 'library' && shots.every(shot => shot.workKind === 'sync') ? 'sync' : kind, shots });
    }

    async function confirmClipAction() {
        if (clipActionMutation.current || !clipAction) return;
        clipActionMutation.current = true;
        setClipActionError(null);
        setClipActionBusy(true);
        const { kind, shots } = clipAction;
        try {
            const ids = shots.map(shot => shot.id);
            const collection = kind === 'eject' ? await window.desktop.ejectClips(ids) : await window.desktop.cancelClips(ids, kind,
                kind === 'library' ? shots.filter(shot => shot.workKind !== 'sync').map(shot => shot.id) : undefined);
            if (kind === 'sync' || kind === 'library') receiveLibrary(collection);
            else receiveShots(collection);
            setClipAction(null);
        } catch (error) {
            setClipActionError(errorMessage(error, kind === 'eject' ? "Could not eject the selected shots."
                : kind === 'library' ? "Could not stop the selected Library work." : kind === 'sync' ? "Could not stop the selected exports." : "Could not stop the selected commits."));
        } finally { setClipActionBusy(false); clipActionMutation.current = false; }
    }

    function dragEnter(event: DragEvent<HTMLElement>) {
        event.preventDefault();
        if (!event.dataTransfer.types.includes("Files")) return;
        dragDepth.current += 1;
        setDraggingClips(true);
    }

    function dragLeave(event: DragEvent<HTMLElement>) {
        event.preventDefault();
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (!dragDepth.current) setDraggingClips(false);
    }

    function dropClips(event: DragEvent<HTMLElement>) {
        event.preventDefault();
        dragDepth.current = 0;
        setDraggingClips(false);
        const files = Array.from(event.dataTransfer.files);
        if (files.length) {
            const droppedOnLibrary = tab === 'library';
            if (droppedOnLibrary) setTab('import');
            void addClips(files, droppedOnLibrary);
        }
    }

    useEffect(() => {
        const preventNavigation = (event: globalThis.DragEvent) => event.preventDefault();
        window.addEventListener("dragover", preventNavigation);
        window.addEventListener("drop", preventNavigation);
        return () => {
            window.removeEventListener("dragover", preventNavigation);
            window.removeEventListener("drop", preventNavigation);
        };
    }, []);

    useEffect(() => {
        let disposed = false;
        let timer: ReturnType<typeof setTimeout>;
        let running = false;
        let again = false;
        let configurationVersion = 0;
        async function refresh() {
            if (disposed) return;
            if (running) { again = true; return; }
            clearTimeout(timer); running = true;
            const version = configurationVersion;
            let nextDelay = 5000;
            try {
                const nextStatus = await window.desktop.getBackendStatus();
                if (nextStatus.state === "starting") nextDelay = 250;
                if (!disposed && version === configurationVersion) setStatus(nextStatus);
                if (nextStatus.state === "connected" && !workspaceMutation.current) {
                    try {
                        const currentShots = await window.desktop.getShots();
                        if (!disposed) {
                            setCommunicationError(false);
                            receiveShots(currentShots);
                            setWorkspaceLoaded(true);
                        }
                    } catch (error) {
                        if (appClosing(error)) throw error;
                        if (!disposed) setCommunicationError(true);
                    }
                }
            } catch (error) {
                if (!disposed && !appClosing(error)) setStatus({ state: "unavailable", message: "Desktop connection unavailable." });
            }
            running = false;
            if (!disposed) timer = setTimeout(refresh, again ? 0 : nextDelay);
            again = false;
        }
        const configurationChanged = () => {
            configurationVersion++;
            setStatus(current => current.state === "connected" ? { ...current, application: { level: "warning", message: "Checking Status" } } : current);
            void refresh();
        };
        window.addEventListener("configuration-changed", configurationChanged);
        void refresh();
        return () => {
            window.removeEventListener("configuration-changed", configurationChanged);
            disposed = true;
            clearTimeout(timer);
        };
    }, []);

    return (
        <ClipViewProvider mode={tab}><div className="flex h-screen flex-col bg-[#111318] text-sm text-zinc-200">
            <SaveStatusBanner />
            <header className="grid grid-cols-[1fr_auto_1fr] items-center gap-6 border-b border-white/8 px-6 py-4">
                <h1 className="font-semibold tracking-tight">Shot Manager</h1>
                <nav aria-label="Workspace" className="flex gap-1 rounded-lg bg-white/4 p-1">
                    {(['import', 'library'] as const).map(view => <button key={view} type="button"
                        aria-current={tab === view ? 'page' : undefined} onClick={() => setTab(view)}
                        className={`rounded-md px-5 py-1.5 ${tab === view ? 'bg-white/10' : 'text-zinc-400 hover:text-zinc-200'}`}>
                        {view === 'import' ? 'Import' : 'Library'}
                    </button>)}
                </nav>
                <Configuration workControlRef={setWorkControlTarget} />
            </header>
            <main className="flex min-h-0 flex-1">
                <aside className="w-60 shrink-0 overflow-y-auto border-r border-white/8 bg-white/1.5 p-3">
                    <ClipFilterPanel key={tab} shots={activeQuery.facetShots} filters={activeQuery.filters}
                        onChange={activeQuery.query} onReapply={() => activeQuery.query()} canReapply={activeQuery.canReapply}
                        statusContext={{ mode: tab, transfers }} />
                </aside>
                <section
                    aria-label="Shot cards"
                    data-shot-scroll
                    onClick={(event) => {
                        if (!(event.target instanceof Element) || event.defaultPrevented) return;
                        if (event.target.closest("[data-shot-card], button, input, label, select, textarea, a, [role='button']")) return;
                        clearEditingSelection();
                    }}
                    onDragEnter={dragEnter}
                    onDragLeave={dragLeave}
                    onDragOver={(event) => {
                        event.preventDefault();
                        event.dataTransfer.dropEffect = canAcceptDroppedClips ? "copy" : "none";
                    }}
                    onDrop={dropClips}
                    className={`relative flex min-w-0 flex-1 items-center justify-center overflow-y-auto text-center transition ${draggingClips ? "bg-blue-400/5 outline-2 -outline-offset-4 outline-dashed outline-blue-400/50" : ""}`}
                >
                    {tab === 'library' && libraryStarting && status.state !== 'unavailable' ? (
                        <h2 role="status" className="text-xl font-medium tracking-tight">Refreshing Library…</h2>
                    ) : tab === 'library' ? (
                        <div className={`w-full ${libraryCollection.shots.length ? 'self-start' : 'self-stretch flex flex-col'}`} aria-busy={libraryCollection.refreshing}>
                            {libraryCollection.refreshing && <p role="status" className="sr-only">Refreshing Library…</p>}
                            {libraryCollection.shots.length ? <ShotGrid failures={workStatus.status.errors} actions={libraryCardActions} key="library-grid" collection={visibleCollection} newestFirst={newestFirst}
                                selectedShotIds={selection.editingIds} onSelect={selectShot} /> : <div className="flex flex-1 items-center justify-center">
                                <div className="max-w-md p-10">
                                    <h2 className="text-xl font-medium tracking-tight">{!libraryCollection.libraryPath ? 'Library Not Configured' : libraryCollection.refreshing ? 'Refreshing Library…' : libraryCollection.error ? 'Library Unavailable' : 'Library Empty'}</h2>
                                </div>
                            </div>}
                        </div>
                    ) : draggingClips ? (
                        <p className="pointer-events-none text-sm text-blue-300">
                            {canAcceptDroppedClips ? "Drop videos, folders, or a card root to add shots" : "Adding shots is unavailable"}
                        </p>
                    ) : shotCollection.shots.length || shotCollection.scans.some(scan => scan.state === 'queued' || scan.state === 'scanning' || scan.error || scan.warnings.length) ? (
                        <ShotGrid
                            key="import-grid" collection={visibleCollection}
                            failures={workStatus.status.errors} actions={importCardActions}
                            newestFirst={newestFirst}
                            selectedShotIds={selection.editingIds}
                            onSelect={selectShot}
                        />
                    ) : (
                        <div className="max-w-md p-10">
                            <button
                                onClick={() => void addClips()}
                                disabled={!canAddClips}
                                aria-label="Add shots"
                                title="Add shots"
                                className="mx-auto mb-6 grid size-14 place-items-center rounded-2xl border border-blue-500 bg-blue-500 text-2xl text-white transition enabled:hover:border-blue-400 enabled:hover:bg-blue-400 focus-visible:outline-2 focus-visible:outline-blue-400 disabled:opacity-40"
                            >
                                ＋
                            </button>
                            <h2 className="text-xl font-medium tracking-tight">{workspaceStatus.level === "ready" ? "Add shots to begin" : workspaceStatus.message}</h2>
                        </div>
                    )}
                </section>
                    {selectedShots.length > 1 ? <MultiClipInspector key={tab}
                        onOrganizationUpdated={receiveView}
                        onDelete={() => setDeleteTargets([...selectedShots])}
                        onEject={() => requestEject(selectedShots.map(shot => shot.id))} onStop={requestStop} clipActionBusy={clipActionBusy}
                        shots={orderedShots(selectedShots, newestFirst)}
                        width={inspectorWidth} onResize={setInspectorWidth}
                    /> : <ClipInspector
                        suspendPreview={!!reprocessIds}
                        onOrganizationUpdated={receiveView}
                        onDelete={() => setDeleteTargets([...selectedShots])}
                        onEject={() => requestEject(selectedShots.map(shot => shot.id))} onStop={requestStop} clipActionBusy={clipActionBusy}
                        key={`${tab}:${inspectedShot?.id ?? "empty"}`}
                        shot={inspectedShot}
                        width={inspectorWidth}
                        onResize={setInspectorWidth}
                    />}
            </main>
            {deleteTargets && <LibraryDeleteDialog shots={deleteTargets} onClose={() => setDeleteTargets(null)} />}
            {reprocessIds && <ReprocessDialog ids={reprocessIds} onClose={() => setReprocessIds(null)} />}
            {orphanCleanupOpen && <OrphanCleanupDialog onClose={() => setOrphanCleanupOpen(false)} />}
            {agentContextShots && <ExportDialog shots={agentContextShots} contents="context" onClose={() => setAgentContextShots(null)} />}
            <ShotListSelection shots={libraryCollection.shots} visibleIds={libraryVisible.shots.map(shot => shot.id)}
                enabled={libraryMenuAvailable && libraryCollection.shots.length > 0}
                onSelect={ids => { keyboardNavigation.current = false; librarySelection.dispatch({ type: 'replace', ids, orderedIds: orderedShots(libraryVisible.shots, newestFirst).map(shot => shot.id) }); }} />
            {clipAction && <ClipActionDialog key={clipAction.kind} action={clipAction.kind} shots={clipAction.shots} busy={clipActionBusy} error={clipActionError}
                onCancel={() => { if (!clipActionBusy) setClipAction(null); }}
                onConfirm={() => void confirmClipAction()} />}
            {!clipAction && workspaceError && <ErrorDialog title="Workspace error" message={workspaceError} onDismiss={() => setWorkspaceError(null)} />}
            {!clipAction && !workspaceError && tab === 'import' && unavailableDirectories.length > 0 && <DirectoryUnavailableDialog
                directories={unavailableDirectories} onDismiss={() => setUnavailableDirectories([])}
                onEject={ids => { setUnavailableDirectories([]); requestEject(ids); }} />}
            <footer className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-5 border-t border-white/8 px-5 py-2.5 text-xs text-zinc-500">
                <div className="col-start-1 row-start-1 flex min-w-0 items-center gap-2">
                    <button aria-label="Session diagnostics" title="Session diagnostics" onClick={() => {
                        void window.desktop.openDiagnostics().catch(error => setWorkspaceError(errorMessage(error, 'Could not open diagnostics.')));
                    }} className={`grid size-7 shrink-0 place-items-center rounded hover:bg-white/8 ${hasDiagnostics ? 'text-amber-400' : 'text-zinc-400'}`}>
                        <svg className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><rect x="2.5" y="4" width="19" height="16" rx="3"/><path d="m6 9 3 3-3 3m6 0h5"/></svg>
                    </button>
                    <ApplicationIndicator application={workspaceStatus} library={libraryCollection} />
                </div>
                <CommitControls key={tab} workControlTarget={workControlTarget} status={workStatus.status} receiveStatus={workStatus.receiveStatus} selectedShotIds={selectedShots.map(shot => shot.id)} shots={visibleCollection.shots} catalogueRefreshing={tab === 'library' && (libraryStarting || libraryCollection.refreshing)} connected={status.state === 'connected'} onRefresh={async () => receiveView(await (tab === 'library' ? window.desktop.getLibrary() : window.desktop.getShots()))} />
            </footer>
        </div></ClipViewProvider>
    );
}

initializeDesktop();
const root = createRoot(document.getElementById("root")!);
if (window.location.hash.split('?')[0] === '#diagnostics') {
    document.title = 'Session diagnostics';
    root.render(<Diagnostics />);
} else {
    const render = () => root.render(<StrictMode><App /></StrictMode>);
    if (window.desktop.resumeLibraryPolling) void window.desktop.resumeLibraryPolling().then(render, render);
    else render();
}
