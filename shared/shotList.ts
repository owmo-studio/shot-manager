// A Shot List names the clips a script uses, so they can be selected for an Export with media.
// shot-list.json, beside the digest, is the documented form: { "shots": ["<fingerprint>", ...] }. Entries may also be
// objects with an id, and a plain JSON array or plain text of fingerprints is accepted too.
// Full 64-character fingerprints and prefixes of at least 8 characters are recognised.
export const shotListName = 'shot-list.json';
// Its path in an Export with media. An Agent Context export from 0.18 keeps it at the top of the folder.
export const shotListFilename = `Context/${shotListName}`;
export const shotListSizeLimit = 1024 * 1024;
const fingerprint = /^[a-f0-9]{8,64}$/;
const loose = /\b[a-f0-9]{8,64}\b/g;

function entryId(entry: unknown): string | null {
    if (typeof entry === 'string') return entry;
    if (entry && typeof entry === 'object') {
        for (const key of ['id', 'fingerprint', 'clip', 'shot']) {
            const value = (entry as Record<string, unknown>)[key];
            if (typeof value === 'string') return value;
        }
    }
    return null;
}

// The Shot List's references in order, lower case and without duplicates.
export function parseShotList(text: string): string[] {
    let entries: unknown[] | null = null;
    try {
        const parsed: unknown = JSON.parse(text.replace(/^﻿/, ''));
        if (Array.isArray(parsed)) entries = parsed;
        else if (parsed && typeof parsed === 'object') {
            const record = parsed as Record<string, unknown>;
            const list = record.shots ?? record.clips;
            if (Array.isArray(list)) entries = list;
            else throw new Error('A Shot List file needs a "shots" list.');
        } else throw new Error('A Shot List file needs a "shots" list.');
    } catch (error) {
        if (error instanceof SyntaxError) entries = null;
        else throw error;
    }
    const references = entries
        ? entries.map(entryId).filter((value): value is string => value !== null).map(value => value.trim().toLowerCase())
        : [...text.toLowerCase().matchAll(loose)].map(match => match[0]);
    return [...new Set(references.filter(value => fingerprint.test(value)))];
}

export interface ShotListMatch { ids: string[]; missing: string[]; ambiguous: string[] }
// Match references to clip IDs: an exact ID, or a prefix that only one clip has.
export function matchShotList(references: string[], ids: string[]): ShotListMatch {
    const matched: string[] = [], missing: string[] = [], ambiguous: string[] = [];
    for (const reference of references) {
        const candidates = ids.includes(reference) ? [reference] : ids.filter(id => id.startsWith(reference));
        if (candidates.length === 1) { if (!matched.includes(candidates[0])) matched.push(candidates[0]); }
        else (candidates.length ? ambiguous : missing).push(reference);
    }
    return { ids: matched, missing, ambiguous };
}
