import { RetryProcessingButton } from './RetryProcessingButton';
import { useClipView } from "./ClipViewContext";
import { canStopClip, hasPendingCommit } from "./clipState";
import { AttributeFields } from "./AttributeFields";
import { EjectButton, StopClipButton } from "./EjectButton";
import { DeleteButton } from './DeleteButton';
import { inspectorButton } from './buttonStyles';
import { ThumbnailIcon } from './ThumbnailIcon';
import { ResizableInspector } from "./ResizableInspector";
import type { ShotCollection, VideoShot } from "../../shared/shots";

export function MultiClipInspector({ shots, onEject, onStop, onDelete, clipActionBusy, width, onResize, onOrganizationUpdated }: {
    shots: VideoShot[]; onEject: () => void; onStop: () => void; onDelete: () => void; clipActionBusy: boolean; width: number; onResize: (width: number) => void;
    onOrganizationUpdated: (collection: ShotCollection) => void;
}) {
    const { mode } = useClipView();
    const count = shots.length;
    const stopKind = mode === 'library' ? 'library' : 'commit';
    const stopCount = shots.filter(shot => canStopClip(shot, stopKind)).length;
    // Per-selection state (typed text, save errors) starts fresh when the selection changes, as in the single-shot inspector.
    // Saves already sent keep the shots they were sent for.
    const selectionKey = shots.map(shot => shot.id).sort().join(',');
    return <ResizableInspector width={width} onResize={onResize}>
        <div className="multi-clip-inspector flex h-full min-h-0 flex-col">
        <header className="inspector-heading mb-3 flex shrink-0 items-start justify-between gap-3">
            <div className="min-w-0"><h2 className="truncate text-sm font-medium">{count} Selected Shots</h2>
                <p className="mt-1 truncate text-xs text-zinc-500">Shared values · Counts mark differences</p></div>
            <div className="flex shrink-0 items-center gap-2">
                {mode === 'library' && <RetryProcessingButton key={selectionKey} shots={shots} onUpdated={onOrganizationUpdated} />}
                <StopClipButton count={stopCount} busy={clipActionBusy} kind={stopKind} onClick={onStop} />
                <button disabled aria-label="Set current frame as thumbnail" title="Select one shot to set a thumbnail" className={inspectorButton}><ThumbnailIcon /></button>
                {mode === 'import' ?
                    <EjectButton count={count} disabled={clipActionBusy || shots.some(hasPendingCommit)} onClick={onEject} />
                    : <DeleteButton shots={shots} onClick={onDelete} />}
            </div>
        </header>
        <ul data-inspector-preview aria-label="Selected shots" className="shrink-0 overflow-y-auto rounded-lg border border-white/8 bg-black/10 py-1 text-xs text-zinc-400 divide-y divide-white/5">
            {shots.map((shot) => <li key={shot.id} title={shot.filePath ?? shot.relativePath} className="truncate px-3 py-1.5">{shot.filename}</li>)}
        </ul>
        <div role="tablist" aria-label="Shot information" className="mt-3 flex shrink-0 rounded-lg bg-white/4 p-1">
            <button role="tab" aria-selected="true" aria-controls="multi-attributes-panel" id="multi-attributes-tab" className="flex-1 rounded-md bg-white/10 px-3 py-2 text-xs text-zinc-200">Attributes</button>
            <button role="tab" aria-selected="false" disabled title="Select one shot to view its data" className="flex-1 rounded-md px-3 py-2 text-xs text-zinc-600">Data</button>
        </div>
        <section role="tabpanel" id="multi-attributes-panel" aria-labelledby="multi-attributes-tab" className="attribute-panel mt-3 flex flex-1 flex-col">
            <AttributeFields key={selectionKey} shots={shots} onUpdated={onOrganizationUpdated} />
        </section>
        </div>
    </ResizableInspector>;
}
