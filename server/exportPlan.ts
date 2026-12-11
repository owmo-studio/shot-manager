import type { LibraryMetadata } from '../shared/library';

import type { inspectProxySource } from './proxyMedia';

export type SourceTiming = Awaited<ReturnType<typeof inspectProxySource>>;

export interface ExportClipPlan {
    id: string;
    source: string;
    proxy: string;
    fields: Record<string, string>;
}

// The transfer worker consumes paths and metadata documents, without knowing an editor's fields.
export interface ExportFormatter {
    id: 'resolve';
    clip(metadata: LibraryMetadata, extension: string): ExportClipPlan;
    mediaFields?(source: string, signal: AbortSignal, timing?: SourceTiming): Promise<Record<string, string>>;
    // dropped lists media filenames whose rows are removed.
    manifest(clips: ExportClipPlan[], destination: string, existing?: string, dropped?: string[]): string;
}
