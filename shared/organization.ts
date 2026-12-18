import { VIDEO_SAMPLE_SCHEME } from './shots';

export const DRAFT_RETENTION_DAYS = 90;
export const TAG_FIELDS = ['brand', 'series', 'production', 'tags'] as const;
export const OPTION_FIELDS = ['brand', 'series', 'production'] as const;
export const SCENE_MAX_LENGTH = 80;
export const GROUPING_MAX_LENGTH = 128;
// W is a separately recorded audio track for the take, such as a safety recording or a music mix.
export const cameraLabels = { A: 'Hero', B: 'Secondary', C: 'Tertiary', S: 'Screen', W: 'Audio' } as const;
export const rankLabels = { preferred: 'Preferred', approved: 'Approved', fallback: 'Fallback' } as const;
export type ClipRank = keyof typeof rankLabels | null;
// How a shot can be used in the edit. Letters show on cards; the letter and title show in the drop-down.
// Keys are the stored and exported values, kept from earlier releases so existing Roles need no migration.
// Each definition is written for the editing agent and exported in the digest.
export const roleLabels = {
    'a-roll': { letter: 'A', title: 'Narrative', definition: 'The primary footage carrying the core story, dialogue, or main subject action.' },
    'b-roll': { letter: 'B', title: 'Illustrative', definition: 'Supplemental shots that directly show or demonstrate what is being discussed in the main narrative.' },
    cutaway: { letter: 'C', title: 'Cutaway', definition: 'Tangential shots outside the immediate action that build the broader world, add texture, or pace the edit.' },
    establishing: { letter: 'E', title: 'Establishing', definition: 'Wide shots that orient the viewer to the overall location, environment, or time of a scene.' },
    transition: { letter: 'T', title: 'Transition', definition: 'Intentional movement or match-cut shots filmed specifically to bridge two separate moments or scenes.' },
} as const;
export const roleName = (role: ClipRole) => `${roleLabels[role].letter} — ${roleLabels[role].title}`;
export type ClipRole = keyof typeof roleLabels;
// Key audio marks the tracks an agent derives context from: Dialogue is transcribed for the script, Music is listened to for timing.
// Before 0.20 a single Primary audio flag stood for Dialogue; it is read as Dialogue and written as keyAudio.
export const keyAudioLabels = { dialogue: 'Dialogue', music: 'Music' } as const;
export type KeyAudio = keyof typeof keyAudioLabels;
export type ClipCamera = keyof typeof cameraLabels | '';
export type TagField = typeof TAG_FIELDS[number];
export interface ClipAttributes {
    brand: string | null;
    production: string | null;
    scene: string;
    notes: string;
    tags: string[];
    sequence: string;
    shot: string;
    take: number | null;
    camera: ClipCamera;
    rank: ClipRank;
    // Stored only when set, so older Library records and receipts keep their signatures.
    role?: ClipRole;
    keyAudio?: KeyAudio;
    // Brand → Series → Production. Stored only when set, like role.
    series?: string;
}
export type ShotOrganization = ClipAttributes;
// How Brands, Series and Productions relate. A Brand's key comes from its label (brandKey), so it is not stored.
// A Series or Production can belong to several Brands: a shot that names a Brand adds its Series and Production
// to that Brand. A Production can sit in a Series, by name.
export interface OptionLinks {
    series: Record<string, { brands: string[] }>;
    productions: Record<string, { brands: string[]; series: string | null }>;
}
// The Brand, Series and Production an export is for, by name.
export interface ExportPrimary { brand: string | null; series: string | null; production: string | null }
// The primary Brand, Series and Production for an export: the Production with the most footage, with its linked
// Series, and the Brand with the most footage in it; otherwise the Brand and then Series with the most footage.
// Seconds weigh each clip, or 1 when unknown.
export function suggestPrimary(clips: { attributes: Pick<ClipAttributes, 'brand' | 'series' | 'production'> | undefined; seconds?: number | null }[], links?: OptionLinks): ExportPrimary {
    const top = (field: 'brand' | 'series' | 'production', keep: (attributes: Pick<ClipAttributes, 'brand' | 'series' | 'production'>) => boolean = () => true) => {
        const totals = new Map<string, number>();
        for (const clip of clips) {
            const value = clip.attributes?.[field];
            if (value && keep(clip.attributes!)) totals.set(value, (totals.get(value) ?? 0) + (clip.seconds && clip.seconds > 0 ? clip.seconds : 1));
        }
        return [...totals].sort(([a, x], [b, y]) => y - x || a.localeCompare(b))[0]?.[0] ?? null;
    };
    const production = top('production');
    const link = production ? links?.productions[production] : undefined;
    const brand = (production ? top('brand', attributes => attributes.production === production) : null) ??
        (link?.brands.length === 1 ? link.brands[0] : null) ?? top('brand');
    const series = production ? link?.series ?? (link ? null : top('series', attributes => attributes.production === production))
        : top('series', attributes => !brand || attributes.brand === brand);
    return { brand, series, production };
}
// Whether a picker offers a Series or Production with a Brand chosen: one of that Brand's, or one of no Brand.
export function offeredFor(link: { brands: string[] } | undefined, brand: string | null) {
    return !brand || !link || !link.brands.length || link.brands.includes(brand);
}
// Removes a Series or Production from one Brand's section in Configuration (brand null: from No Brand),
// clearing it from that Brand's shots.
export interface OptionUnlink { brand: string | null; field: 'series' | 'production'; name: string }
export type OptionRemovals = TagVocabulary & { unlinks?: OptionUnlink[] };
export type TagVocabulary = Record<TagField, string[]> & { links?: OptionLinks };
// Fills in the lists and links an older or partial response leaves out.
export const withOptionDefaults = (vocabulary: TagVocabulary): TagVocabulary =>
    ({ ...vocabulary, brand: vocabulary.brand ?? [], series: vocabulary.series ?? [], production: vocabulary.production ?? [], tags: vocabulary.tags ?? [], links: vocabulary.links ?? emptyLinks() });
export const emptyLinks = (): OptionLinks => ({ series: {}, productions: {} });
// A Brand's key, from its label: lowercase, accents dropped, one dash for each run of spaces and dashes, none at
// either end. The editorial workflow finds a Brand's files by its key, so it always follows the label.
// Null when the label holds anything else, as a Brand named before 0.19 can.
export function brandKey(label: string): string | null {
    const key = label.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[\s-]+/g, '-').replace(/^-+|-+$/g, '');
    return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key) ? key : null;
}
// A new Brand label: letters, numbers, spaces and dashes, with one space between words.
export function normalizeBrand(value: string): string {
    const label = normalizeOption(value);
    if (!/^[\p{L}\p{N} -]+$/u.test(label) || !brandKey(label)) throw new Error('A Brand uses only letters, numbers, spaces and dashes.');
    return label;
}
// Lowercase letters and digits joined by single hyphens, for folder names. Null when nothing is left.
export function optionSlug(name: string): string | null {
    const slug = name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return slug || null;
}
export interface OptionRemovalPlan {
    reviewToken: string;
    clips: { key: string; name: string; path?: string; status: 'active' | 'saved'; removals: TagVocabulary }[];
}
export type OrganizationAction =
    | { field: TagField; operation: 'add' | 'remove'; value: string }
    | { field: 'notes'; operation: 'set'; value: string }
    | { field: 'scene'; operation: 'set'; value: string }
    | { field: 'sequence' | 'shot' | 'take' | 'camera' | 'rank' | 'role'; operation: 'set'; value: string }
    | { field: 'keyAudio'; operation: 'set'; value: KeyAudio | '' }
    | { field: 'all' | TagField; operation: 'clear'; value: '' };
export const emptyAttributes = (): ClipAttributes => ({ brand: null, production: null, scene: '', notes: '', tags: [], sequence: '', shot: '', take: null, camera: '', rank: null });
export const emptyOrganization = emptyAttributes;
export const emptyVocabulary = (): TagVocabulary => ({ brand: [], series: [], production: [], tags: [] });

export function validateClipAttributes(value: unknown): ClipAttributes {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Library attributes.');
    const data = value as Record<string, unknown>;
    // Before 0.18 Brand was identity and Production was project. Legacy keys are read; writes keep only the new ones.
    const brand = data.brand === undefined && 'identity' in data ? data.identity : data.brand;
    const production = data.production === undefined && 'project' in data ? data.project : data.production;
    if (!(brand === null || (typeof brand === 'string' && normalizeOption(brand) === brand)) ||
        !(production === null || (typeof production === 'string' && normalizeOption(production) === production)) ||
        typeof data.scene !== 'string' || normalizeScene(data.scene) !== data.scene ||
        typeof data.notes !== 'string' || data.notes.length > 10000 || !Array.isArray(data.tags) ||
        data.tags.some(tag => typeof tag !== 'string' || normalizeTag(tag) !== tag) ||
        ['sequence', 'shot'].some(field => typeof data[field] !== 'string' || normalizeGroupingText(data[field] as string) !== data[field]) ||
        !(data.take === null || (typeof data.take === 'number' && Number.isSafeInteger(data.take) && data.take >= 1)) ||
        !(data.camera === '' || (typeof data.camera === 'string' && Object.hasOwn(cameraLabels, data.camera))) ||
        !(data.rank === null || (typeof data.rank === 'string' && Object.hasOwn(rankLabels, data.rank))) ||
        !(data.role === undefined || (typeof data.role === 'string' && Object.hasOwn(roleLabels, data.role))) ||
        !(data.keyAudio === undefined || (typeof data.keyAudio === 'string' && Object.hasOwn(keyAudioLabels, data.keyAudio))) ||
        !(data.primaryAudio === undefined || typeof data.primaryAudio === 'boolean') ||
        !(data.series === undefined || data.series === null || (typeof data.series === 'string' && normalizeOption(data.series) === data.series)) ||
        'group' in data || 'rating' in data) throw new Error('Invalid Library attributes.');
    const keyAudio = data.keyAudio ?? (data.primaryAudio === true ? 'dialogue' : undefined);
    return { brand, production, scene: data.scene, notes: data.notes, tags: [...data.tags],
        sequence: data.sequence, shot: data.shot, take: data.take, camera: data.camera, rank: data.rank,
        ...(data.role ? { role: data.role } : {}), ...(keyAudio ? { keyAudio } : {}), ...(data.series ? { series: data.series } : {}) } as ClipAttributes;
}

export function normalizeGroupingText(value: string): string {
    const normalized = value.normalize('NFC').trim().replace(/ +/g, ' ');
    if ([...normalized].length > GROUPING_MAX_LENGTH || /[\p{Cc}\p{Cf}]/u.test(value)) throw new Error(`Use up to ${GROUPING_MAX_LENGTH} characters without control characters.`);
    return normalized;
}

export function validateOptionRemovals(value: unknown): OptionRemovals {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => key !== 'unlinks' && !TAG_FIELDS.includes(key as TagField))) throw new Error('Invalid option lists.');
    const lists = value as Record<string, unknown>;
    const result: OptionRemovals = emptyVocabulary();
    if (lists.unlinks !== undefined) {
        if (!Array.isArray(lists.unlinks) || lists.unlinks.length > 1000) throw new Error('Invalid option lists.');
        const unlinks = new Map<string, OptionUnlink>();
        for (const entry of lists.unlinks as unknown[]) {
            const item = entry as Record<string, unknown>;
            if (!item || typeof item !== 'object' || Object.keys(item).some(key => !['brand', 'field', 'name'].includes(key)) ||
                (item.field !== 'series' && item.field !== 'production') || typeof item.name !== 'string' ||
                !(item.brand === null || typeof item.brand === 'string')) throw new Error('Invalid option lists.');
            const unlink = { brand: item.brand === null ? null : normalizeOption(item.brand as string), field: item.field, name: normalizeOption(item.name) } as OptionUnlink;
            unlinks.set(JSON.stringify(unlink), unlink);
        }
        result.unlinks = [...unlinks.values()];
    }
    for (const field of TAG_FIELDS) {
        const entries = field === 'series' || lists.unlinks !== undefined ? lists[field] ?? [] : lists[field];
        if (!Array.isArray(entries) || entries.length > 1000 || entries.some(entry => typeof entry !== 'string')) throw new Error('Invalid option lists.');
        result[field] = [...new Set(entries.map(entry => field === 'tags' ? normalizeTag(entry) : normalizeOption(entry)))];
    }
    if (result.tags.length) throw new Error('Tag suggestions are session-only.');
    return result;
}

export function normalizeOption(value: string): string {
    const normalized = value.normalize('NFC').trim().replace(/\s+/g, ' ');
    if (!normalized || [...normalized].length > 128 || /[\p{Cc}\p{Cf}]/u.test(normalized)) {
        throw new Error('Enter a name of up to 128 characters.');
    }
    return normalized;
}

export function normalizeTag(value: string): string {
    const normalized = value.trim().normalize('NFC').toLowerCase();
    if (!normalized || [...normalized].length > 64 || !/^[\p{L}\p{N}\p{M}_-]+(?:\/[\p{L}\p{N}\p{M}_-]+)*$/u.test(normalized)) {
        throw new Error('Use up to 64 lowercase letters, numbers, hyphens, underscores, or slash-separated segments.');
    }
    return normalized;
}

export function normalizeScene(value: string): string {
    const normalized = value.normalize('NFC').replace(/[‘’]/g, "'").replace(/[–—]/g, '-').trim().replace(/ +/g, ' ');
    if ([...normalized].length > SCENE_MAX_LENGTH || !/^[\p{L}\p{N}\p{M} .,'-]*$/u.test(normalized) || /[\p{Cc}\p{Cf}]/u.test(value)) {
        throw new Error(`Use up to ${SCENE_MAX_LENGTH} characters: letters, numbers, spaces, apostrophes, commas, periods, or hyphens.`);
    }
    return normalized;
}

export function organizationKey(fingerprint: { scheme: string; value: string }) {
    if (fingerprint.scheme !== VIDEO_SAMPLE_SCHEME || !/^[a-f0-9]{64}$/.test(fingerprint.value)) throw new Error('Invalid video fingerprint.');
    return `${fingerprint.scheme}:${fingerprint.value}`;
}

export function validateOrganizationAction(action: OrganizationAction): OrganizationAction {
    if ((action.field === 'shot' || action.field === 'sequence') && action.operation === 'set' && typeof action.value === 'string') return { ...action, value: normalizeGroupingText(action.value) };
    if (action.operation === 'set' && typeof action.value === 'string') {
        if (action.field === 'camera' && (!action.value || Object.hasOwn(cameraLabels, action.value))) return action;
        if (action.field === 'rank' && (!action.value || Object.hasOwn(rankLabels, action.value))) return action;
        if (action.field === 'role' && (!action.value || Object.hasOwn(roleLabels, action.value))) return action;
        if (action.field === 'keyAudio' && (!action.value || Object.hasOwn(keyAudioLabels, action.value))) return action;
        if (action.field === 'take' && (!action.value || (/^[0-9]+$/.test(action.value) && Number.isSafeInteger(Number(action.value)) && Number(action.value) >= 1))) return action;
    }
    if (action.field === 'scene' && action.operation === 'set' && typeof action.value === 'string') return { ...action, value: normalizeScene(action.value) };
    if (action.operation === 'clear' && action.value === '' && (action.field === 'all' || TAG_FIELDS.includes(action.field))) return action;
    if (action.field === 'notes' && action.operation === 'set' && typeof action.value === 'string' && action.value.length <= 10000) return action;
    if (TAG_FIELDS.includes(action.field as TagField) && ['add', 'remove'].includes(action.operation) && typeof action.value === 'string') {
        return { field: action.field as TagField, operation: action.operation as 'add' | 'remove', value: action.field === 'tags' ? normalizeTag(action.value) : normalizeOption(action.value) };
    }
    throw new Error('Invalid organization change.');
}
