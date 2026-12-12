import { useEffect, useRef, useState } from 'react';
import { secondaryButton } from './buttonStyles';
import type { DiagnosticEntry } from '../../shared/desktop';

const entryKey = (entry: DiagnosticEntry) => JSON.stringify([entry.operation, entry.shotId ?? entry.shot, entry.message]);

export function Diagnostics() {
    const [entries, setEntries] = useState<DiagnosticEntry[]>([]);
    // A card's ! opens the viewer on that shot's latest entry.
    const [focusShot, setFocusShot] = useState(() => new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('shot') ?? '');
    const [focusRevision, setFocusRevision] = useState(0);
    const [copied, setCopied] = useState(false);
    const [error, setError] = useState('');
    const viewer = useRef<HTMLElement>(null);
    const following = useRef(true);
    useEffect(() => {
        let live = true, version = 0;
        const refresh = async () => {
            const request = ++version;
            try {
                const next = await window.desktop.getDiagnostics();
                if (live && request === version) { setEntries(next); setError(''); setCopied(false); }
            } catch { if (live) setError('Could not read session diagnostics.'); }
        };
        const unsubscribe = window.desktop.onDiagnosticsChanged(refresh);
        const unsubscribeFocus = window.desktop.onDiagnosticsFocus(shotId => { setFocusShot(shotId); setFocusRevision(value => value + 1); });
        void refresh();
        return () => { live = false; unsubscribe(); unsubscribeFocus(); };
    }, []);
    const focused = focusShot ? [...entries].reverse().find(entry => entry.shotId === focusShot) : undefined;
    const focusedKey = focused && entryKey(focused);
    useEffect(() => {
        if (focusedKey) {
            following.current = false;
            document.getElementById(`diagnostic-${encodeURIComponent(focusedKey)}`)?.scrollIntoView({ block: 'center' });
            return;
        }
        if (!entries.length) following.current = true;
        if (following.current && viewer.current) viewer.current.scrollTop = viewer.current.scrollHeight;
    }, [entries, focusedKey, focusRevision]);
    async function copy() {
        const text = entries.map(entry => {
            const shot = entry.shot ? ` · ${entry.shot}` : '';
            const count = entry.count > 1 ? ` ×${entry.count}` : '';
            return `${new Date(entry.time).toLocaleString()}  ${entry.operation}${shot}${count}\n${entry.message}`;
        }).join('\n\n');
        try { await navigator.clipboard.writeText(text); setCopied(true); setError(''); }
        catch { setError('Could not copy diagnostics to the clipboard.'); }
    }
    return <div className="flex h-screen flex-col bg-[#111318]">
        <header className="flex justify-end gap-2 border-b border-white/10 px-4 py-2">
            <button type="button" className={secondaryButton} disabled={!entries.length} onClick={() => {
                void window.desktop.clearDiagnostics().catch(() => setError('Could not clear diagnostics.'));
            }}>Clear</button>
            <button type="button" className={secondaryButton} disabled={!entries.length} onClick={() => void copy()}>{copied ? 'Copied' : 'Copy to clipboard'}</button>
        </header>
        <main ref={viewer} aria-label="Session diagnostics" onScroll={event => {
        const el = event.currentTarget;
        following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 20;
    }} className="diagnostics-log min-h-0 flex-1 overflow-auto bg-[#111318] p-4 font-mono text-xs text-zinc-300">
        {error && <p role="alert">{error}</p>}
        {!entries.length && !error && <p className="text-zinc-400">No errors this session.</p>}
        <ol>{entries.map(entry => <li key={entryKey(entry)} id={`diagnostic-${encodeURIComponent(entryKey(entry))}`}
            data-diagnostic-focused={entryKey(entry) === focusedKey || undefined}
            className={`border-b border-white/8 py-2 ${entryKey(entry) === focusedKey ? '-mx-2 rounded bg-white/8 px-2' : ''}`}>
            <time className="mr-3 text-zinc-400">{new Date(entry.time).toLocaleTimeString()}</time>
            <strong className="text-amber-300">{entry.operation}</strong>
            {entry.shot && <> · {entry.shotId
                ? <button type="button" title="Select this shot in the main window" aria-label={`Show ${entry.shot} in the main window`}
                    onClick={() => void window.desktop.revealShot(entry.shotId!).catch(() => setError('Could not show the shot.'))}
                    className="cursor-pointer text-zinc-100 underline decoration-zinc-500 underline-offset-2 hover:decoration-zinc-200">{entry.shot}</button>
                : entry.shot}</>}
            {entry.count > 1 && <span className="ml-2 text-zinc-400">×{entry.count}</span>}
            <p className="mt-1 whitespace-pre-wrap break-words">{entry.message}</p>
        </li>)}</ol>
        </main>
    </div>;
}
