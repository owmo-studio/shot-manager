import type { ClipAttributes } from './organization';

export interface IngestionReceipt {
    libraryPath: string;
    signature: string;
    ingestedAt: string;
    thumbnailDigest?: string;
}

export type IngestState = 'synced' | 'changes-pending' | 'queued' | 'processing' | 'unverified';
export type ProxyState = 'missing' | 'queued' | 'encoding' | 'ready' | 'unverified' | 'failed';
export type WorkQueue = 'proxy' | 'commit' | 'sync';
export type StoppableTransfer = Exclude<WorkQueue, 'proxy'>;
export const isWorkQueue = (value: unknown): value is WorkQueue => value === 'proxy' || value === 'commit' || value === 'sync';
export type StopScope = StoppableTransfer | 'library';
export interface IngestReview {
    token: string;
    libraryPath: string;
    proxyPreparation?: boolean;
    metadataOnly?: boolean;
    libraryEdits?: boolean;
    // Shots that cannot be read. Commit leaves them in Import and records why.
    skipped?: { id: string; filename: string }[];
    clips: { id: string; filename: string; bytes: number; mode: 'new' | 'replace' | 'synced'; proxyReady: boolean; files: { from: string; to: string }[] }[];
}

export interface WorkerSetupInstructions {
    commands: string[];
    pythonFallback?: string[];
}

export function workerSetupInstructions(setupArgs = 'scripts/setup-resources.py worker', pythonCheckFailed = false): WorkerSetupInstructions {
    return {
        commands: ['brew install ffmpeg uv ollama', 'python3 ' + setupArgs],
        pythonFallback: pythonCheckFailed ? ['brew install python', '"$(brew --prefix python)/bin/python3" ' + setupArgs] : undefined,
    };
}

export function workerSetupWarning(missing: string[], setupArgs?: string, pythonCheckFailed?: boolean) {
    const {commands, pythonFallback} = workerSetupInstructions(setupArgs, pythonCheckFailed);
    return ['Worker Mode turned off.', ...missing, '', 'Run these commands in Terminal:', ...commands,
        ...(pythonFallback ? ['', 'Optional Homebrew Python fallback:', ...pythonFallback] : []),
        '', 'Then turn Worker Mode on again.'].join('\n');
}

export interface IngestStatus {
    revision: number;
    libraryPath?: string | null;
    libraryScan?: { state: 'checking' | 'ready' | 'unavailable'; scannedAt?: string; error?: string };
    active: boolean;
    stopping: boolean;
    // Shots in a background Library Delete. Only the status request reports it.
    libraryDeleting?: number;
    pausedQueues?: Partial<Record<WorkQueue, boolean>>;
    metadataActive?: boolean;
    metadataPending?: number;
    position: number;
    total: number;
    completed?: number;
    waiting?: number;
    tasks?: { completed: number; total: number; percent: number; proxiesRemaining: number; transfersRemaining: number; syncsRemaining?: number;
        sync?: { completed: number; total: number; percent: number } };
    // Internal refresh signal for metadata-only Library saves. These saves do not
    // get a fourth progress bar.
    metadataRevision?: number;
    work?: { libraryProcessingCount?: number; missingRequirements?: string[]; pythonCheckFailed?: boolean; workerEnabled?: boolean; paused: boolean; busy: boolean; encoding: boolean; queued: number; scratchPath: string | null; error?: string;
        current?: { id: string; percent: number; stage?: string; kind?: import('./library').WorkerTask } };
    // Independent active transfer lanes; current is the Commit worker.
    current?: { id: string; filename: string; percent: number; phase: 'transferring' | 'metadata'; kind?: 'commit' | 'sync' };
    exportCurrent?: IngestStatus['current'];
    errors: { id: string; filename: string; message: string; eventId: string; kind?: 'commit' | 'sync' | 'proxy' }[];
    acceptedReviews?: string[];
}

// Committed attributes replace the record's, so an optional attribute that was unset does not survive.
export function withAttributes<T extends object>(record: T, attributes: ClipAttributes): Omit<T, 'primaryAudio' | 'keyAudio' | 'role'> & ClipAttributes {
    // primaryAudio is the pre-0.20 name for Dialogue key audio; committing replaces it with keyAudio.
    const { primaryAudio: _, keyAudio: ___, role: __, ...rest } = record as T & { primaryAudio?: unknown; keyAudio?: unknown; role?: unknown };
    return { ...rest, ...ingestAttributes(attributes) };
}

export function ingestAttributes(attributes: ClipAttributes): ClipAttributes {
    return { brand: attributes.brand, production: attributes.production, scene: attributes.scene,
        notes: attributes.notes, tags: [...attributes.tags], sequence: attributes.sequence, shot: attributes.shot, take: attributes.take, camera: attributes.camera, rank: attributes.rank,
        ...(attributes.role ? { role: attributes.role } : {}), ...(attributes.keyAudio ? { keyAudio: attributes.keyAudio } : {}),
        ...(attributes.series ? { series: attributes.series } : {}) };
}
