import type { ReactNode } from 'react';

export function ShotList({ label, children }: { label: string; children: ReactNode }) {
    return <ul aria-label={label} className="mt-4 max-h-[45vh] overflow-y-auto rounded-lg border border-white/10">{children}</ul>;
}

export function ShotName({ name, title = name }: { name: string; title?: string }) {
    return <p title={title} className="min-w-0 truncate text-sm">{name}</p>;
}

export function ClipReviewRow({ filename, included = true, busy, onToggle, mode, context = 'review', warning, failed, children }: {
    filename: string; included?: boolean; busy?: boolean; onToggle?: () => void; mode?: string;
    context?: 'review' | 'Export' | 'Delete'; warning?: boolean; failed?: boolean; children: ReactNode;
}) {
    return <li data-review-included={included} data-review-mode={mode}
        data-sync-included={context === 'Export' ? included : undefined}
        data-delete-included={context === 'Delete' ? included : undefined}
        className={`flex items-center gap-3 border-b border-white/8 p-3 last:border-0 ${failed ? 'bg-red-400/10 text-red-300' : warning ? 'bg-yellow-400/10' : ''}`}>
        <div className={`flex min-h-7 min-w-0 flex-1 items-center gap-3 ${included ? '' : 'opacity-40'}`}>{children}</div>
        {onToggle && <button type="button" disabled={busy} onClick={onToggle}
            aria-label={`${included ? 'Remove' : 'Restore'} ${filename} ${included ? 'from' : 'to'} ${context}`} aria-pressed={!included}
            className="grid size-7 shrink-0 place-items-center rounded text-2xl leading-none text-zinc-400 hover:bg-white/8 hover:text-white disabled:opacity-40">{included ? '×' : '−'}</button>}
    </li>;
}
