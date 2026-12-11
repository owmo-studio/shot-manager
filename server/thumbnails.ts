import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readdir, realpath, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { constants } from 'node:fs';
import { join } from "node:path";
import { promisify } from "node:util";
import { readSmallFile } from "./discovery";
import { mediaFileIdentity, VideoFingerprintStore } from "./fingerprints";
import type { VideoMetadata } from "../shared/shots";
import { viewingProfile } from "../shared/viewing";
import { loadViewingLuts } from "./viewing";

const execute = promisify(execFile);
// A light speaker with two sound waves on a dark ground, as FFmpeg geq luma for a 480x270 frame.
const audioIcon = '31+169*gt(between(X,190,215)*between(Y,115,155)+between(X,215,245)*gte(Y,115-(X-215)*0.8333)*lte(Y,155+(X-215)*0.8333)' +
    '+gt(X,252)*lt(abs(Y-135),0.9*(X-245))*(between(hypot(X-245,Y-135),20,27)+between(hypot(X-245,Y-135),38,45)),0)';
const maximumImageBytes = 2 * 1024 * 1024;
export const DEFAULT_THUMBNAIL_CACHE_EXPIRY_DAYS = 90;
const cacheFilename = /^[a-f0-9]{64}(?:\.jpg|\.[a-f0-9-]{36}\.tmp)$/;

export async function inspectThumbnailCache(directory: string, clear = false) {
    const summary = { bytes: 0, files: 0 };
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return summary;
        throw error;
    }
    for (const entry of entries) {
        if (!entry.isFile() || !cacheFilename.test(entry.name)) continue;
        const path = join(directory, entry.name);
        try {
            const info = await lstat(path);
            if (!info.isFile()) continue;
            if (clear) await unlink(path);
            else { summary.bytes += info.size; summary.files += 1; }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
    }
    return summary;
}

export async function pruneThumbnailCache(cacheDirectory: string, expiryDays = DEFAULT_THUMBNAIL_CACHE_EXPIRY_DAYS, now = Date.now()) {
    if (!Number.isFinite(expiryDays) || expiryDays <= 0) throw new Error("Cache expiry must be a positive number of days");
    const cutoff = now - expiryDays * 24 * 60 * 60 * 1000;
    const result = { removed: 0, failed: 0 };
    let entries;
    try {
        entries = await readdir(cacheDirectory, { withFileTypes: true });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return result;
        throw error;
    }
    for (const entry of entries) {
        if (!entry.isFile() || !/^[a-f0-9]{64}(?:\.jpg|\.[a-f0-9-]{36}\.tmp)$/.test(entry.name)) continue;
        const path = join(cacheDirectory, entry.name);
        try {
            const info = await lstat(path);
            if (!info.isFile() || info.mtimeMs > cutoff) continue;
            await unlink(path);
            result.removed += 1;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") result.failed += 1;
        }
    }
    return result;
}

export function isJpeg(bytes: Buffer): boolean {
    return bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 &&
        bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9;
}

const customPreviewKey = (transform: string, fingerprint: string) => `custom-preview-rec709-sampled-v4:${transform}:${fingerprint}`;

// Existing manual captures used these shipped transform digests in their cache keys.
// A chosen frame belongs to the clip even when the user changes or removes a LUT.
function customTransform(metadata?: VideoMetadata) {
    const profile = metadata && viewingProfile(metadata);
    if (profile === 'sony-slog3-cine') return '79f33e0dba22f5e2e9710ef58c6ca3d331304a6dc2b66b5ed5047145acc37a4d';
    if (profile === 'apple-log') return 'dbe58994751c1ef3e9d6220fd2f5829a84b6dea2b14a26ff194c1d4c133d53bb';
    return 'passthrough';
}

export class ThumbnailQueue {
    private pending: Promise<void> = Promise.resolve();
    private shutdown = new AbortController();
    private active?: { signal: AbortSignal; run: Promise<void> };
    private cacheDirectory: string;
    private legacyLocations = new Map<string, { input: string; sourceIdentity: string }[]>();

    constructor(cacheDirectory: string, private fingerprints = new VideoFingerprintStore(), private assertWritable?: () => Promise<void>, private viewingLuts = loadViewingLuts()) {
        this.cacheDirectory = cacheDirectory;
    }

    async clearCache() {
        await this.assertWritable?.();
        this.shutdown.abort();
        await this.pending;
        this.legacyLocations.clear();
        try { return await inspectThumbnailCache(this.cacheDirectory, true); }
        finally { this.shutdown = new AbortController(); }
    }

    cacheSummary() { return inspectThumbnailCache(this.cacheDirectory); }

    async touch(input: string, sourceIdentity: string, metadata?: VideoMetadata) {
        await this.assertWritable?.();
        const paths = await this.cachePaths(input, sourceIdentity, metadata, this.shutdown.signal);
        const now = new Date();
        for (const path of [paths.custom, paths.generated, ...paths.legacyCustom, ...paths.legacyGenerated]) {
            try { if ((await lstat(path)).isFile()) await utimes(path, now, now); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        }
    }

    rememberLegacyLocation(identity: string, input: string, sourceIdentity: string) {
        const locations = this.legacyLocations.get(identity) ?? [];
        if (!locations.some((location) => location.input === input && location.sourceIdentity === sourceIdentity)) {
            locations.push({ input, sourceIdentity });
            this.legacyLocations.set(identity, locations.slice(-8));
        }
        if (this.legacyLocations.size > 1024) this.legacyLocations.delete(this.legacyLocations.keys().next().value!);
    }

    private async cachePaths(input: string, sourceIdentity: string, metadata: VideoMetadata | undefined, signal: AbortSignal) {
        const info = await stat(input);
        if (!info.isFile()) throw new Error("Original video is unavailable.");
        const fingerprint = await this.fingerprints.identify(input, signal);
        const digest = fingerprint.value;
        const profile = metadata ? viewingProfile(metadata) : null;
        let lut = profile ? (await this.viewingLuts).get(profile) : undefined;
        // FFmpeg opens the LUT by path. Never cache new file contents under the startup table's fingerprint.
        if (lut && await stat(lut.path).then(mediaFileIdentity, () => null) !== lut.identity) lut = undefined;
        const transform = lut?.table.fingerprint ?? "passthrough";
        const filename = (key: string) => join(this.cacheDirectory, `${createHash("sha256").update(key).digest("hex")}.jpg`);
        const identity = mediaFileIdentity(info);
        const legacy = [{ input, sourceIdentity }, ...(this.legacyLocations.get(identity) ?? [])];
        return {
            identity,
            fingerprint,
            ctimeMs: info.ctimeMs,
            lutPath: lut?.path,
            custom: filename(customPreviewKey(customTransform(metadata), digest)),
            generated: filename(`first-frame-rec709-sampled-v4:${transform}:480x270:${digest}`),
            legacyCustom: legacy.map((location) => filename(`custom-preview-rec709-v2:${transform}:${location.sourceIdentity}:${location.input}:${identity}`)),
            legacyGenerated: legacy.map((location) => filename(`first-frame-rec709-v2:${transform}:480x270:${location.sourceIdentity}:${location.input}:${identity}`)),
        };
    }

    private async cachedImage(path: string, legacy: string[]) {
        for (const candidate of [path, ...legacy]) {
            try {
                const bytes = await readSmallFile(candidate, maximumImageBytes);
                if (!isJpeg(bytes)) continue;
                // Promote old cache entries without replacing an existing content-based capture.
                if (candidate !== path) await link(candidate, path).catch(() => undefined);
                return bytes;
            } catch {}
        }
        return null;
    }

    private async customPath(input: string, sourceIdentity: string, metadata?: VideoMetadata) {
        return (await this.cachePaths(input, sourceIdentity, metadata, new AbortController().signal)).custom;
    }

    customImage(input: string, sourceIdentity: string, metadata?: VideoMetadata) {
        return this.readImage(input, sourceIdentity, metadata, true);
    }

    image(input: string, sourceIdentity: string, metadata?: VideoMetadata) {
        return this.readImage(input, sourceIdentity, metadata, false);
    }

    private async readImage(input: string, sourceIdentity: string, metadata: VideoMetadata | undefined, customOnly: boolean): Promise<string | null> {
        try {
        const paths = await this.cachePaths(input, sourceIdentity, metadata, new AbortController().signal);
            const bytes = await this.cachedImage(paths.custom, paths.legacyCustom) ??
                (customOnly ? null : await this.cachedImage(paths.generated, paths.legacyGenerated));
            const current = await stat(input);
            if (mediaFileIdentity(current) !== paths.identity || current.ctimeMs !== paths.ctimeMs) return null;
            return bytes ? `data:image/jpeg;base64,${bytes.toString("base64")}` : null;
        } catch { return null; }
    }

    async setCustomImage(input: string, sourceIdentity: string, dataUrl: string, validate: () => Promise<boolean>, metadata?: VideoMetadata) {
        const path = await this.customPath(input, sourceIdentity, metadata);
        if (!await validate()) throw new Error("Source changed while updating the thumbnail.");
        const match = /^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
        const bytes = match ? Buffer.from(match[1], "base64") : Buffer.alloc(0);
        if (bytes.length > maximumImageBytes || !isJpeg(bytes)) throw Object.assign(new Error("Invalid thumbnail image."), { statusCode: 400 });
        await this.assertWritable?.();
        await mkdir(this.cacheDirectory, { recursive: true, mode: 0o700 });
        const temporaryPath = path.replace(/\.jpg$/, `.${randomUUID()}.tmp`);
        try {
            await writeFile(temporaryPath, bytes, { mode: 0o600, flush: true });
            if (!await validate() || await this.customPath(input, sourceIdentity, metadata) !== path) throw new Error("Source changed while saving the thumbnail.");
            await this.assertWritable?.();
            await rename(temporaryPath, path);
        } finally { await unlink(temporaryPath).catch(() => undefined); }
    }

    // Stage an entire Revert before publishing any cache image. Backups stay until the draft save succeeds.
    async stageRevertImages(entries: { id: string; metadata: VideoMetadata; bytes: Buffer }[]) {
        const staged: { path: string; temporary: string; backup: string; previous: string | null; published: boolean }[] = [];
        const cleanup = async () => {
            await this.assertWritable?.();
            await Promise.all(staged.flatMap(item => [item.temporary, item.backup]).map(path => unlink(path).catch(() => undefined)));
        };
        try {
            await this.assertWritable?.();
            await mkdir(this.cacheDirectory, { recursive: true, mode: 0o700 });
            if (await realpath(this.cacheDirectory) !== this.cacheDirectory) throw new Error('Thumbnail Cache must be a regular folder.');
            for (const entry of entries) {
                if (!/^[a-f0-9]{64}$/.test(entry.id) || entry.bytes.length > maximumImageBytes || !isJpeg(entry.bytes)) throw new Error('Invalid Revert thumbnail.');
                const transform = customTransform(entry.metadata);
                const name = createHash('sha256').update(customPreviewKey(transform, entry.id)).digest('hex');
                const path = join(this.cacheDirectory, `${name}.jpg`);
                const item = { path, temporary: join(this.cacheDirectory, `${name}.${randomUUID()}.tmp`), backup: join(this.cacheDirectory, `${name}.${randomUUID()}.tmp`), previous: null as string | null, published: false };
                staged.push(item);
                await this.assertWritable?.();
                try {
                    const info = await lstat(path);
                    if (!info.isFile() || info.isSymbolicLink()) throw new Error('Cached thumbnail is not a regular file.');
                    item.previous = mediaFileIdentity(info);
                    await link(path, item.backup);
                } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
                await writeFile(item.temporary, entry.bytes, { flag: 'wx', mode: 0o600, flush: true });
            }
        } catch (error) { await cleanup(); throw error; }
        return {
            commit: async (validate: () => boolean) => {
                for (const item of staged) {
                    if (!validate()) throw new Error('Selected shots changed. Try Revert again.');
                    await this.assertWritable?.();
                    const info = await lstat(item.path).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
                    if ((info ? mediaFileIdentity(info) : null) !== item.previous || info?.isSymbolicLink()) throw new Error('Cached thumbnail changed. Try Revert again.');
                    await rename(item.temporary, item.path); item.published = true;
                }
            },
            rollback: async () => {
                // If rollback fails, leave backups available rather than deleting recovery data.
                for (const item of [...staged].reverse()) if (item.published) {
                    await this.assertWritable?.();
                    if (item.previous) await rename(item.backup, item.path);
                    else await unlink(item.path);
                    item.published = false;
                }
                await cleanup();
            },
            finish: cleanup,
        };
    }

    async customByFingerprint(id: string, metadata: VideoMetadata): Promise<Buffer | null> {
        if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid thumbnail identifier.');
        const transform = customTransform(metadata);
        const name = createHash('sha256').update(customPreviewKey(transform, id)).digest('hex');
        let file;
        try {
            if (await realpath(this.cacheDirectory) !== this.cacheDirectory) throw new Error('Thumbnail Cache must be a regular folder.');
            file = await open(join(this.cacheDirectory, `${name}.jpg`), constants.O_RDONLY | constants.O_NOFOLLOW);
            const info = await file.stat();
            if (!info.isFile() || info.size > maximumImageBytes) throw new Error('Invalid cached thumbnail.');
            const bytes = await file.readFile();
            if (!isJpeg(bytes)) throw new Error('Invalid cached thumbnail.');
            if (info.nlink === 1) { await this.assertWritable?.(); const used = new Date(); await file.utimes(used, used).catch(() => undefined); }
            return bytes;
        } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
        finally { await file?.close(); }
    }

    enqueue(inputs: string[], sourceIdentity: string, signal: AbortSignal, validate: () => Promise<boolean>, completed: (image: string | null) => void, metadata?: VideoMetadata, audio = false) {
        const combinedSignal = AbortSignal.any([signal, this.shutdown.signal]);
        const run = this.pending.then(async () => {
            this.active = { signal, run };
            let image: string | null = null;
            try {
                for (const input of inputs) {
                    combinedSignal.throwIfAborted();
                    if (!await validate()) break;
                    try {
                        image = await this.extract(input, sourceIdentity, combinedSignal, validate, metadata, audio);
                        if (image) break;
                    } catch {
                        combinedSignal.throwIfAborted();
                    }
                }
            } catch {
                image = null;
            }
            try { if (!combinedSignal.aborted) completed(image); }
            finally { if (this.active?.run === run) this.active = undefined; }
        }).catch(() => undefined);
        this.pending = run;
    }

    async waitFor(signals: AbortSignal[]) {
        if (this.active && signals.includes(this.active.signal)) await this.active.run;
    }

    private async extract(input: string, sourceIdentity: string, signal: AbortSignal, validate: () => Promise<boolean>, metadata?: VideoMetadata, audio = false): Promise<string | null> {
        if (await realpath(input) !== input) return null;
        const paths = await this.cachePaths(input, sourceIdentity, metadata, signal);
        const identity = paths.identity;
        // An audio clip's icon takes the generated slot, so lookup, Commit and Clear Cache treat it as any thumbnail.
        const cachedPath = paths.generated;
        const cached = await this.cachedImage(paths.custom, paths.legacyCustom) ?? await this.cachedImage(cachedPath, paths.legacyGenerated);
        signal.throwIfAborted();
        const current = await stat(input);
        if (mediaFileIdentity(current) !== identity || !await validate()) return null;
        if (cached) return `data:image/jpeg;base64,${cached.toString("base64")}`;

        // Escape filter-language characters; execFile still receives an argument array.
        const lutPath = paths.lutPath?.replace(/[\\':,;\[\]]/g, "\\$&");
        const matrix = metadata?.color.matrix === "bt2020nc" ? "bt2020" : "bt709";
        const range = metadata?.color.range === "pc" ? "full" : metadata?.color.range === "tv" ? "limited" : "auto";
        const filters = lutPath ? [
            `scale=iw:ih:in_color_matrix=${matrix}:in_range=${range}:out_range=full`,
            "format=gbrpf32le", `lut3d=file='${lutPath}':interp=trilinear`,
            "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=full",
        ] : [];
        filters.push("scale=480:270:force_original_aspect_ratio=decrease:force_divisible_by=2");
        // Audio has no picture, so its thumbnail is a drawn speaker icon. Large recordings are never read for it.
        const { stdout } = await execute("ffmpeg", audio ? [
            "-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", `color=c=black:s=480x270:d=1,format=yuvj444p,geq=lum='${audioIcon}':cb=128:cr=128`,
            "-frames:v", "1", "-threads", "1", "-q:v", "4", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1",
        ] : [
            "-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "file", "-i", input,
            "-map", "0:v:0", "-frames:v", "1", "-an", "-sn", "-filter_threads", "1",
            "-vf", filters.join(","),
            "-threads", "1", "-q:v", "4", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1",
        ], { encoding: "buffer", timeout: 12000, killSignal: "SIGKILL", maxBuffer: maximumImageBytes, signal });
        signal.throwIfAborted();
        if (!isJpeg(stdout) || mediaFileIdentity(await stat(input)) !== identity || !await validate()) return null;

        let temporaryPath: string | undefined;
        try {
            await this.assertWritable?.();
            await mkdir(this.cacheDirectory, { recursive: true, mode: 0o700 });
            temporaryPath = cachedPath.replace(/\.jpg$/, `.${randomUUID()}.tmp`);
            await writeFile(temporaryPath, stdout, { mode: 0o600, flush: true });
            signal.throwIfAborted();
            if (!await validate()) return null;
            await this.assertWritable?.();
            await rename(temporaryPath, cachedPath);
        } catch {
            signal.throwIfAborted();
        } finally {
            if (temporaryPath) await unlink(temporaryPath).catch(() => undefined);
        }
        return `data:image/jpeg;base64,${stdout.toString("base64")}`;
    }

    async pause() {
        this.shutdown.abort();
        await this.pending;
    }

    resume() { if (this.shutdown.signal.aborted) this.shutdown = new AbortController(); }

    async close() { await this.pause(); }
}
