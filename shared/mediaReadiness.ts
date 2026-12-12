export interface MediaReadiness {
    state: 'none' | 'empty' | 'claimed' | 'filled' | 'unavailable';
    detail?: string;
    retryTask?: 'proxy' | 'analysis';
    // Why the shot is unavailable: the Library itself, or a processing job that failed.
    reason?: 'library' | 'job';
}
