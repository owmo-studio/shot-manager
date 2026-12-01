export interface MediaReadiness {
    state: 'none' | 'empty' | 'claimed' | 'filled' | 'unavailable';
    detail?: string;
}
