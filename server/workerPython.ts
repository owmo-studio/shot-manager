import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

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
