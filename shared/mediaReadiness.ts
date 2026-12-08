export interface MediaReadiness {
    state: 'none' | 'empty' | 'claimed' | 'filled' | 'unavailable';
    detail?: string;
    retryTask?: 'proxy' | 'analysis';
}
