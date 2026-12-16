// full copies source and proxy media with the agent context. context writes only the agent files, at the top of the chosen folder:
// the digest, transcripts and frames, for drafting a script before any media is copied.
export type ExportContents = 'full' | 'context';
export const exportContents: readonly ExportContents[] = ['full', 'context'];

export interface SyncReview {
    token: string;
    destinationPath: string;
    format: 'resolve';
    contents: ExportContents;
    clips: { id: string; filename: string; bytes: number; mode: 'new' | 'replace'; issue?: string; waiting?: boolean; outputFilename?: string }[];
}
