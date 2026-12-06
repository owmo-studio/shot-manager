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
        { signal, timeout: wav ? 0 : 90000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 });
    return stdout.trim() ? stdout.trim().split('\n').map(line => JSON.parse(line)) : [];
}
