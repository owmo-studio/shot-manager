import type { DiagnosticEntry } from '../shared/desktop'

// Owned by Electron main so renderer reloads and cache resets preserve this session.
export class SessionDiagnostics {
    private entries = new Map<string, DiagnosticEntry>();
    constructor(private changed: () => void) {}
    record(operation: string, message: string, shot?: string) {
        const key = JSON.stringify([operation, shot, message]);
        const previous = this.entries.get(key);
        this.entries.delete(key);
        this.entries.set(key, { operation, shot, message, time: Date.now(), count: (previous?.count ?? 0) + 1 });
        if (this.entries.size > 500) this.entries.delete(this.entries.keys().next().value!);
        this.changed();
    }
    clear() { this.entries.clear(); this.changed(); }
    snapshot() { return [...this.entries.values()]; }
}
