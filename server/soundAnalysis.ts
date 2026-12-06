import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import script from './yamnet.py?raw';
import type { SoundWindow } from './shotAnalysis';

const execute = promisify(execFile);
export async function analyzeSound(wav: string | undefined, signal: AbortSignal): Promise<SoundWindow[]> {
    const root = dirname(process.env.SHOT_MANAGER_OLLAMA_MODELS ?? join(process.cwd(), 'resources/Ollama'));
    const library = process.env.SHOT_MANAGER_TENSORFLOW_LIBRARY ?? ['/opt/homebrew', '/usr/local']
        .map(prefix => join(prefix, 'opt/libtensorflow/lib/libtensorflow.dylib')).find(existsSync);
    if (!library) throw new Error('Homebrew libtensorflow is missing.');
    const model = process.env.SHOT_MANAGER_YAMNET_MODEL ?? join(root, 'YAMNet/1');
    const { stdout } = await execute('python3', ['-c', script, library, model, ...(wav ? [wav] : [])],
        { signal, timeout: wav ? 0 : 90000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 }).catch(error => {
            signal.throwIfAborted();
            // execFile's default message includes the entire Python adapter before the useful error.
            const detail = error.stderr?.trim().split('\n').at(-1)?.slice(-400);
            throw new Error(detail || (error.code === 'ENOENT' ? 'python3 was not found.' :
                error.killed ? 'Sound analysis timed out.' : 'Sound analysis exited with ' + (error.code ?? error.signal)), {cause: error});
        });
    return stdout.trim() ? stdout.trim().split('\n').map(line => JSON.parse(line)) : [];
}
