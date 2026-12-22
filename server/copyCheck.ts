import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import script from './copyCheck.pl?raw';

const execute = promisify(execFile);
export const copySampleBytes = 256 * 1024;
export const copySampleCount = 64;
// Uncached reads work in whole pages.
const alignment = 16 * 1024;

// Evenly spaced from the first byte to the last, so damage longer than about 1/63 of the file always meets a sample.
// Separate from the five samples in fingerprints.ts, which identify a shot and must not change.
export function copySampleRanges(size: number) {
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid file size.');
    if (size <= copySampleBytes * copySampleCount) return size ? [{ offset: 0, length: size }] : [];
    return Array.from({ length: copySampleCount }, (_, index) => {
        const offset = Math.floor((size - copySampleBytes) * index / (copySampleCount - 1) / alignment) * alignment;
        return { offset, length: index === copySampleCount - 1 ? size - offset : copySampleBytes };
    });
}

async function readSamples(name: string, label: string, path: string, ranges: ReturnType<typeof copySampleRanges>, signal: AbortSignal) {
    try {
        const { stdout } = await execute('/usr/bin/perl', ['-e', script, '--', path, ...ranges.map(range => `${range.offset}:${range.length}`)], { signal });
        const [size, ...samples] = stdout.trim().split('\n');
        if (samples.length !== ranges.length) throw new Error('The samples are incomplete.');
        return { size: Number(size), samples };
    } catch (cause) {
        signal.throwIfAborted();
        const reason = String((cause as { stderr?: string }).stderr || (cause instanceof Error ? cause.message : cause)).trim();
        throw new Error(`Could not check the ${name}: reading the ${label} failed. ${reason}`, { cause });
    }
}

export type CopyCheck = (source: string, copy: string, bytes: number, signal: AbortSignal, name?: string) => Promise<string | undefined>;

// Compare a finished copy with its original by size and samples, read from the storage itself.
// Returns what differs, or undefined when they match. A read that fails throws.
export const checkCopy: CopyCheck = async (source, copy, bytes, signal, name = 'Library copy') => {
    const ranges = copySampleRanges(bytes);
    // Compare sizes first: samples past the end of a cut-off copy cannot be read.
    const { size } = await readSamples(name, name, copy, [], signal);
    if (size !== bytes) return `it is ${size} bytes and the original is ${bytes}`;
    const [original, stored] = await Promise.all([readSamples(name, 'original', source, ranges, signal), readSamples(name, name, copy, ranges, signal)]);
    if (original.size !== bytes) throw new Error('Source changed since review.');
    const different = stored.samples.findIndex((sample, index) => sample !== original.samples[index]);
    if (different >= 0) return `its contents differ near byte ${ranges[different].offset}`;
};
