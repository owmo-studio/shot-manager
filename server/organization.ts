import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { DRAFT_RETENTION_DAYS, emptyAttributes, emptyLinks, emptyOrganization, emptyVocabulary, IDENTITY_CODE_PATTERN, normalizeIdentityCode, normalizeOption, suggestIdentityCode, normalizeTag, organizationKey, TAG_FIELDS, validateClipAttributes, validateOptionRemovals, validateOrganizationAction } from '../shared/organization';
import type { ClipAttributes, ClipRole, OptionLinkChanges, OptionLinks, OptionRemovalPlan, OrganizationAction, ShotOrganization, TagVocabulary } from '../shared/organization';
import { VIDEO_SAMPLE_SCHEME } from '../shared/shots';
import type { IngestionReceipt } from '../shared/ingestion';
import type { VideoFingerprint } from '../shared/shots';
import { ingestAttributes } from '../shared/ingestion';
import type { LibraryMetadata } from '../shared/library';
import { ingestionSignature } from './processingState';
import { attributesChanged, mergeAddedTags, receiptMatchesLibrary } from '../shared/clipState';

const draftKeyPattern = new RegExp(`^${VIDEO_SAMPLE_SCHEME}:[a-f0-9]{64}$`);

export interface ThumbnailDraft { digest: string; revision: number }
interface DraftRecord { thumbnailDraft?: ThumbnailDraft; ingestion?: IngestionReceipt; libraryBaseline?: ClipAttributes; pendingAttributes?: boolean; data: ShotOrganization; lastScannedAt: number; lastEditedAt: number; previousProjects?: string[]; clip?: { name: string; path: string } }
interface OrganizationState { version: 10; vocabulary: TagVocabulary; links: OptionLinks; drafts: Record<string, DraftRecord> }
export type LinkChanges = OptionLinkChanges;
const singleField = (field: string): field is 'identity' | 'series' | 'project' => field === 'identity' || field === 'series' || field === 'project';
const emptyState = (): OrganizationState => ({ version: 10, vocabulary: emptyVocabulary(), links: emptyLinks(), drafts: {} });
const plainRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function validLinks(value: unknown): value is OptionLinks {
    if (!plainRecord(value) || !plainRecord(value.identities) || !plainRecord(value.series) || !plainRecord(value.projects)) return false;
    const name = (item: unknown) => item === null || (typeof item === 'string' && !!item);
    return Object.values(value.identities).every(entry => plainRecord(entry) && typeof entry.code === 'string' && IDENTITY_CODE_PATTERN.test(entry.code)) &&
        Object.values(value.series).every(entry => plainRecord(entry) && name(entry.identity)) &&
        Object.values(value.projects).every(entry => plainRecord(entry) && name(entry.identity) && name(entry.series));
}
// The one value every clip with this option shares for another field, or null when they differ or have none.
function sharedValue(drafts: Record<string, DraftRecord>, field: 'series' | 'project', name: string, of: 'identity' | 'series') {
    const values = new Set(Object.values(drafts).filter(record => record.data[field] === name).flatMap(record => record.data[of] ? [record.data[of]] : []));
    return values.size === 1 ? [...values][0] : null;
}
/** Projects whose clips name more than one Identity, so their Identity could not be inferred. */
function mixedProjects(state: OrganizationState) {
    const identities = new Map<string, Set<string>>();
    for (const record of Object.values(state.drafts)) {
        if (!record.data.project || !record.data.identity) continue;
        identities.set(record.data.project, (identities.get(record.data.project) ?? new Set()).add(record.data.identity));
    }
    return [...identities].filter(([, set]) => set.size > 1).map(([name]) => name).sort();
}
/** Keeps the links in step with the option lists: every Identity has a code, every Series and Project a parent entry,
 * inferred from the clips that use it when it is first seen, and no link names a removed option. */
function reconcileLinks(state: OrganizationState) {
    const { vocabulary, drafts } = state;
    const links = state.links;
    for (const [field, key] of [['identity', 'identities'], ['series', 'series'], ['project', 'projects']] as const)
        for (const name of Object.keys(links[key])) if (!vocabulary[field].includes(name)) delete links[key][name];
    const codes = Object.values(links.identities).map(entry => entry.code);
    for (const name of vocabulary.identity) if (!links.identities[name]) { const code = suggestIdentityCode(name, codes); codes.push(code); links.identities[name] = { code }; }
    const identity = (value: string | null | undefined) => value && links.identities[value] ? value : null;
    for (const name of vocabulary.series) {
        links.series[name] ??= { identity: sharedValue(drafts, 'series', name, 'identity') };
        links.series[name].identity = identity(links.series[name].identity);
    }
    for (const name of vocabulary.project) {
        links.projects[name] ??= { identity: sharedValue(drafts, 'project', name, 'identity'), series: sharedValue(drafts, 'project', name, 'series') };
        const link = links.projects[name];
        link.identity = identity(link.identity);
        if (link.series && !links.series[link.series]) link.series = null;
        if (link.series && links.series[link.series].identity) link.identity = links.series[link.series].identity;
    }
}

export class OrganizationStore {
    onChange?: () => void;
    private state?: OrganizationState;
    private pending: Promise<unknown> = Promise.resolve();
    private scanTouches = new Map<string, { scannedAt: number; clip?: { name: string; path: string } }>();
    private vocabularyKey = '';
    private optionsRevision = 0;
    get vocabularyRevision() { return this.optionsRevision; }
    constructor(private path?: string, private now = () => Date.now(), private assertWritable?: () => Promise<void>) {}

    private serialize<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.pending.then(operation);
        this.pending = result.catch(() => undefined);
        return result;
    }

    private async load() {
        if (this.state) return this.state;
        let state: OrganizationState = emptyState();
        if (this.path) {
            try {
                state = JSON.parse(await readFile(this.path, 'utf8'));
                // Version 9 had no Series and no links between options. Links are inferred from the clips below.
                if ((state.version as number) === 9 && state.vocabulary) { state.version = 10; state.vocabulary.series = []; state.links = emptyLinks(); }
                if (state.version !== 10 || !validLinks(state.links) || !state.vocabulary || !state.drafts || typeof state.drafts !== 'object' || Array.isArray(state.drafts)) throw new Error('Invalid state');
                for (const field of TAG_FIELDS) {
                    if (!Array.isArray(state.vocabulary[field]) || state.vocabulary[field].some(value => typeof value !== 'string' || (field === 'tags' ? normalizeTag(value) : normalizeOption(value)) !== value)) throw new Error('Invalid vocabulary');
                }
                for (const [key, record] of Object.entries(state.drafts)) {
                    if (!draftKeyPattern.test(key) || !record || !Number.isFinite(record.lastScannedAt) || !Number.isFinite(record.lastEditedAt)) throw new Error('Invalid draft');
                    if (record.pendingAttributes !== undefined && typeof record.pendingAttributes !== 'boolean') throw new Error('Invalid pending attributes');
                    if (record.libraryBaseline !== undefined) record.libraryBaseline = validateClipAttributes(record.libraryBaseline);
                    if (record.thumbnailDraft !== undefined && (!record.thumbnailDraft || !/^[a-f0-9]{64}$/.test(record.thumbnailDraft.digest) || !Number.isFinite(record.thumbnailDraft.revision))) throw new Error('Invalid thumbnail draft');
                    if (record.ingestion?.thumbnailDigest !== undefined && !/^[a-f0-9]{64}$/.test(record.ingestion.thumbnailDigest)) throw new Error('Invalid thumbnail digest');
                    if (record.ingestion !== undefined && (!record.ingestion || typeof record.ingestion.libraryPath !== 'string' || !isAbsolute(record.ingestion.libraryPath) || record.ingestion.libraryPath.includes('\0') ||
                        !/^[a-f0-9]{64}$/.test(record.ingestion.signature) || typeof record.ingestion.ingestedAt !== 'string' || !Number.isFinite(Date.parse(record.ingestion.ingestedAt)))) throw new Error('Invalid processing record');
                    const data = record.data;
                    if (record.previousProjects !== undefined && (!Array.isArray(record.previousProjects) ||
                        record.previousProjects.some(value => typeof value !== 'string' || normalizeOption(value) !== value))) throw new Error('Invalid retained projects');
                    if (record.clip && (typeof record.clip.name !== 'string' || typeof record.clip.path !== 'string')) throw new Error('Invalid shot reference');
                    record.data = validateClipAttributes(data);
                }
                state.vocabulary.tags = [];
                reconcileLinks(state);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Could not read saved tags. Existing data has been preserved.');
            }
        }
        this.state = state;
        this.vocabularyKey = JSON.stringify([state.vocabulary.identity, state.vocabulary.series, state.vocabulary.project, state.links]);
        return state;
    }

    private async nextState() {
        const next = structuredClone(await this.load());
        for (const [key, touch] of this.scanTouches) {
            const record = next.drafts[key] ?? { data: emptyOrganization(), lastScannedAt: 0, lastEditedAt: 0 };
            record.lastScannedAt = touch.scannedAt;
            if (touch.clip) record.clip = touch.clip;
            next.drafts[key] = record;
        }
        return next;
    }

    flushScans() {
        return this.serialize(async () => {
            if (this.scanTouches.size) await this.save(await this.nextState());
        });
    }

    private async save(next: OrganizationState, validate: () => boolean = () => true) {
        if (!validate()) throw new Error('Selected shots are now locked.');
        next.vocabulary.tags = [];
        reconcileLinks(next);
        if (this.path) {
            await this.assertWritable?.();
            await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
            const temporary = `${this.path}.${randomUUID()}.tmp`;
            try {
                await writeFile(temporary, JSON.stringify(next) + '\n', { mode: 0o600, flush: true });
                if (!validate()) throw new Error('Selected shots are now locked.');
                await this.assertWritable?.();
                await rename(temporary, this.path);
            } finally { await unlink(temporary).catch(() => undefined); }
        }
        this.state = next;
        this.scanTouches.clear();
        const key = JSON.stringify([next.vocabulary.identity, next.vocabulary.series, next.vocabulary.project, next.links]);
        if (key !== this.vocabularyKey) { this.vocabularyKey = key; this.optionsRevision++; }
        this.onChange?.();
    }

    private options(state: OrganizationState): TagVocabulary {
        return { ...structuredClone(state.vocabulary), tags: [], links: { ...structuredClone(state.links), mixedProjects: mixedProjects(state) } };
    }

    /** Sets Identity codes and the parents of Series and Projects. Clips keep their own values. */
    setLinks(changes: LinkChanges) {
        return this.serialize(async () => {
            const next = await this.nextState();
            const { links, vocabulary } = next;
            const known = (field: 'identity' | 'series' | 'project', name: string | null) => {
                if (name !== null && !vocabulary[field].includes(name)) throw new Error(`${name} is no longer an option. Refresh and try again.`);
                return name;
            };
            for (const [name, code] of Object.entries(changes.identities ?? {})) { known('identity', name); links.identities[name] = { code: normalizeIdentityCode(code) }; }
            const codes = Object.entries(links.identities).map(([, entry]) => entry.code);
            const repeated = codes.find((code, index) => codes.indexOf(code) !== index);
            if (repeated) throw new Error(`Two Identities use the code ${repeated}. Give each its own code.`);
            for (const [name, identity] of Object.entries(changes.series ?? {})) { known('series', name); links.series[name] = { identity: known('identity', identity) }; }
            for (const [name, link] of Object.entries(changes.projects ?? {})) {
                known('project', name);
                const series = known('series', link.series);
                const parent = series ? links.series[series]?.identity ?? null : null;
                if (parent && link.identity && parent !== link.identity) throw new Error(`${series} belongs to ${parent}, not ${link.identity}.`);
                links.projects[name] = { identity: parent ?? known('identity', link.identity), series };
            }
            await this.save(next);
            return this.options(next);
        });
    }

    vocabulary() { return this.serialize(async () => this.options(await this.load())); }

    recordCount() { return this.serialize(async () => new Set([...Object.keys((await this.load()).drafts), ...this.scanTouches.keys()]).size); }

    reset() {
        return this.serialize(async () => {
            await this.save(emptyState());
        });
    }

    ingestion(fingerprint: VideoFingerprint) {
        return this.serialize(async () => structuredClone((await this.load()).drafts[organizationKey(fingerprint)]?.ingestion));
    }

    markIngested(fingerprint: VideoFingerprint, receipt: IngestionReceipt, published?: ClipAttributes) {
        return this.serialize(async () => {
            const next = await this.nextState();
            const record = next.drafts[organizationKey(fingerprint)];
            if (!record) throw new Error('Local draft no longer exists.');
            if (published) record.data = ingestAttributes(published);
            record.ingestion = structuredClone(receipt);
            record.pendingAttributes = false;
            record.libraryBaseline = ingestAttributes(record.data);
            delete record.thumbnailDraft;
            record.lastEditedAt = this.now();
            await this.save(next);
        });
    }

    scanned(fingerprint: VideoFingerprint, signal: AbortSignal, clip?: { name: string; path: string }) {
        return this.serialize(async () => {
            signal.throwIfAborted();
            const state = await this.load();
            signal.throwIfAborted();
            const key = organizationKey(fingerprint);
            const data = state.drafts[key]?.data ?? emptyOrganization();
            this.scanTouches.set(key, { scannedAt: this.now(), clip });
            const missingOptions = (data.identity && !state.vocabulary.identity.includes(data.identity)) ||
                (data.series && !state.vocabulary.series.includes(data.series)) ||
                (data.project && !state.vocabulary.project.includes(data.project));
            if (this.scanTouches.size >= 64 || missingOptions) {
                const next = await this.nextState();
                this.collectOptions(next.vocabulary, data);
                await this.save(next, () => !signal.aborted);
            }
            return structuredClone(data);
        });
    }

    update(fingerprints: VideoFingerprint[], change: OrganizationAction, validate: () => boolean) {
        return this.serialize(async () => {
            let action = validateOrganizationAction(change);
            const next = await this.nextState();
            if (singleField(action.field) && action.operation !== 'clear') {
                const value = action.value;
                const existing = next.vocabulary[action.field].find(option => option.toLocaleLowerCase() === value.toLocaleLowerCase());
                if (existing) action = { field: action.field, operation: action.operation as 'add' | 'remove', value: existing };
            }
            if (!validate()) throw new Error('Selected shots are now locked.');
            const keys = [...new Set(fingerprints.map(organizationKey))];
            if (!keys.length) throw new Error('Select a shot first.');
            for (const key of keys) {
                const record = next.drafts[key];
                if (!record) throw new Error('Draft unavailable. Refresh the source to retry.');
                if (action.field === 'all') { record.data = emptyAttributes(); delete record.previousProjects; }
                else if (action.operation === 'clear') {
                    if (action.field === 'tags') record.data.tags = [];
                    else if (action.field === 'series') delete record.data.series;
                    else record.data[action.field] = null;
                }
                else if (action.field === 'notes' || action.field === 'scene') record.data[action.field] = action.value;
                else if (action.field === 'shot' || action.field === 'sequence') record.data[action.field] = action.value;
                else if (action.field === 'take') record.data.take = action.value ? Number(action.value) : null;
                else if (action.field === 'camera') record.data.camera = action.value as ClipAttributes['camera'];
                else if (action.field === 'rank') record.data.rank = action.value as ClipAttributes['rank'] || null;
                else if (action.field === 'role') {
                    if (action.value) record.data.role = action.value as ClipRole; else delete record.data.role;
                }
                else if (action.field === 'primaryAudio') {
                    if (action.value) record.data.primaryAudio = true; else delete record.data.primaryAudio;
                }
                else if (action.field === 'series') {
                    if (action.operation === 'add') record.data.series = action.value;
                    else if (record.data.series === action.value) delete record.data.series;
                    if (action.operation === 'add') this.followLinks(next.links, record.data, 'series');
                }
                else if (action.field === 'identity' || action.field === 'project') {
                    if (action.operation === 'add') record.data[action.field] = action.value;
                    else if (record.data[action.field] === action.value) record.data[action.field] = null;
                    if (action.operation === 'add') this.followLinks(next.links, record.data, action.field);
                } else {
                    record.data[action.field] = action.operation === 'add'
                        ? [...new Set([...record.data[action.field], action.value])]
                        : record.data[action.field].filter(tag => tag !== action.value);
                }
                record.lastEditedAt = this.now();
                record.pendingAttributes = attributesChanged(record.data, record.libraryBaseline);
            }
            if ((singleField(action.field) || action.field === 'tags') && action.operation === 'add') {
                next.vocabulary[action.field] = [...new Set([...next.vocabulary[action.field], action.value])].sort();
            }
            await this.save(next, validate);
            return { drafts: Object.fromEntries(keys.map(key => [key, structuredClone(next.drafts[key].data)])), vocabulary: this.options(next) };
        });
    }

    restore(entries: { fingerprint: VideoFingerprint; attributes: ClipAttributes }[], validate: () => boolean) {
        return this.serialize(async () => {
            const next = await this.nextState();
            if (!validate()) throw new Error('Selected shots changed. Try Revert again.');
            const keys: string[] = [];
            for (const entry of entries) {
                const key = organizationKey(entry.fingerprint);
                const record = next.drafts[key];
                if (!record) throw new Error('Local attributes are unavailable. Refresh the source to retry.');
                record.data = validateClipAttributes(entry.attributes);
                record.pendingAttributes = false;
                record.libraryBaseline = ingestAttributes(entry.attributes);
                delete record.thumbnailDraft;
                delete record.previousProjects;
                record.lastEditedAt = this.now();
                this.collectOptions(next.vocabulary, record.data);
                keys.push(key);
            }
            await this.save(next, validate);
            return { drafts: Object.fromEntries(keys.map(key => [key, structuredClone(next.drafts[key].data)])), vocabulary: this.options(next) };
        });
    }

    clearOptions() {
        return this.serialize(async () => {
            const next = await this.nextState();
            next.vocabulary = emptyVocabulary();
            await this.save(next);
        });
    }

    draftsFor(fingerprints: VideoFingerprint[]) {
        return this.serialize(async () => {
            const state = await this.load();
            return Object.fromEntries(fingerprints.map(fingerprint => {
                const key = organizationKey(fingerprint);
                return [key, state.drafts[key] ? structuredClone(state.drafts[key]) : undefined];
            }));
        });
    }

    /**
     * The Library can disappear while its source clip remains in Import. Keep the
     * local working record in that case; only the remote baseline and receipt are
     * no longer valid. Clear Cache and retention are the only operations that
     * remove the record itself.
     */
    markLibraryDeleted(fingerprints: VideoFingerprint[]) {
        return this.serialize(async () => {
            const next = await this.nextState();
            for (const fingerprint of fingerprints) {
                const record = next.drafts[organizationKey(fingerprint)];
                if (!record) continue;
                const localEdit = record.pendingAttributes === true ||
                    (record.libraryBaseline !== undefined && attributesChanged(record.data, record.libraryBaseline));
                delete record.libraryBaseline;
                delete record.ingestion;
                // Preserve an uncommitted local edit even though there is no
                // longer a remote baseline to compare it with. If the same ID
                // reappears on a later refresh, syncLibrary will retain it.
                record.pendingAttributes = localEdit;
                record.lastEditedAt = this.now();
            }
            await this.save(next);
        });
    }

    matchesDrafts(expected: Record<string, ShotOrganization>, thumbnails?: Record<string, ThumbnailDraft | undefined>) {
        return Object.entries(expected).every(([key, data]) => JSON.stringify(this.state?.drafts[key]?.data) === JSON.stringify(data)) &&
            (!thumbnails || Object.entries(thumbnails).every(([key, draft]) => JSON.stringify(this.state?.drafts[key]?.thumbnailDraft) === JSON.stringify(draft)));
    }

    setThumbnailDraft(fingerprint: VideoFingerprint, draft: ThumbnailDraft | undefined, validate: () => boolean) {
        return this.serialize(async () => {
            const next = await this.nextState();
            const record = next.drafts[organizationKey(fingerprint)];
            if (!record) throw new Error('Local draft is unavailable. Refresh the Library.');
            record.thumbnailDraft = draft;
            record.lastEditedAt = this.now();
            await this.save(next, validate);
        });
    }

    clearThumbnailDrafts() {
        return this.serialize(async () => {
            const next = await this.nextState();
            for (const record of Object.values(next.drafts)) delete record.thumbnailDraft;
            await this.save(next);
        });
    }

    prepareLibraryCache(entries: LibraryMetadata[]) {
        return this.serialize(async () => {
            const next = await this.nextState();
            for (const metadata of entries) {
                const key = organizationKey(metadata.fingerprint);
                const data = ingestAttributes(metadata);
                const record = next.drafts[key] ?? { data, libraryBaseline: ingestAttributes(metadata), pendingAttributes: false,
                    lastEditedAt: 0, lastScannedAt: 0, clip: { name: metadata.originalFilename, path: '' } };
                record.lastScannedAt = this.now();
                next.drafts[key] = record;
                this.collectOptions(next.vocabulary, record.data);
            }
            if (entries.length) await this.save(next);
        });
    }

    syncLibrary(entries: LibraryMetadata[], validate: () => boolean = () => true, libraryPath?: string) {
        return this.serialize(async () => {
            const next = await this.nextState();
            for (const metadata of entries) {
                const key = organizationKey(metadata.fingerprint);
                const previous = next.drafts[key];
                // Older drafts have no explicit dirty bit: retain edited values conservatively.
                const pending = previous && (previous.pendingAttributes ?? previous.lastEditedAt > 0);
                const record = previous ?? { data: emptyOrganization(), lastScannedAt: 0, lastEditedAt: 0 };
                if (!pending) record.data = ingestAttributes(metadata);
                else if (record.libraryBaseline) {
                    record.data.tags = mergeAddedTags(record.data.tags, record.libraryBaseline.tags, metadata.tags);
                }
                record.pendingAttributes = attributesChanged(record.data, metadata);
                record.libraryBaseline = ingestAttributes(metadata);
                if (!pending && receiptMatchesLibrary(record.ingestion, libraryPath ?? null) && record.ingestion?.thumbnailDigest) {
                    record.ingestion.signature = ingestionSignature(metadata, record.ingestion.thumbnailDigest);
                }
                record.lastScannedAt = this.now();
                record.clip ??= { name: metadata.originalFilename, path: '' };
                next.drafts[key] = record;
                this.collectOptions(next.vocabulary, record.data);
            }
            await this.save(next, validate);
        });
    }

    private removalPlan(state: OrganizationState, removals: TagVocabulary, active: Set<string>): OptionRemovalPlan {
        const clips: OptionRemovalPlan['clips'] = [];
        const versions: unknown[] = [];
        for (const [key, record] of Object.entries(state.drafts).sort(([a], [b]) => a.localeCompare(b))) {
            const removed = emptyVocabulary();
            removed.identity = record.data.identity && removals.identity.includes(record.data.identity) ? [record.data.identity] : [];
            removed.series = record.data.series && removals.series.includes(record.data.series) ? [record.data.series] : [];
            removed.project = [...new Set([...(record.data.project ? [record.data.project] : []), ...(record.previousProjects ?? [])])].filter(value => removals.project.includes(value));
            removed.tags = record.data.tags.filter(value => removals.tags.includes(value));
            if (!TAG_FIELDS.some(field => removed[field].length)) continue;
            clips.push({ key, name: record.clip?.name ?? `Saved shot ${key.slice(-12)}`, path: record.clip?.path, status: active.has(key) ? 'active' : 'saved', removals: removed });
            versions.push([key, record.data, record.previousProjects, record.clip]);
        }
        return { clips, reviewToken: createHash('sha256').update(JSON.stringify([removals, versions, clips.map(clip => clip.status)])).digest('hex') };
    }

    previewOptions(value: unknown, active = new Set<string>()) {
        return this.serialize(async () => this.removalPlan(await this.nextState(), validateOptionRemovals(value), active));
    }

    removeOptions(value: unknown, reviewToken: string, validate: () => boolean = () => true, active = new Set<string>()) {
        return this.serialize(async () => {
            const removals = validateOptionRemovals(value);
            const next = await this.nextState();
            const plan = this.removalPlan(next, removals, active);
            if (plan.reviewToken !== reviewToken) throw Object.assign(new Error('Affected shots changed. Review the removal again.'), { statusCode: 409 });
            for (const field of TAG_FIELDS) {
                const deleted = new Set(removals[field]);
                next.vocabulary[field] = next.vocabulary[field].filter(option => !deleted.has(option));
            }
            for (const { key } of plan.clips) {
                const record = next.drafts[key];
                if (record.data.identity && removals.identity.includes(record.data.identity)) record.data.identity = null;
                if (record.data.project && removals.project.includes(record.data.project)) record.data.project = null;
                if (record.data.series && removals.series.includes(record.data.series)) delete record.data.series;
                record.data.tags = record.data.tags.filter(value => !removals.tags.includes(value));
                if (record.previousProjects) record.previousProjects = record.previousProjects.filter(value => !removals.project.includes(value));
                record.lastEditedAt = this.now();
                record.pendingAttributes = attributesChanged(record.data, record.libraryBaseline);
            }
            await this.save(next, validate);
            return { vocabulary: this.options(next), drafts: Object.fromEntries(Object.entries(next.drafts).map(([key, record]) => [key, structuredClone(record.data)])) };
        });
    }

    /** After a clip picks an option, fills in or clears the related fields from the stored links:
     * a Project brings its Identity and Series, a Series its Identity, and an Identity clears a Series or Project of another Identity. */
    private followLinks(links: OptionLinks, data: ShotOrganization, field: 'identity' | 'series' | 'project') {
        if (field === 'project' && data.project && links.projects[data.project]) {
            const link = links.projects[data.project];
            if (link.identity) data.identity = link.identity;
            if (link.series) data.series = link.series; else if (link.identity) delete data.series;
            return;
        }
        if (field === 'series' && data.series && links.series[data.series]) {
            const identity = links.series[data.series].identity;
            if (identity) data.identity = identity;
            const project = data.project ? links.projects[data.project] : undefined;
            if (project?.series && project.series !== data.series) data.project = null;
            return;
        }
        if (field === 'identity' && data.identity) {
            const series = data.series ? links.series[data.series] : undefined;
            if (series?.identity && series.identity !== data.identity) delete data.series;
            const project = data.project ? links.projects[data.project] : undefined;
            if (project?.identity && project.identity !== data.identity) data.project = null;
        }
    }

    private collectOptions(vocabulary: TagVocabulary, data: ShotOrganization) {
        for (const field of TAG_FIELDS) {
            const values = field === 'tags' ? data.tags : data[field] ? [data[field]] : [];
            vocabulary[field] = [...new Set([...vocabulary[field], ...values])].sort();
        }
    }

    // Run at session end, after scans have had the opportunity to renew returning drafts.
    prune() {
        return this.serialize(async () => {
            const next = await this.nextState();
            const cutoff = this.now() - DRAFT_RETENTION_DAYS * 86400000;
            let removed = 0;
            for (const [key, record] of Object.entries(next.drafts)) {
                const lastUse = Math.max(record.lastScannedAt, record.lastEditedAt,
                    record.ingestion ? Date.parse(record.ingestion.ingestedAt) : 0);
                if (lastUse <= cutoff) { delete next.drafts[key]; removed++; }
            }
            if (removed) await this.save(next);
            return removed;
        });
    }
}
