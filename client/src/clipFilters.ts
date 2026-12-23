import type { VideoShot } from '../../shared/shots';
import { deviceLabel } from './mediaInfo';
import { cardStatus, cardStatusOrder } from './cardState';
import type { CardStatus, TransferFailure } from './cardState';

// Status depends on the view and on queue failures, which the shot alone does not carry.
export interface StatusContext { mode: 'import' | 'library'; transfers: Map<string, TransferFailure> }

export interface ClipFilters {
    search: string;
    brand: string;
    series: string[];
    productions: string[];
    devices: string[];
    tags: string[];
    statuses: CardStatus[];
}
export const emptyClipFilters = (): ClipFilters => ({ search: '', brand: '', series: [], productions: [], devices: [], tags: [], statuses: [] });
export type Facet = 'brand' | 'series' | 'productions' | 'devices' | 'tags' | 'statuses';
// Matches the panel's top-to-bottom order: each facet's options reflect only the choices above it.
const cascadeOrder: Facet[] = ['brand', 'series', 'productions', 'tags', 'statuses', 'devices'];
export const UNASSIGNED_BRAND = '\u0000unassigned';
// Stands for a shot with no Series or no Production, so those can be found without making either field required.
export const NOT_SET = '\u0000not-set';
export function facetValues(shot: VideoShot, facet: Facet, context?: StatusContext): string[] {
    if (facet === 'statuses') return context ? [cardStatus(shot, context.mode, context.transfers.get(shot.id))] : [];
    const data = shot.organization;
    if (facet === 'brand') return [data?.brand || UNASSIGNED_BRAND];
    if (facet === 'series') return [data?.series || NOT_SET];
    if (facet === 'productions') return [data?.production || NOT_SET];
    if (facet === 'devices') return [deviceLabel(shot.metadata.device, true) ?? 'Unknown'];
    return data?.tags ?? [];
}
function searchForm(text: string) {
    return text.normalize('NFC').toLowerCase().replace(/([\p{L}\p{M}\p{N}])s(?![\p{L}\p{M}\p{N}])/gu, '$1');
}
function searchableText(shot: VideoShot) {
    const data = shot.organization;
    return [shot.filename, data?.scene, data?.sequence, data?.shot, data?.take, data?.camera, data?.production, ...(data?.tags ?? [])].filter(Boolean).join(' ').normalize('NFC').toLowerCase();
}

export function clipQueryDataChanged(previous: VideoShot, current: VideoShot) {
    if (previous === current) return false;
    return searchableText(previous) !== searchableText(current) || cascadeOrder.some(facet => {
        if (facet === 'statuses') return false;
        const before = facetValues(previous, facet);
        const after = facetValues(current, facet);
        return before.length !== after.length || before.some((value, index) => value !== after[index]);
    });
}

export function matchesClipFilters(shot: VideoShot, filters: ClipFilters, except?: Facet, context?: StatusContext) {
    const words = filters.search.normalize('NFC').toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length) {
        const text = searchableText(shot);
        const folded = searchForm(text);
        if (!words.every(word => text.includes(word) || folded.includes(searchForm(word)))) return false;
    }
    return (['brand', 'series', 'productions', 'devices', 'tags', 'statuses'] as const).every(facet => {
        if (facet === except) return true;
        const selected: string[] = facet === 'brand' ? (filters.brand ? [filters.brand] : []) : filters[facet] ?? [];
        return !selected.length || facetValues(shot, facet, context).some(value => selected.includes(value));
    });
}
export function filterOptions(shots: VideoShot[], filters: ClipFilters, facet: Facet, context?: StatusContext) {
    const counts = new Map<string, number>();
    // Search narrows results independently; only earlier facets shape options.
    const upstream = { ...filters, search: '' };
    for (const field of cascadeOrder.slice(cascadeOrder.indexOf(facet))) {
        if (field === 'brand') upstream.brand = '';
        else upstream[field] = [];
    }
    for (const shot of shots) {
        if (!matchesClipFilters(shot, upstream, undefined, context)) continue;
        for (const value of new Set(facetValues(shot, facet, context))) counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    const selected: string[] = facet === 'brand' ? (filters.brand ? [filters.brand] : []) : filters[facet] ?? [];
    for (const value of selected) if (!counts.has(value)) counts.set(value, 0);
    // Statuses keep their severity order; other facets sort by name, after the not-set choice.
    if (facet === 'statuses') return [...counts].sort(([a], [b]) => cardStatusOrder.indexOf(a as CardStatus) - cardStatusOrder.indexOf(b as CardStatus));
    return [...counts].sort(([a], [b]) => Number(b === NOT_SET) - Number(a === NOT_SET) || a.localeCompare(b));
}
