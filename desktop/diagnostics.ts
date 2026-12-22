import type { DiagnosticEntry } from '../shared/desktop'

// Owned by Electron main so renderer reloads and cache resets preserve this session.
export class SessionDiagnostics {
    private entries = new Map<string, DiagnosticEntry>();
    private checks = new Map<string, { issue: string | null; reported: boolean }>();
    constructor(private changed: () => void) {}
    // Polls run again on their own. Confirm a transport failure on the next poll
    // and record it only once until recovery, even if its low-level wording varies.
    check(operation: string, message?: string, transient = false) {
        const previous = this.checks.get(operation);
        if (!message) { this.checks.delete(operation); return; }
        const issue = transient ? null : message;
        if (transient && previous?.issue !== issue) {
            this.checks.set(operation, { issue, reported: false });
            return;
        }
        if (!previous?.reported || previous.issue !== issue) this.record(operation, message);
        this.checks.set(operation, { issue, reported: true });
    }
    record(operation: string, message: string, shot?: string, shotId?: string) {
        const key = JSON.stringify([operation, shotId ?? shot, message]);
        const previous = this.entries.get(key);
        this.entries.delete(key);
        this.entries.set(key, { operation, shot, ...(shotId ? { shotId } : {}), message, time: Date.now(), count: (previous?.count ?? 0) + 1 });
        if (this.entries.size > 500) this.entries.delete(this.entries.keys().next().value!);
        this.changed();
    }
    // Advice that can stop applying. Each shot has at most one entry per operation: repeating it changes nothing,
    // a new message replaces it, and no message removes it.
    note(operation: string, shotId: string, shot: string, message: string | null) {
        const previous = [...this.entries].filter(([, entry]) => entry.operation === operation && entry.shotId === shotId);
        if (message && previous.some(([, entry]) => entry.message === message)) return;
        for (const [key] of previous) this.entries.delete(key);
        if (message) this.record(operation, message, shot, shotId);
        else if (previous.length) this.changed();
    }
    clear() { this.entries.clear(); this.changed(); }
    snapshot() { return [...this.entries.values()]; }
}
