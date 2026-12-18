import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { DRAFT_RETENTION_DAYS, emptyAttributes, emptyLinks, emptyOrganization, emptyVocabulary, brandKey, normalizeBrand, normalizeOption, normalizeTag, organizationKey, TAG_FIELDS, validateClipAttributes, validateOptionRemovals, validateOrganizationAction } from '../shared/organization';
import type { ClipAttributes, ClipRole, KeyAudio, OptionLinks, OptionRemovalPlan, OptionRemovals, OrganizationAction, ShotOrganization, TagVocabulary } from '../shared/organization';
import { VIDEO_SAMPLE_SCHEME } from '../shared/shots';
import type { IngestionReceipt } from '../shared/ingestion';
import type { VideoFingerprint } from '../shared/shots';
import { ingestAttributes } from '../shared/ingestion';
import type { LibraryMetadata } from '../shared/library';
import { ingestionSignature } from './processingState';
import { attributesChanged, mergeAddedTags, receiptMatchesLibrary } from '../shared/clipState';

const draftKeyPattern = new RegExp(`^${VIDEO_SAMPLE_SCHEME}:[a-f0-9]{64}$`);

export interface ThumbnailDraft { digest: string; revision: number }
interface DraftRecord { thumbnailDraft?: ThumbnailDraft; ingestion?: IngestionReceipt; libraryBaseline?: ClipAttributes; pendingAttributes?: boolean; data: ShotOrganization; lastScannedAt: number; lastEditedAt: number; previousProductions?: string[]; clip?: { name: string; path: string } }
interface OrganizationState { version: 12; vocabulary: TagVocabulary; links: OptionLinks; drafts: Record<string, DraftRecord> }
const singleField = (field: string): field is 'brand' | 'series' | 'production' => field === 'brand' || field === 'series' || field === 'production';
const emptyState = (): OrganizationState => ({ version: 12, vocabulary: emptyVocabulary(), links: emptyLinks(), drafts: {} });
const plainRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function validLinks(value: unknown): value is OptionLinks {
    if (!plainRecord(value) || !plainRecord(value.series) || !plainRecord(value.productions)) return false;
    const name = (item: unknown) => typeof item === 'string' && !!item;
    const brands = (item: unknown) => Array.isArray(item) && item.every(name);
    return Object.values(value.series).every(entry => plainRecord(entry) && brands(entry.brands)) &&
        Object.values(value.productions).every(entry => plainRecord(entry) && brands(entry.brands) && (entry.series === null || name(entry.series)));
}
// Version 10 named Brand identity and Production project. Renames the option lists, the codes and links,
// and each draft's retained Productions. Drafts' attributes are read through validateClipAttributes.
function migrateToBrandAndProduction(state: Record<string, unknown>) {
    const vocabulary = state.vocabulary as Record<string, unknown> | undefined, links = state.links as Record<string, unknown> | undefined;
    const rename = (item: unknown, from: string, to: string) => {
        if (!plainRecord(item) || !(from in item)) return;
        if (!(to in item)) item[to] = item[from];
        delete item[from];
    };
    rename(vocabulary, 'identity', 'brand');
    rename(vocabulary, 'project', 'production');
    rename(links, 'identities', 'brands');
    rename(links, 'projects', 'productions');
    if (plainRecord(links)) for (const group of [links.series, links.productions]) if (plainRecord(group)) for (const entry of Object.values(group)) rename(entry, 'identity', 'brand');
    if (plainRecord(state.drafts)) for (const record of Object.values(state.drafts)) rename(record, 'previousProjects', 'previousProductions');
    state.version = 11;
}
// The signature 0.17 and earlier computed, with identity and project in brand's and production's places.
function legacySignature(attributes: ClipAttributes, thumbnailDigest: string) {
    const state = Object.fromEntries(Object.entries(ingestAttributes(attributes)).map(([key, value]) =>
        [key === 'brand' ? 'identity' : key === 'production' ? 'project' : key, value]));
    return createHash('sha256').update(JSON.stringify([state, thumbnailDigest])).digest('hex');
}
// The signature 0.19 and earlier computed for a clip whose Dialogue key audio was stored as primaryAudio.
function primaryAudioSignature(attributes: ClipAttributes, thumbnailDigest: string) {
    const state = Object.fromEntries(Object.entries(ingestAttributes(attributes)).map(([key, value]) =>
        key === 'keyAudio' ? ['primaryAudio', true] : [key, value]));
    return createHash('sha256').update(JSON.stringify([state, thumbnailDigest])).digest('hex');
}
// The one value every clip with this option shares for another field, or null when they differ or have none.
function sharedValue(drafts: Record<string, DraftRecord>, field: 'series' | 'production', name: string, of: 'brand' | 'series') {
    const values = new Set(Object.values(drafts).filter(record => record.data[field] === name).flatMap(record => record.data[of] ? [record.data[of]] : []));
    return values.size === 1 ? [...values][0] : null;
}
// Whether Configuration takes this clip's Series or Production out of the clip's Brand, or out of No Brand.
function unlinked(removals: OptionRemovals, data: ShotOrganization, field: 'series' | 'production') {
    return !!data[field] && !!removals.unlinks?.some(unlink => unlink.field === field && unlink.name === data[field] && unlink.brand === (data.brand ?? null));
}
/** Keeps the links in step with the option lists and the clips. No link names a removed option, a Production's
 * Series is inferred from its clips when it is first seen, and a clip's Series and Production belong to its Brand,
 * so changing a clip's Brand adds them to the new one. Configuration takes them out of a Brand again. */
function reconcileLinks(state: OrganizationState) {
    const { vocabulary, drafts, links } = state;
    for (const [field, key] of [['series', 'series'], ['production', 'productions']] as const)
        for (const name of Object.keys(links[key])) if (!vocabulary[field].includes(name)) delete links[key][name];
    const known = (brands: string[]) => [...new Set(brands.filter(brand => vocabulary.brand.includes(brand)))].sort();
    for (const name of vocabulary.series) links.series[name] = { brands: known(links.series[name]?.brands ?? []) };
    for (const name of vocabulary.production) {
        const link = links.productions[name] ??= { brands: [], series: sharedValue(drafts, 'production', name, 'series') };
        link.brands = known(link.brands);
        if (link.series && !links.series[link.series]) link.series = null;
    }
    for (const { data } of Object.values(drafts)) {
        if (!data.brand || !vocabulary.brand.includes(data.brand)) continue;
        for (const link of [data.series ? links.series[data.series] : undefined, data.production ? links.productions[data.production] : undefined])
            if (link && !link.brands.includes(data.brand)) link.brands = [...link.brands, data.brand].sort();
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
                if ((state.version as number) === 9 && state.vocabulary) { (state.version as number) = 10; state.vocabulary.series = []; state.links = emptyLinks(); }
                const renamedKeys = (state.version as number) === 10;
                if (renamedKeys) migrateToBrandAndProduction(state as unknown as Record<string, unknown>);
                // Version 11 stored a four-letter code for each Brand, and one Brand for each Series and Production.
                // A Brand's key now comes from its label, and a Series or Production can belong to several Brands.
                if ((state.version as number) === 11 && plainRecord(state.links)) {
                    const links = state.links as unknown as Record<string, unknown>;
                    delete links.brands;
                    for (const group of [links.series, links.productions]) if (plainRecord(group)) for (const entry of Object.values(group)) {
                        if (!plainRecord(entry) || !('brand' in entry)) continue;
                        entry.brands = typeof entry.brand === 'string' && entry.brand ? [entry.brand] : [];
                        delete entry.brand;
                    }
                    (state.version as number) = 12;
                }
                if (state.version !== 12 || !validLinks(state.links) || !state.vocabulary || !state.drafts || typeof state.drafts !== 'object' || Array.isArray(state.drafts)) throw new Error('Invalid state');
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
                    if (record.previousProductions !== undefined && (!Array.isArray(record.previousProductions) ||
                        record.previousProductions.some(value => typeof value !== 'string' || normalizeOption(value) !== value))) throw new Error('Invalid retained productions');
                    if (record.clip && (typeof record.clip.name !== 'string' || typeof record.clip.path !== 'string')) throw new Error('Invalid shot reference');
                    record.data = validateClipAttributes(data);
                    // A receipt's signature hashes the attributes with their key names. One that matched its baseline
                    // under the old names is re-signed under the new ones; a stale receipt stays stale.
                    if (renamedKeys && record.ingestion?.thumbnailDigest && record.libraryBaseline &&
                        record.ingestion.signature === legacySignature(record.libraryBaseline, record.ingestion.thumbnailDigest))
                        record.ingestion.signature = ingestionSignature(record.libraryBaseline, record.ingestion.thumbnailDigest);
                    // Primary audio became Dialogue key audio in 0.20. A receipt signed with the old flag is re-signed the same way.
                    if (record.ingestion?.thumbnailDigest && record.libraryBaseline?.keyAudio === 'dialogue' &&
                        record.ingestion.signature === primaryAudioSignature(record.libraryBaseline, record.ingestion.thumbnailDigest))
                        record.ingestion.signature = ingestionSignature(record.libraryBaseline, record.ingestion.thumbnailDigest);
                }
                state.vocabulary.tags = [];
                reconcileLinks(state);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Could not read saved tags. Existing data has been preserved.');
            }
        }
        this.state = state;
        this.vocabularyKey = JSON.stringify([state.vocabulary.brand, state.vocabulary.series, state.vocabulary.production, state.links]);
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
        const key = JSON.stringify([next.vocabulary.brand, next.vocabulary.series, next.vocabulary.production, next.links]);
        if (key !== this.vocabularyKey) { this.vocabularyKey = key; this.optionsRevision++; }
        this.onChange?.();
    }

    private options(state: OrganizationState): TagVocabulary {
        return { ...structuredClone(state.vocabulary), tags: [], links: structuredClone(state.links) };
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
            const missingOptions = (data.brand && !state.vocabulary.brand.includes(data.brand)) ||
                (data.series && !state.vocabulary.series.includes(data.series)) ||
                (data.production && !state.vocabulary.production.includes(data.production));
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
                // A new Brand's name must give it a key. One named before 0.19 can still be applied as it is.
                else if (action.field === 'brand' && action.operation === 'add') action = { ...action, value: normalizeBrand(action.value) };
                // Each Brand's key names its files elsewhere, so no two Brands may share one.
                const key = action.field === 'brand' && action.operation === 'add' ? brandKey(action.value) : null;
                const clash = key && next.vocabulary.brand.find(option => option !== action.value && brandKey(option) === key);
                if (clash) throw new Error(`${action.value} would have the same key as ${clash} (${key}). Use ${clash}, or another name.`);
            }
            if (!validate()) throw new Error('Selected shots are now locked.');
            const keys = [...new Set(fingerprints.map(organizationKey))];
            if (!keys.length) throw new Error('Select a shot first.');
            for (const key of keys) {
                const record = next.drafts[key];
                if (!record) throw new Error('Draft unavailable. Refresh the source to retry.');
                if (action.field === 'all') { record.data = emptyAttributes(); delete record.previousProductions; }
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
                else if (action.field === 'keyAudio') {
                    if (action.value) record.data.keyAudio = action.value as KeyAudio; else delete record.data.keyAudio;
                }
                else if (action.field === 'series') {
                    if (action.operation === 'add') record.data.series = action.value;
                    else if (record.data.series === action.value) delete record.data.series;
                    if (action.operation === 'add') this.followLinks(next.links, record.data, 'series');
                }
                else if (action.field === 'brand' || action.field === 'production') {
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
                delete record.previousProductions;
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

    private removalPlan(state: OrganizationState, removals: OptionRemovals, active: Set<string>): OptionRemovalPlan {
        const clips: OptionRemovalPlan['clips'] = [];
        const versions: unknown[] = [];
        for (const [key, record] of Object.entries(state.drafts).sort(([a], [b]) => a.localeCompare(b))) {
            const removed = emptyVocabulary();
            removed.brand = record.data.brand && removals.brand.includes(record.data.brand) ? [record.data.brand] : [];
            removed.series = record.data.series && (removals.series.includes(record.data.series) || unlinked(removals, record.data, 'series')) ? [record.data.series] : [];
            removed.production = [...new Set([...(record.data.production ? [record.data.production] : []), ...(record.previousProductions ?? [])])].filter(value => removals.production.includes(value));
            if (unlinked(removals, record.data, 'production') && !removed.production.includes(record.data.production!)) removed.production.push(record.data.production!);
            removed.tags = record.data.tags.filter(value => removals.tags.includes(value));
            if (!TAG_FIELDS.some(field => removed[field].length)) continue;
            clips.push({ key, name: record.clip?.name ?? `Saved shot ${key.slice(-12)}`, path: record.clip?.path, status: active.has(key) ? 'active' : 'saved', removals: removed });
            versions.push([key, record.data, record.previousProductions, record.clip]);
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
                if (record.data.production && (removals.production.includes(record.data.production) || unlinked(removals, record.data, 'production'))) record.data.production = null;
                if (record.data.series && (removals.series.includes(record.data.series) || unlinked(removals, record.data, 'series'))) delete record.data.series;
                if (record.data.brand && removals.brand.includes(record.data.brand)) record.data.brand = null;
                record.data.tags = record.data.tags.filter(value => !removals.tags.includes(value));
                if (record.previousProductions) record.previousProductions = record.previousProductions.filter(value => !removals.production.includes(value));
                record.lastEditedAt = this.now();
                record.pendingAttributes = attributesChanged(record.data, record.libraryBaseline);
            }
            // A Series or Production taken out of its last Brand, and no longer named by any clip, is removed.
            for (const { brand, field, name } of removals.unlinks ?? []) {
                const link = field === 'series' ? next.links.series[name] : next.links.productions[name];
                if (link) link.brands = link.brands.filter(value => value !== brand);
                if ((link && link.brands.length) || Object.values(next.drafts).some(record => record.data[field] === name)) continue;
                next.vocabulary[field] = next.vocabulary[field].filter(option => option !== name);
                if (field === 'production') for (const record of Object.values(next.drafts))
                    if (record.previousProductions?.includes(name)) record.previousProductions = record.previousProductions.filter(value => value !== name);
            }
            await this.save(next, validate);
            return { vocabulary: this.options(next), drafts: Object.fromEntries(Object.entries(next.drafts).map(([key, record]) => [key, structuredClone(record.data)])) };
        });
    }

    /** After a clip picks an option, fills in the related fields from the stored links: a Production brings its Series,
     * and a Production or Series of only one Brand brings that Brand when the clip has none. A Series clears a Production
     * of another Series. A new Brand keeps the clip's Series and Production, and saving adds them to that Brand. */
    private followLinks(links: OptionLinks, data: ShotOrganization, field: 'brand' | 'series' | 'production') {
        const only = (link: { brands: string[] } | undefined) => link?.brands.length === 1 ? link.brands[0] : null;
        if (field === 'production' && data.production && links.productions[data.production]) {
            const link = links.productions[data.production];
            data.brand ??= only(link);
            if (link.series) data.series = link.series;
        }
        if (field === 'series' && data.series) {
            data.brand ??= only(links.series[data.series]);
            const production = data.production ? links.productions[data.production] : undefined;
            if (production?.series && production.series !== data.series) data.production = null;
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
