import { useState } from 'react';
import { errorMessage } from '../../shared/errors';
import type { ShotCollection, VideoShot } from '../../shared/shots';
import { inspectorLabelledButton } from './buttonStyles';
import { ErrorDialog } from './ErrorDialog';

export function RetryProcessingButton({ shots, onUpdated }: {
    shots: VideoShot[];
    onUpdated: (collection: ShotCollection) => void;
}) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const failed = shots.filter(shot => shot.mediaReadiness?.retryTask);
    const ids = failed.map(shot => shot.id);
    const reasons = failed.map(shot => `${shot.filename}: ${shot.mediaReadiness?.retryTask === 'proxy' ? 'Proxy' : 'Analysis'} failed${shot.mediaReadiness?.detail ? `. ${shot.mediaReadiness.detail}` : ''}`);

    async function retry() {
        if (busy) return;
        setBusy(true); setError('');
        try {
            const collection = await window.desktop.retryProcessing(ids);
            onUpdated(collection);
            if (collection.error) setError(collection.error);
        } catch (reason) {
            setError(errorMessage(reason, 'Could not retry processing.'));
        } finally { setBusy(false); }
    }

    return <>
        {ids.length > 0 && <button type="button" aria-label="Retry failed processing"
            title={[`Retry failed processing for ${ids.length} selected ${ids.length === 1 ? 'shot' : 'shots'}`, ...reasons.slice(0, 10)].join('\n')}
            disabled={busy} onClick={() => void retry()} className={inspectorLabelledButton}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="size-4">
                <path d="M4 5v6h6M4.5 10a8 8 0 1 1 1.5 7" />
            </svg>
            <span aria-hidden="true">Retry</span>
        </button>}
        {error && <ErrorDialog title="Processing retry failed" message={error} onDismiss={() => setError('')} />}
    </>;
}
