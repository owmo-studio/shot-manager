import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { closeReadOnly } from './fileHandles';
import type { LibraryLocation } from './library';

const execute = promisify(execFile);

// Each Mac that uses a Library keeps one small file in this folder, saying which shots it changed. It writes
// only its own file and reads the others, so a check costs the same however many shots the Library holds.
// The folder's name matches no Library asset, so listing, Delete and Clean Orphans all pass over it.
export const changesFolder = '.shot-manager-changes';
const writerName = /^([a-f0-9]{32})\.json$/;
const fingerprint = /^[a-f0-9]{64}$/;
const fileLimit = 65536;
const entryLimit = 400;
const flushDelayMs = 300;

// epoch changes when numbering starts again. Entries are numbered in order, next is the number the next one
// gets, and dropped is the highest number no longer listed because the file is kept short.
interface ChangeFile { version: 1; epoch: string; next: number; dropped: number; entries: [number, string][] }
type Positions = Map<string, { epoch: string; next: number }>;
export interface ChangeReading { files: Map<string, ChangeFile>; unread: Set<string> }

function parse(text: string): ChangeFile | undefined {
    let data: ChangeFile;
    try { data = JSON.parse(text); } catch { return; }
    const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
    if (data?.version !== 1 || typeof data.epoch !== 'string' || !count(data.next) || !count(data.dropped) || !Array.isArray(data.entries) ||
        !data.entries.every(entry => Array.isArray(entry) && count(entry[0]) && entry[0] > data.dropped && entry[0] < data.next && fingerprint.test(entry[1]))) return;
    return data;
}

// macOS can serve an SMB file from its cache after another Mac replaced it, so read around the cache.
const uncachedReader = `
use strict; use warnings; use Fcntl qw(:DEFAULT O_NOFOLLOW); use JSON::PP;
my ($root, $identity, $folder, $limit) = @ARGV;
my @root = stat($root) or die "Library unavailable: $!\\n";
die "Library replaced\\n" unless "$root[0]:$root[1]" eq $identity;
my %files;
if (opendir(my $dir, "$root/$folder")) {
    for my $name (grep { /\\A[a-f0-9]{32}\\.json\\z/ } readdir($dir)) {
        $files{$name} = undef;
        sysopen(my $in, "$root/$folder/$name", O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or next;
        next unless -f $in && fcntl($in, 48, 1);
        my $bytes = '';
        while (length($bytes) <= $limit) {
            my $count = sysread($in, $bytes, $limit + 1 - length($bytes), length($bytes));
            last unless $count;
        }
        $files{$name} = $bytes if length($bytes) <= $limit;
    }
} elsif (!$!{ENOENT}) { die "Read change files: $!\\n"; }
print encode_json(\\%files);
`;

async function readTexts(location: LibraryLocation): Promise<Record<string, string | null>> {
    if (location.mount.endsWith(':smbfs')) {
        const [dev, ino] = location.identity.split(':').map(BigInt);
        const { stdout } = await execute('/usr/bin/perl', ['-e', uncachedReader, '--', location.path, `${dev}:${BigInt.asUintN(64, ino)}`, changesFolder, String(fileLimit)],
            { timeout: 10_000, maxBuffer: 16 * 1024 * 1024 });
        return JSON.parse(stdout);
    }
    const folder = join(location.path, changesFolder);
    const names = await readdir(folder).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    const texts: Record<string, string | null> = {};
    for (const name of names.filter(name => writerName.test(name))) {
        texts[name] = null;
        const file = await open(join(folder, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
        try {
            const info = await file?.stat();
            if (info?.isFile() && info.size <= fileLimit) texts[name] = await file!.readFile('utf8');
        } finally { await closeReadOnly(file); }
    }
    return texts;
}

// The same Mac and profile always write the same file. The hash keeps the hardware identifier out of the Library.
export async function changeWriter(profile: string) {
    const { stdout } = await execute('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { timeout: 5000 }).catch(() => ({ stdout: '' }));
    const machine = /"IOPlatformUUID" = "([^"]+)"/.exec(stdout)?.[1] ?? randomUUID();
    return createHash('sha256').update(machine + '\0' + profile).digest('hex').slice(0, 32);
}

export class LibraryChanges {
    private positions: Positions = new Map();
    private pending = new Map<string, { location: LibraryLocation; ids: Set<string> }>();
    private own?: { key: string; file: ChangeFile };
    private timer?: ReturnType<typeof setTimeout>;
    private writing: Promise<void> = Promise.resolve();
    private failure?: string;
    constructor(private writer: Promise<string>, private inspect: () => Promise<LibraryLocation>, private report?: (message: string) => void) {}

    // Reads every other Mac's file. Take this before looking at any shot, so a change made meanwhile is seen next time.
    async read(location: LibraryLocation): Promise<ChangeReading> {
        const own = await this.writer + '.json', files: ChangeReading['files'] = new Map(), unread: ChangeReading['unread'] = new Set();
        for (const [name, text] of Object.entries(await readTexts(location))) {
            if (name === own) continue;
            const writer = writerName.exec(name)![1];
            if (text === null) { unread.add(writer); continue; }
            const file = parse(text);
            if (file) files.set(writer, file);
        }
        return { files, unread };
    }

    // The shots other Macs changed since the last accepted reading, or undefined when some may have been missed.
    since(reading: ChangeReading): Set<string> | undefined {
        const ids = new Set<string>();
        for (const [writer, file] of reading.files) {
            const known = this.positions.get(writer);
            if (known ? known.epoch !== file.epoch || known.next <= file.dropped : file.dropped > 0) return;
            for (const [number, id] of file.entries) if (!known || number >= known.next) ids.add(id);
        }
        return ids;
    }

    // Call once the shots a reading listed, or the whole Library, have been read successfully.
    accept(reading: ChangeReading) {
        const positions: Positions = new Map();
        for (const writer of reading.unread) if (this.positions.has(writer)) positions.set(writer, this.positions.get(writer)!);
        for (const [writer, { epoch, next }] of reading.files) {
            const known = this.positions.get(writer);
            // An older copy than one already seen says nothing new.
            positions.set(writer, known?.epoch === epoch && known.next > next ? known : { epoch, next });
        }
        this.positions = positions;
    }

    // Says that this Mac changed these shots. Bursts are written together.
    record(location: LibraryLocation, ids: Iterable<string>) {
        const key = JSON.stringify(location);
        const waiting = this.pending.get(key) ?? { location, ids: new Set<string>() };
        for (const id of ids) waiting.ids.add(id);
        if (!waiting.ids.size) return;
        this.pending.set(key, waiting);
        this.timer ??= setTimeout(() => { void this.flush(); }, flushDelayMs);
        this.timer.unref();
    }

    // Never throws: a change that could not be recorded stays waiting for the next try, and the regular
    // full check on the other Macs finds it anyway.
    flush(): Promise<void> {
        clearTimeout(this.timer); this.timer = undefined;
        return this.writing = this.writing.then(async () => {
            for (const [key, { location, ids }] of [...this.pending]) {
                this.pending.delete(key);
                try { await this.write(key, location, [...ids]); this.failure = undefined; }
                catch (error) {
                    const newer = this.pending.get(key);
                    this.pending.set(key, { location, ids: new Set([...ids, ...newer?.ids ?? []]) });
                    const message = error instanceof Error ? error.message : String(error);
                    if (message !== this.failure) this.report?.(`Other Macs may see recent changes up to 10 minutes late: ${message}`);
                    this.failure = message;
                }
            }
        });
    }

    private async write(key: string, location: LibraryLocation, ids: string[]) {
        if (JSON.stringify(await this.inspect()) !== key) throw new Error('The Library folder or mounted volume changed.');
        const folder = join(location.path, changesFolder), writer = await this.writer;
        await mkdir(folder, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
        if (!(await lstat(folder)).isDirectory()) throw new Error(`${changesFolder} in the Library is not a folder.`);
        if (this.own?.key !== key) {
            // Carry on from this Mac's earlier numbering. A damaged file starts a new epoch, which makes the others check everything.
            const text = (await readTexts(location))[writer + '.json'];
            if (text === null) throw new Error('This Mac\'s change file could not be read.');
            this.own = { key, file: (text !== undefined && parse(text)) || { version: 1, epoch: randomUUID(), next: 1, dropped: 0, entries: [] } };
        }
        const previous = this.own.file, changed = new Set(ids);
        // A shot is listed once, at its latest number.
        const entries = previous.entries.filter(([, id]) => !changed.has(id));
        let next = previous.next, dropped = previous.dropped;
        for (const id of changed) entries.push([next++, id]);
        for (const [number] of entries.splice(0, Math.max(0, entries.length - entryLimit))) dropped = number;
        const file: ChangeFile = { version: 1, epoch: previous.epoch, next, dropped, entries };
        const target = join(folder, writer + '.json'), temporary = join(folder, writer + '.tmp');
        const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
        try { await handle.writeFile(JSON.stringify(file)); await handle.sync(); } finally { await handle.close(); }
        // Another Mac reading the file can briefly block its replacement on a share.
        for (let attempt = 1; ; attempt++) {
            try { await rename(temporary, target); break; }
            catch (error) {
                if (attempt === 4 || !['EBUSY', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
                await delay(100 * attempt);
            }
        }
        this.own.file = file;
    }

    // Quit waits only briefly, because the Library may be offline.
    async close() { await Promise.race([this.flush(), delay(3000, undefined, { ref: false })]); }
}
