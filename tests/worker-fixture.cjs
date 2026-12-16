const fs = require('node:fs');
const { join } = require('node:path');

// No-audio fixtures bypass inference. A stand-in WhisperX install fails loudly if the worker runs it.
function provisionWorker(root) {
    const home = join(root, 'WhisperX');
    fs.mkdirSync(join(home, 'venv', 'bin'), { recursive: true });
    fs.writeFileSync(join(home, 'venv', 'bin', 'python'), '#!/bin/sh\nexit 91\n', { mode: 0o755 });
    fs.writeFileSync(join(home, 'transcribe.py'), '# unused without an audio stream\n');
    fs.writeFileSync(join(home, 'installed.json'), JSON.stringify({ recipe: 'whisperx-small.en-v1' }));
}
function workerEnv(root, path) {
    return { PATH: path, SHOT_MANAGER_WHISPERX_HOME: join(root, 'WhisperX'), SHOT_MANAGER_WHISPERX_SCRIPT: join(root, 'WhisperX', 'transcribe.py') };
}
module.exports = { provisionWorker, workerEnv };
