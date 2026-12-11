import { useEffect, useRef } from 'react';

// Darkens the app and blocks clicks while a dialog's review is still being prepared.
export function PreparingBackdrop({ label }: { label: string }) {
    const dialog = useRef<HTMLDialogElement>(null);
    useEffect(() => {
        const element = dialog.current;
        element?.showModal();
        return () => element?.close();
    }, []);
    return <dialog ref={dialog} aria-label={label} aria-busy="true" onCancel={event => event.preventDefault()}
        className="m-auto overflow-visible bg-transparent outline-none backdrop:bg-black/60">
        <svg role="img" aria-label={label} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"
            className="size-8 text-zinc-300 motion-safe:animate-spin">
            <circle cx="12" cy="12" r="8" opacity=".25" /><path d="M12 4a8 8 0 0 1 8 8" />
        </svg>
    </dialog>;
}
