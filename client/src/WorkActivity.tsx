import type { IngestStatus, WorkerSetupInstructions, WorkQueue } from '../../shared/ingestion';
import { useState } from 'react';
import { errorMessage } from '../../shared/errors';
import { createPortal } from 'react-dom';
import { WorkerSetupDialog } from './WorkerSetupDialog';

const controlStyle = 'relative grid size-8 shrink-0 place-items-center rounded-md text-zinc-400 transition focus-visible:outline-2 focus-visible:outline-blue-400 disabled:cursor-not-allowed disabled:opacity-40';

function RefreshIcon({ spinning = false }: { spinning?: boolean }) {
    return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"
        className={`size-5 ${spinning ? 'motion-safe:animate-spin' : ''}`}>
        <path d="M3 11a9 9 0 0 1 15.36-6.36L21 7M21 3v4h-4M21 13a9 9 0 0 1-15.36 6.36L3 17M7 17H3v4" />
    </svg>;
}

export function WorkActivity({ status, receiveStatus, disabled, checking, onRefresh, onQueueControl, busyQueues, controlTarget, onError }: {
    status: IngestStatus; receiveStatus: (status: IngestStatus) => void; disabled: boolean; checking: boolean; onRefresh: () => void;
    onQueueControl: (queue: WorkQueue, pause: boolean) => void;
    onError: (message: string) => void;
    busyQueues: ReadonlySet<WorkQueue>;
    controlTarget: HTMLDivElement | null;
}) {
    const [requested, setRequested] = useState<boolean>();
    const [setup, setSetup] = useState<WorkerSetupInstructions>();
    const worker = requested ?? status.work?.workerEnabled;
    const saving = requested !== undefined;
    async function toggleWorker() {
        if (worker === undefined || saving) return;
        setRequested(!worker);
        try {
            const result = await window.desktop.saveConfigurationLocations({ workerMode: !worker });
            if (result.workerSetup) setSetup(result.workerSetup);
            receiveStatus(await window.desktop.getIngestStatus());
            if (result.warning) onError(result.warning);
        } catch (error) {
            onError(errorMessage(error, 'Could not change Worker Mode.'));
        } finally { setRequested(undefined); }
    }
    const proxies = status.work?.libraryProcessingCount ?? status.tasks?.proxiesRemaining ?? 0;
    const commits = (status.tasks?.transfersRemaining ?? 0) + (status.metadataPending ?? 0);
    const exports = status.tasks?.syncsRemaining ?? 0;
    const processing = status.work?.current;
    const shotProgress = processing && {
        id: processing.id,
        percent: (processing.kind === 'analysis' ? 50 : 0) + Math.floor(Math.max(0, Math.min(100, processing.percent)) / 2),
    };
    const queues = [
        { queue: 'proxy', kind: 'proxy', label: 'Processing', progressLabel: 'Processing progress', count: proxies,
            current: shotProgress, paused: status.work?.paused || status.pausedQueues?.proxy,
            working: status.work?.encoding, color: 'bg-progress-processing' },
        { queue: 'sync', kind: 'export', label: 'Exports', progressLabel: 'Export progress', count: exports,
            current: status.exportCurrent, paused: status.pausedQueues?.sync, working: !!status.exportCurrent, color: 'bg-progress-export' },
        { queue: 'commit', kind: 'commit', label: 'Commits', progressLabel: 'Commit progress', count: commits,
            current: status.current, paused: status.pausedQueues?.commit, working: !!status.current || status.metadataActive, color: 'bg-progress-commit' },
    ] as const;
    const summary = `${proxies} ${proxies === 1 ? 'processing job' : 'processing jobs'}, ${exports} ${exports === 1 ? 'export' : 'exports'}, ${commits} ${commits === 1 ? 'commit' : 'commits'}`;
    return <div data-work-progress data-work-active={queues.some(queue => queue.working)} data-ingest-progress={status.active ? '' : undefined}
        role="status" aria-label={summary} className="col-start-2 row-start-1 text-xs tabular-nums">
        <div className="grid w-[min(560px,46vw)] grid-cols-3 gap-6">
            {queues.map(({ queue, kind, label, progressLabel, count, current, paused, working, color }) => {
                const canStop = queue === 'proxy'
                    ? worker && (working || (status.work?.queued ?? 0) > 0)
                    : working || count > 0;
                const stop = !paused && canStop;
                const spinning = stop && working;
                const action = stop ? `Stop ${label}` : paused ? `Resume ${label}` : `Refresh ${label}`;
                const percent = Math.floor(Math.max(0, Math.min(100, current?.percent ?? 0)));
                // The step the current job is on, such as reading frame images during an Export.
                const detail = working && !paused && current && 'detail' in current ? current.detail : undefined;
                return <div key={queue} data-work-kind={kind} data-active={count > 0} data-paused={!!paused} className="flex min-w-0 items-center gap-2">
                    {queue === 'proxy' && <button type="button" role="switch" aria-label="Worker Mode" aria-checked={worker === true} aria-busy={saving}
                        title={worker ? 'Turn Worker Mode off' : 'Turn Worker Mode on'} disabled={disabled || worker === undefined || saving}
                        onClick={() => void toggleWorker()}
                        className="group grid h-8 w-9 shrink-0 place-items-center rounded-md enabled:hover:bg-white/8 focus-visible:outline-2 focus-visible:outline-blue-400 disabled:aria-[busy=false]:opacity-40">
                        <span aria-hidden="true" className="flex h-5 w-9 items-center rounded-full bg-zinc-600 p-0.5 transition-colors group-enabled:group-hover:ring-1 group-enabled:group-hover:ring-zinc-300 group-aria-checked:bg-blue-500">
                            <span className="size-4 rounded-full bg-white shadow-sm motion-safe:transition-transform group-aria-checked:translate-x-4" />
                        </span>
                    </button>}
                    <button type="button" aria-label={action} title={action} aria-busy={busyQueues.has(queue)}
                        disabled={disabled || queue === 'proxy' && saving || status.stopping || busyQueues.has(queue) || (!stop && !paused && (queue !== 'proxy' || !status.libraryPath))}
                        onClick={() => onQueueControl(queue, !!stop)}
                        className={`group/queue ${controlStyle} ${stop ? 'enabled:hover:bg-red-500/10 enabled:hover:text-red-400' : 'enabled:hover:bg-white/8 enabled:hover:text-zinc-100'}`}>
                        {spinning && <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"
                            className="size-5 motion-safe:animate-spin group-enabled/queue:group-hover/queue:opacity-0 group-focus-visible/queue:opacity-0">
                            <circle cx="12" cy="12" r="8" opacity=".25" /><path d="M12 4a8 8 0 0 1 8 8" />
                        </svg>}
                        {stop ? <svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor"
                            className={`absolute size-5 ${spinning ? 'opacity-0 group-enabled/queue:group-hover/queue:opacity-100 group-focus-visible/queue:opacity-100' : ''}`}>
                            <rect x="6" y="6" width="12" height="12" rx="1" />
                        </svg> : <RefreshIcon />}
                    </button>
                    <div className="min-w-0 flex-1">
                        <div className="mb-1 flex items-center gap-2">
                            <span className={`text-[11px] ${count > 0 ? 'text-zinc-200' : 'text-zinc-600'}`}>{label}</span>
                            <span className={`font-medium ${count > 0 ? 'text-white' : 'text-zinc-600'}`}>{count}</span>
                            {detail && <span data-work-detail title={detail} className="min-w-0 truncate text-[11px] text-zinc-400">{detail}</span>}
                        </div>
                        <div role="progressbar" aria-label={progressLabel} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}
                            aria-valuetext={paused ? 'Paused' : working ? (detail ? `${percent}%, ${detail}` : `${percent}%`) : count > 0 ? 'Waiting' : 'Idle'}
                            className="h-1.5 overflow-hidden rounded-full bg-white/8">
                            <div key={current?.id ?? 'idle'} className={`h-full rounded-full motion-safe:transition-[width] ${color}`} style={{ width: `${percent}%` }} />
                        </div>
                    </div>
                </div>;
            })}
        </div>
        {setup && createPortal(<WorkerSetupDialog {...setup} onClose={() => setSetup(undefined)} />, document.body)}
        {controlTarget && createPortal(<button type="button" aria-label="Refresh Library" title="Refresh Library"
            aria-busy={checking} disabled={disabled || !status.libraryPath || checking}
            onClick={onRefresh} className={`${controlStyle} enabled:hover:bg-white/8 enabled:hover:text-zinc-100`}>
            <RefreshIcon spinning={checking} />
        </button>, controlTarget)}
    </div>;
}
