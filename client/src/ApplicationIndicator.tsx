import type { ApplicationStatus, BackendStatus } from '../../shared/desktop';
import type { LibraryCollection } from '../../shared/library';

export function applicationStatus(backend: BackendStatus, communicationError: boolean): ApplicationStatus {
    return backend.state !== 'connected'
        ? { level: backend.state === 'unavailable' ? 'error' : 'warning', message: backend.state === 'unavailable' ? 'Backend Unavailable' : 'Starting…', detail: backend.message }
        : communicationError
            ? { level: 'error', message: 'Communication Error', detail: 'Could not refresh sources or shots. The app will retry shortly.' }
            : backend.application ?? { level: 'warning', message: 'Checking Status' };
}

export function ApplicationIndicator({ application, library }: { application: ApplicationStatus; library: LibraryCollection }) {
    const count = application.level === 'ready' && !library.error
        ? library.shots.filter(shot => shot.mediaReadiness?.state === 'unavailable').length : 0;
    const status: ApplicationStatus = count ? {
        level: 'warning',
        message: count === 1 ? '1 shot needs attention' : `${count} shots need attention`,
        detail: 'Open the Library and hover over a red card’s readiness indicator for details.',
    } : application;
    const dotColor = status.level === 'ready' ? 'bg-emerald-400'
        : count > 0 || status.level === 'error' ? 'bg-red-400' : 'bg-amber-400';
    return <div role="status" aria-live="polite" aria-atomic="true" aria-label="Application status" data-application-level={status.level}
        title={status.detail ?? status.message} className="col-start-1 row-start-1 flex min-w-0 items-center gap-2">
        <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${dotColor}`} />
        <span className={count > 0 ? 'truncate text-red-400' : 'truncate'}>{status.message}</span>
    </div>;
}
