import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import script from './yamnet.py?raw';
import type { SoundWindow } from './shotAnalysis';

const execute = promisify(execFile);
function resourceRoot() {
    return dirname(process.env.SHOT_MANAGER_OLLAMA_MODELS ?? join(process.cwd(), 'resources/Ollama'));
}

export async function checkWorkerPython(signal: AbortSignal): Promise<string> {
    const record = await readFile(join(resourceRoot(), 'worker-python.json'), 'utf8')
        .catch(error => { if (error.code !== 'ENOENT') throw error; });
    let interpreter = 'python3'; // Existing installations may predate the setup record.
    if (record !== undefined) {
        const path = JSON.parse(record)?.executable;
        if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Invalid worker-python.json. Rerun Worker setup.');
        interpreter = path;
    }
    const setup = process.env.SHOT_MANAGER_SETUP_SCRIPT ?? join(process.cwd(), 'scripts/setup-resources.py');
    const { stdout } = await execute(interpreter, [setup, '--check-python'], {signal, timeout:15000}).catch(error => {
        signal.throwIfAborted();
        throw new Error(error.stderr?.trim().split('\n').at(-1) || `Cannot run ${interpreter}: ${error.code ?? error.message}`);
    });
    const path = stdout.trimEnd();
    if (!isAbsolute(path)) throw new Error('Python did not report its executable path.');
    return path;
}

export async function analyzeSound(wav: string | undefined, signal: AbortSignal, python: string): Promise<SoundWindow[]> {
    const root = resourceRoot();
    const library = process.env.SHOT_MANAGER_TENSORFLOW_LIBRARY ?? ['/opt/homebrew', '/usr/local']
        .map(prefix => join(prefix, 'opt/libtensorflow/lib/libtensorflow.dylib')).find(existsSync);
    if (!library) throw new Error('Homebrew libtensorflow is missing.');
    const model = process.env.SHOT_MANAGER_YAMNET_MODEL ?? join(root, 'YAMNet/1');
    const { stdout } = await execute(python, ['-c', script, library, model, ...(wav ? [wav] : [])],
        { signal, timeout: wav ? 0 : 90000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 }).catch(error => {
            signal.throwIfAborted();
            // execFile's default message includes the entire Python adapter before the useful error.
            const detail = error.stderr?.trim().split('\n').at(-1)?.slice(-400);
            throw new Error(detail || (error.code === 'ENOENT' ? `Worker Python was not found: ${python}` :
                error.killed ? 'Sound analysis timed out.' : 'Sound analysis exited with ' + (error.code ?? error.signal)), {cause: error});
        });
    return stdout.trim() ? stdout.trim().split('\n').map(line => JSON.parse(line)) : [];
}
