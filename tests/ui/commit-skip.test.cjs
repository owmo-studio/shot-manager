// Commit with a corrupt shot beside good ones, in the real app with an isolated profile and synthetic files.
const fs = require('node:fs');
const { join } = require('node:path');
if (!process.versions.electron) {
    const { spawnSync } = require('node:child_process');
    const root = fs.realpathSync(fs.mkdtempSync(join(require('node:os').tmpdir(), 'shot-manager-commit-skip-ui-')));
    try {
        for (const folder of ['profile', 'library', 'source']) fs.mkdirSync(join(root, folder));
        fs.writeFileSync(join(root, 'profile', 'configuration.json'), JSON.stringify({ version: 1, libraryPath: null }));
        for (const color of ['blue', 'red']) if (spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=160x90:r=10`, '-t', '0.3',
            '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(root, 'source', `${color}.mp4`)]).status !== 0) throw new Error('Could not generate synthetic video');
        fs.writeFileSync(join(root, 'source', 'corrupt.mp4'), Buffer.alloc(4096, 7));
        const env = { ...process.env, COMMIT_SKIP_ROOT: root };
        delete env.ELECTRON_RUN_AS_NODE;
        const result = spawnSync(require('../background.cjs').electronPath(), [__filename], { env, stdio: 'inherit', timeout: 60000 });
        if (result.error) console.error(result.error);
        if (result.status !== 0 || !fs.existsSync(join(root, 'validated'))) process.exitCode = 1;
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
} else {
    const assert = require('node:assert/strict');
    const electron = require('electron');
    require('../background.cjs').runInBackground(electron);
    const { app } = electron;
    const root = process.env.COMMIT_SKIP_ROOT;
    if (!root) throw new Error('Missing isolated profile');
    app.setPath('userData', join(root, 'profile'));
    let window, backend;
    const load = require('node:module')._load;
    const wrapped = {
        ...electron,
        dialog: { ...electron.dialog, showOpenDialog: async (_owner, options) => ({ canceled: false, filePaths: [join(root, options.title === 'Set Library Location' ? 'library' : 'source')] }) },
        BrowserWindow: class extends electron.BrowserWindow {
            constructor(options) {
                super({ ...options, show: false, webPreferences: { ...options.webPreferences, backgroundThrottling: false } });
                if (!options.parent) window = this;
            }
        },
        utilityProcess: { ...electron.utilityProcess, fork: (...args) => (backend = electron.utilityProcess.fork(...args)) },
    };
    require('node:module')._load = function (request, parent, isMain) {
        return request === 'electron' ? wrapped : load.call(this, request, parent, isMain);
    };
    const finish = code => { clearTimeout(timer); backend?.kill(); app.exit(code); };
    const timer = setTimeout(() => { console.error('Commit skip check timed out'); finish(1); }, 50000);
    require('../../out/main/index.cjs');
    app.whenReady().then(async () => {
        const js = code => window.webContents.executeJavaScript(code).catch(error => { console.error('Renderer check failed:', code); throw error; });
        const until = async (test, message) => {
            for (let i = 0; i < 750; i++) { if (await test()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
            throw new Error(message);
        };
        const screenshot = async name => {
            if (process.env.COMMIT_SKIP_SCREENSHOTS) fs.writeFileSync(join(process.env.COMMIT_SKIP_SCREENSHOTS, `${name}.png`), (await window.webContents.capturePage()).toPNG());
        };
        const button = `Array.from((document.querySelector('dialog[open]') ?? document.querySelector('footer'))?.querySelectorAll('button') ?? []).find(item => item.textContent.trim() === 'Commit')`;
        const card = name => `Array.from(document.querySelectorAll('[data-shot-card]')).find(item => item.textContent.includes('${name}.mp4'))?.querySelector('[data-card-status]')`;

        await until(() => window && !window.webContents.isLoading(), 'Renderer loaded');
        await until(() => js(`window.desktop.getBackendStatus().then(status => status.state === 'connected')`), 'Backend connected');
        await js(`window.desktop.chooseLibrary().then(choice => window.desktop.saveConfigurationLocations({ library: choice.token })).then(() => true)`);
        await until(() => js(`window.desktop.chooseClips().then(() => true, error => { if (!/before adding shots/.test(error.message)) throw error; return false; })`), 'Shots added');
        await until(() => js(`window.desktop.getShots().then(({ shots }) => shots.length === 3 && shots.every(shot => ['ready', 'failed'].includes(shot.thumbnailStatus)))`), 'Shots scanned');
        await until(() => js(`${button}?.disabled === false`), 'A corrupt shot does not hold back Commit');
        await js(`${button}.click()`);
        await until(() => js(`!!document.querySelector('dialog[open] [data-review-included]') || !!document.querySelector('dialog[open] ul')`), 'Review opens');
        const rows = await js(`(() => { const dialog = document.querySelector('dialog[open]');
            const flags = Array.from(dialog.querySelectorAll('span')).filter(item => item.children.length === 0 && ['Skip', 'New'].includes(item.textContent.trim()));
            return { flags: flags.map(item => item.textContent.trim()), red: flags[0].classList.contains('text-red-300'), text: dialog.textContent,
                removable: dialog.querySelectorAll('button[aria-label^="Remove "]').length }; })()`);
        assert.deepEqual(rows.flags, ['Skip', 'New', 'New'], 'The corrupt shot is listed first with a Skip flag');
        assert.equal(rows.red, true, 'Skip is red');
        assert.equal(rows.removable, 2, 'Only shots that will commit can be left out');
        assert.ok(rows.text.includes('corrupt.mp4') && rows.text.includes('2 shots'), 'Skipped shots are not counted');
        assert.ok(!/metadata unavailable/i.test(rows.text), 'The reason stays in the log');
        await screenshot('commit-review-skip');
        await js(`${button}.click()`);
        await until(() => js(`${card('corrupt')}?.title.includes('Skipped by Commit')`), 'The skipped card shows an error');
        await until(async () => !(await js('window.desktop.getIngestStatus()')).active, 'Commit finishes');
        await until(() => fs.readdirSync(join(root, 'library')).filter(name => name.endsWith('.metadata.json')).length === 2, 'The good shots are committed');
        const { errors } = await js('window.desktop.getIngestStatus()');
        assert.equal(errors.length, 1); assert.match(errors[0].message, /^Skipped by Commit\. /);
        assert.equal(await js(`${card('corrupt')}?.dataset.cardStatus`), 'failed', 'The error stays after the others commit');
        await until(() => js(`${button}?.disabled === true`), 'Commit has nothing left it can read');
        await screenshot('commit-skip-card');
        fs.writeFileSync(join(root, 'validated'), 'passed');
        console.log('PASS: Commit flags a corrupt shot as Skip, commits the others, and leaves its card with an error.');
        finish(0);
    }).catch(error => { console.error(error); finish(1); });
}
