import { useEffect, useRef } from 'react';

// Darkens the app and blocks clicks while a dialog's review is still being prepared.
// The spinner is large and labelled so the pause is obvious on a big multi-select.
export function PreparingBackdrop({ label }: { label: string }) {
    const dialog = useRef<HTMLDialogElement>(null);
    useEffect(() => {
        const element = dialog.current;
        element?.showModal();
        return () => element?.close();
    }, []);
    return <dialog ref={dialog} aria-label={label} aria-busy="true" onCancel={event => event.preventDefault()}
        className="m-auto overflow-visible bg-transparent outline-none backdrop:bg-black/60">
        <div className="flex flex-col items-center gap-5 rounded-2xl bg-zinc-900/90 px-12 py-10 shadow-2xl ring-1 ring-white/10">
            <svg role="img" aria-label={label} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"
                className="size-24 text-blue-400 motion-safe:animate-spin">
                <circle cx="12" cy="12" r="9" opacity=".2" /><path d="M12 3a9 9 0 0 1 9 9" />
            </svg>
            <p aria-hidden="true" className="text-base font-medium text-zinc-100">{label}…</p>
        </div>
    </dialog>;
}
