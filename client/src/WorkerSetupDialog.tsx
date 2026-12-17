import { Fragment, useState } from 'react';
import type { WorkerSetupInstructions } from '../../shared/ingestion';
import { secondaryButton } from './buttonStyles';
import { ModalDialog } from './ModalDialog';

export function WorkerSetupDialog({ commands, pythonFallback, onClose }: WorkerSetupInstructions & { onClose: () => void }) {
    const [copied, setCopied] = useState<number>();
    const [copyFailed, setCopyFailed] = useState(false);

    async function copy(command: string, index: number) {
        try {
            await navigator.clipboard.writeText(command);
            setCopied(index);
            setCopyFailed(false);
        } catch {
            setCopied(undefined);
            setCopyFailed(true);
        }
    }

    return <ModalDialog title="Worker setup" titleId="worker-setup-title" role="alertdialog" busy={false}
        onCancel={onClose} width="w-[min(560px,90vw)]">
        <p className="mt-3 text-sm leading-6 text-zinc-300">Required tools or models are missing. Run these commands in Terminal, then turn Worker Mode on again.</p>
        <div className="mt-4 space-y-2">
            {[...commands, ...(pythonFallback ?? [])].map((command, index) => <Fragment key={command}>
                {index === commands.length && <p className="pt-2 text-sm text-zinc-300">Python check failed. If you need a working Python, use this Homebrew alternative.</p>}
                <div className="flex items-start gap-2 rounded-lg border border-white/10 bg-zinc-950/60 p-3">
                <pre className="min-w-0 flex-1 select-text whitespace-pre-wrap break-all text-xs leading-5"><code>{command}</code></pre>
                <button type="button" aria-label={`Copy command ${index + 1}`} title={copied === index ? 'Copied' : 'Copy command'}
                    onClick={() => void copy(command, index)}
                    className="grid size-7 shrink-0 place-items-center rounded text-zinc-400 hover:bg-white/10 hover:text-zinc-100 focus-visible:outline-2 focus-visible:outline-blue-400">
                    <svg aria-hidden="true" viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                        {copied === index ? <path className="text-green-400" d="m5 12 4 4L19 6" /> :
                            <><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" /></>}
                    </svg>
                </button>
            </div></Fragment>)}
        </div>
        <span role="status" className={copyFailed ? 'mt-2 block text-sm text-amber-300' : 'sr-only'}>
            {copyFailed ? 'Could not copy. Select the command and copy it manually.' : copied !== undefined && `Command ${copied + 1} copied.`}
        </span>
        <div className="mt-5 flex justify-end">
            <button type="button" autoFocus onClick={onClose} className={secondaryButton}>Dismiss</button>
        </div>
    </ModalDialog>;
}
