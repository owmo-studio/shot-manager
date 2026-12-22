import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

export function AttributeLabel({ children, className = '', title, onClear }: {
    children: ReactNode; className?: string; title?: string; onClear: () => void;
}) {
    const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
    const menu = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const popup = menu.current;
        if (!position || !popup) return;
        popup.showPopover();
        const bounds = popup.getBoundingClientRect();
        popup.style.left = Math.max(0, Math.min(position.x, window.innerWidth - bounds.width)) + 'px';
        popup.style.top = Math.max(0, Math.min(position.y, window.innerHeight - bounds.height)) + 'px';
        popup.querySelector('button')?.focus({preventScroll: true});
    }, [position]);
    return <>
        <span className={'attribute-label ' + className} title={title} onContextMenu={event => {
            event.preventDefault();
            if (!event.currentTarget.closest('fieldset')?.disabled) setPosition({x: event.clientX, y: event.clientY});
        }}>{children}</span>
        {position && <div ref={menu} popover="auto" role="menu"
            className="fixed inset-auto m-0 min-w-24 rounded-md border border-white/15 bg-[#242a34] p-1 shadow-xl"
            onToggle={event => { if (!event.currentTarget.matches(':popover-open')) setPosition(null); }}
            onKeyDown={event => {
                if (event.key === 'Escape') {
                    event.preventDefault(); event.stopPropagation(); setPosition(null);
                }
            }}>
            <button type="button" role="menuitem" onClick={() => { setPosition(null); onClear(); }}
                className="block w-full rounded px-2 py-1 text-left text-xs text-zinc-200 hover:bg-white/10 focus-visible:bg-white/10">Clear</button>
        </div>}
    </>;
}
