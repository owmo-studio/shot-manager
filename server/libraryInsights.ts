import { join } from 'node:path';
import { readProcessing } from './libraryProcessing';
import { readLibraryAsset, type LibraryLocation } from './library';
import { analysisRecipe, isComplete, proxyIdentity, type Insights } from './shotAnalysis';
import { transcriptSizeLimit } from './transcript';

export async function completedInsights(location: LibraryLocation, id: string) {
    const record = await readProcessing(location, id, 'analysis');
    if (!record?.completed || record.recipe !== analysisRecipe || record.error) return;
    const asset = await readLibraryAsset(location, id, 'insights', 'json', transcriptSizeLimit);
    const report: Insights = JSON.parse(asset.bytes.toString('utf8'));
    if (!isComplete(report, id, await proxyIdentity(join(location.path, id + '.proxy.mov'))))
        throw new Error('Insights are incomplete, contain invalid evidence, or do not match the current proxy. Reprocess this shot.');
    return {report, identity: asset.identity};
}
