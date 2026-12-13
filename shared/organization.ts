import { VIDEO_SAMPLE_SCHEME } from './shots';

export const DRAFT_RETENTION_DAYS = 90;
export const TAG_FIELDS = ['identity', 'project', 'tags'] as const;
export const OPTION_FIELDS = ['identity', 'project'] as const;
export const SCENE_MAX_LENGTH = 80;
export const GROUPING_MAX_LENGTH = 128;
// W is a separately recorded audio track for the take, such as a safety recording or a music mix.
export const cameraLabels = { A: 'Hero', B: 'Secondary', C: 'Tertiary', S: 'Screen recording', W: 'Audio' } as const;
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
export type ClipCamera = keyof typeof cameraLabels | '';
export type TagField = typeof TAG_FIELDS[number];
export interface ClipAttributes {
    identity: string | null;
    project: string | null;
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
    primaryAudio?: true;
}
export type ShotOrganization = ClipAttributes;
export type TagVocabulary = Record<TagField, string[]>;
export interface OptionRemovalPlan {
    reviewToken: string;
    clips: { key: string; name: string; path?: string; status: 'active' | 'saved'; removals: TagVocabulary }[];
}
export type OrganizationAction =
    | { field: TagField; operation: 'add' | 'remove'; value: string }
    | { field: 'notes'; operation: 'set'; value: string }
    | { field: 'scene'; operation: 'set'; value: string }
    | { field: 'sequence' | 'shot' | 'take' | 'camera' | 'rank' | 'role'; operation: 'set'; value: string }
    | { field: 'primaryAudio'; operation: 'set'; value: 'true' | '' }
    | { field: 'all' | TagField; operation: 'clear'; value: '' };
export const emptyAttributes = (): ClipAttributes => ({ identity: null, project: null, scene: '', notes: '', tags: [], sequence: '', shot: '', take: null, camera: '', rank: null });
export const emptyOrganization = emptyAttributes;
export const emptyVocabulary = (): TagVocabulary => ({ identity: [], project: [], tags: [] });

export function validateClipAttributes(value: unknown): ClipAttributes {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Library attributes.');
    const data = value as Record<string, unknown>;
    if (!(data.identity === null || (typeof data.identity === 'string' && normalizeOption(data.identity) === data.identity)) ||
        !(data.project === null || (typeof data.project === 'string' && normalizeOption(data.project) === data.project)) ||
        typeof data.scene !== 'string' || normalizeScene(data.scene) !== data.scene ||
        typeof data.notes !== 'string' || data.notes.length > 10000 || !Array.isArray(data.tags) ||
        data.tags.some(tag => typeof tag !== 'string' || normalizeTag(tag) !== tag) ||
        ['sequence', 'shot'].some(field => typeof data[field] !== 'string' || normalizeGroupingText(data[field] as string) !== data[field]) ||
        !(data.take === null || (typeof data.take === 'number' && Number.isSafeInteger(data.take) && data.take >= 1)) ||
        !(data.camera === '' || (typeof data.camera === 'string' && Object.hasOwn(cameraLabels, data.camera))) ||
        !(data.rank === null || (typeof data.rank === 'string' && Object.hasOwn(rankLabels, data.rank))) ||
        !(data.role === undefined || (typeof data.role === 'string' && Object.hasOwn(roleLabels, data.role))) ||
        !(data.primaryAudio === undefined || typeof data.primaryAudio === 'boolean') ||
        'group' in data || 'rating' in data) throw new Error('Invalid Library attributes.');
    return { identity: data.identity, project: data.project, scene: data.scene, notes: data.notes, tags: [...data.tags],
        sequence: data.sequence, shot: data.shot, take: data.take, camera: data.camera, rank: data.rank,
        ...(data.role ? { role: data.role } : {}), ...(data.primaryAudio ? { primaryAudio: true } : {}) } as ClipAttributes;
}

export function normalizeGroupingText(value: string): string {
    const normalized = value.normalize('NFC').trim().replace(/ +/g, ' ');
    if ([...normalized].length > GROUPING_MAX_LENGTH || /[\p{Cc}\p{Cf}]/u.test(value)) throw new Error(`Use up to ${GROUPING_MAX_LENGTH} characters without control characters.`);
    return normalized;
}

export function validateOptionRemovals(value: unknown): TagVocabulary {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !TAG_FIELDS.includes(key as TagField))) throw new Error('Invalid option lists.');
    const lists = value as Record<string, unknown>;
    const result = emptyVocabulary();
    for (const field of TAG_FIELDS) {
        const entries = lists[field];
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
        if (action.field === 'primaryAudio' && (action.value === '' || action.value === 'true')) return action;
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
