export type AnalysisState = 'pending' | 'processing' | 'complete' | 'error';
export type AnalysisTasks = { transcript: AnalysisState };

export function analysisReadiness(tasks: AnalysisTasks): AnalysisState {
    const states = Object.values(tasks);
    if (states.includes('error')) return 'error';
    if (states.includes('processing')) return 'processing';
    return states.every(state => state === 'complete') ? 'complete' : 'pending';
}
