import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import type { AppConfiguration, ApplicationStatus } from '../shared/desktop';
import { inspectLibrary } from './library';

type Issue = ApplicationStatus & { key: string };
const checking: ApplicationStatus = { level: 'warning', message: 'Checking Status' };
const slowCheckWarningMs = 10_000;

// Availability checks only: never enumerate assets, create directories, or open media.
export class ApplicationMonitor {
    private pending?: { result: Promise<ApplicationStatus>; started: number };
    private lastConfirmed?: ApplicationStatus;
    private generation = 0;
    private reports = new Map<string, { issue: Issue; order: number }>();
    private order = 0;

    constructor(private configuration: () => Promise<AppConfiguration>, private locations: () => { id: string; name: string; path: string; available: boolean; warning?: string }[],
        private workError: () => string | undefined) {}

    invalidate() { this.generation++; this.pending = undefined; this.lastConfirmed = undefined; }

    private summarize(issues: Issue[]): ApplicationStatus {
        const next = new Map<string, { issue: Issue; order: number }>();
        for (const issue of issues) {
            const previous = this.reports.get(issue.key);
            next.set(issue.key, { issue, order: previous && JSON.stringify(previous.issue) === JSON.stringify(issue) ? previous.order : ++this.order });
        }
        this.reports = next;
        const highest = [...next.values()].sort((a, b) =>
            Number(b.issue.level === 'error') - Number(a.issue.level === 'error') || b.order - a.order)[0];
        if (!highest) return { level: 'ready', message: 'Ready' };
        const { key: _key, ...status } = highest.issue;
        return status;
    }

    private async check(generation: number): Promise<ApplicationStatus> {
        const issues: Issue[] = [];
        let configuration: AppConfiguration;
        try { configuration = await this.configuration(); }
        catch (error) {
            issues.push({ key: 'configuration', level: 'error', message: 'Configuration Error', detail: String(error) });
            return generation === this.generation ? this.summarize(issues) : checking;
        }
        const locations = this.locations();
        if (!configuration.libraryPath || !configuration.libraryMount) {
            issues.push({ key: 'configuration', level: 'error', message: 'Library Not Configured', detail: 'Set and save a Library location in Configuration.' });
            return generation === this.generation ? this.summarize(issues) : checking;
        }
        const roots = locations.map(source => source.path);
        try {
            const location = await inspectLibrary(configuration.libraryPath, roots);
            if (location.mount !== configuration.libraryMount) throw new Error('The configured volume is not mounted at its expected location.');
            await access(location.path, constants.R_OK | constants.W_OK | constants.X_OK);
        } catch (error) {
            issues.push({ key: 'library', level: 'error', message: 'Library Unavailable', detail: error instanceof Error ? error.message : String(error) });
        }
        for (const source of locations) if (!source.available) issues.push({ key: `media:${source.id}`, level: 'warning', message: 'Media Unavailable', detail: `${source.name}: ${source.warning ?? source.path}` });
        const error = this.workError();
        if (error) issues.push({ key: 'work', level: 'warning', message: 'Proxy Unavailable', detail: error });
        return generation === this.generation ? this.summarize(issues) : checking;
    }

    async status(): Promise<ApplicationStatus> {
        if (!this.pending) {
            const pending = { started: performance.now(), result: this.check(this.generation) };
            this.pending = pending;
            void pending.result.then(status => {
                if (this.pending === pending) this.lastConfirmed = status;
            }).finally(() => { if (this.pending === pending) this.pending = undefined; }).catch(() => undefined);
        }
        const pending = this.pending;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([pending.result, new Promise<ApplicationStatus>(resolve => {
                timer = setTimeout(() => {
                    if (this.pending !== pending) return resolve(checking);
                    if (performance.now() - pending.started < slowCheckWarningMs) return resolve(this.lastConfirmed ?? checking);
                    resolve({ level: 'warning', message: 'Locations Unverified', detail: 'The location check is still pending after 10 seconds.' });
                }, 1500);
                timer.unref();
            })]);
        } finally { clearTimeout(timer); }
    }
}
