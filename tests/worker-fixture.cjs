const fs = require('node:fs');
const { join } = require('node:path');

// No-audio fixtures bypass inference. Fail loudly if the worker calls the CLI.
function provisionWorker(root) {
    const bin = join(root, 'worker-tools');
    fs.mkdirSync(bin, { recursive: true });
    const script = '#!/bin/sh\nexit 91\n';
    const executable = join(bin, 'whisper-cli');
    fs.writeFileSync(executable, script, { mode: 0o755 });
    fs.writeFileSync(join(root, 'fixture-model.bin'), 'unused without an audio stream');
}
function workerEnv(root, path) {
    return { PATH: join(root, 'worker-tools') + ':' + path, SHOT_MANAGER_WHISPER_MODEL: join(root, 'fixture-model.bin') };
}
module.exports = { provisionWorker, workerEnv };
