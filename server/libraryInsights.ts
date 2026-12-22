import { readProcessing, type ProcessingRecord } from './libraryProcessing';
import { readLibraryAsset, type LibraryLocation } from './library';
import { analysisRecipe, isComplete, type Insights } from './shotAnalysis';
import { transcriptSizeLimit } from './transcript';

export async function completedInsights(location: LibraryLocation, id: string, current?: ProcessingRecord) {
    const record = current ?? await readProcessing(location, id, 'analysis');
    if (!record?.completed || record.recipe !== analysisRecipe || record.error) return;
    const asset = await readLibraryAsset(location, id, 'insights', 'json', transcriptSizeLimit);
    const report: Insights = JSON.parse(asset.bytes.toString('utf8'));
    // Validate against the proxy used by the analysis. The same shot can have its proxy rebuilt independently.
    if (!record.inputIdentity || !isComplete(report, id, record.inputIdentity))
        throw new Error('Insights are incomplete, contain invalid evidence, or do not match the completed Analysis. Rebuild Analysis for this shot.');
    return {report, identity: asset.identity};
}
