// The main window comes back after its renderer process is lost, on the real main process with isolated user data.
const fs = require('node:fs');
const { join } = require('node:path');
if (!process.versions.electron) {
    const { spawn } = require('node:child_process');
    const executable = require('../background.cjs').electronPath();
    // Each mode has its own profile, so they run side by side.
    Promise.all(['open-window', 'repeated-loss', 'stalled-reload'].map(mode => new Promise(resolve => {
        const root = fs.mkdtempSync(join(require('node:os').tmpdir(), 'shot-window-check-'));
        const env = { ...process.env, SHOT_MANAGER_WINDOW_TEST_ROOT: root, SHOT_MANAGER_WINDOW_TEST_MODE: mode };
        delete env.ELECTRON_RUN_AS_NODE;
        const child = spawn(executable, [__filename], { env, stdio: 'inherit' });
        const timer = setTimeout(() => child.kill('SIGKILL'), 45000);
        child.on('error', error => { console.error(error); resolve(false); });
        child.on('exit', code => {
            clearTimeout(timer);
            const passed = code === 0 && fs.existsSync(join(root, 'validated'));
            if (!passed) console.error(`Window recovery failed: ${mode} (exit ${code})`);
            fs.rmSync(root, { recursive: true, force: true });
            resolve(passed);
        });
    }))).then(results => { process.exitCode = results.every(Boolean) ? 0 : 1; });
} else {
    const assert = require('node:assert/strict');
    const electron = require('electron');
    require('../background.cjs').runInBackground(electron);
    const { app } = electron;
    const root = process.env.SHOT_MANAGER_WINDOW_TEST_ROOT, mode = process.env.SHOT_MANAGER_WINDOW_TEST_MODE;
    if (!root) throw new Error('Missing isolated test directory');
    const profile = join(root, 'profile'); fs.mkdirSync(profile);
    fs.writeFileSync(join(profile, 'configuration.json'), JSON.stringify({ version: 1, libraryPath: null, startHidden: mode !== 'open-window' }));
    app.setPath('userData', profile);
    const windows = [];
    let backend, prompts = 0, promptAnswer = 0;
    const fail = error => { console.error(error); backend?.kill(); app.exit(1); };
    const wrapped = {
        ...electron,
        dialog: { ...electron.dialog, showMessageBox: async () => { prompts++; return { response: promptAnswer }; } },
        BrowserWindow: class extends require('../background.cjs').backgroundWindow(electron.BrowserWindow) {
            constructor(options) { super(options); windows.push(this); }
        },
        utilityProcess: { ...electron.utilityProcess, fork: (...args) => backend = electron.utilityProcess.fork(...args) },
    };
    const Module = require('node:module'), originalLoad = Module._load;
    Module._load = function (request, parent, isMain) { return request === 'electron' ? wrapped : originalLoad.call(this, request, parent, isMain); };
    // Shorten only the wait for a window that never loads.
    const originalSetTimeout = global.setTimeout;
    if (mode === 'stalled-reload') global.setTimeout = (callback, ms, ...args) => originalSetTimeout(callback, ms === 15000 ? 1500 : ms, ...args);
    require('../../out/main/index.cjs');
    app.whenReady().then(async () => {
        const wait = async (condition, message) => {
            for (let i = 0; i < 400; i++) { if (await condition()) return; await new Promise(resolve => originalSetTimeout(resolve, 25)); }
            throw new Error(message);
        };
        const current = () => windows.at(-1);
        const run = script => current().webContents.executeJavaScript(script);
        // An empty window is one flat colour.
        const painted = async () => {
            const image = await current().webContents.capturePage().catch(() => null);
            if (!image || image.isEmpty()) return false;
            const pixels = image.toBitmap(), colours = new Set();
            for (let i = 0; i < pixels.length; i += 4) colours.add(pixels.readUInt32LE(i));
            return colours.size > 20;
        };
        const working = async (count, message) => {
            await wait(async () => {
                if (windows.length !== count || current().webContents.isCrashed() || current().webContents.isLoading()) return false;
                return run(`document.body.innerText.length > 100 && window.desktop.getBackendStatus().then(status => status.state === 'connected')`).catch(() => false);
            }, message);
            assert.equal(windows.filter(window => !window.isDestroyed()).length, 1, 'Only one main window remains');
            if (current().isVisible()) await wait(painted, `${message}, with its contents drawn`);
        };
        const lose = async () => {
            const contents = current().webContents, gone = new Promise(resolve => contents.once('render-process-gone', resolve));
            process.kill(contents.getOSProcessId(), 'SIGKILL');
            await gone;
        };
        const entries = async () => (await run('window.desktop.getDiagnostics()')).filter(entry => entry.operation === 'Window');
        await working(1, 'The window never loaded');
        const backendPid = backend.pid;

        if (mode === 'open-window') {
            assert.ok(current().isVisible());
            await lose();
            await working(1, 'An open window reloads');
            assert.ok(current().isVisible(), 'An open window stays open');
            assert.match((await entries())[0].message, /while the window was open/);
        } else if (mode === 'stalled-reload') {
            current().webContents.reload = () => {};
            await lose();
            await working(2, 'A reload that does nothing is followed by a new window');
            assert.ok(!current().isVisible(), 'A hidden window stays hidden');
            assert.ok((await entries()).some(entry => entry.message.includes('did not load again')));
        } else {
            await lose();
            await working(1, 'The first loss reloads the same window');
            assert.ok(!current().isVisible(), 'Recovering does not show a hidden window');
            const [entry] = await entries();
            assert.match(entry.message, /killed, code 9.*hidden/, 'Session diagnostics has the reason');

            await lose(); await working(2, 'A second loss soon after replaces the window');
            await lose(); await working(3, 'A third loss replaces it again');
            await lose();
            await new Promise(resolve => originalSetTimeout(resolve, 1000));
            assert.ok(windows.length === 3 && current().webContents.isCrashed(), 'Repeated losses stop the retries');
            assert.equal(prompts, 0, 'A hidden window asks nothing');
            app.emit('activate');
            await working(4, 'Showing the window starts again');
            await wait(() => current().isVisible(), 'The new window is shown');
            assert.ok((await entries()).some(entry => entry.message.includes('stopped trying')));

            // Showing it used one of the three tries.
            current().setBounds({ x: 60, y: 80, width: 1200, height: 700 });
            const bounds = current().getBounds();
            await lose(); await working(5, 'An open window is replaced');
            assert.ok(current().isVisible(), 'An open window stays open');
            assert.deepEqual(current().getBounds(), bounds, 'The new window keeps its place and size');
            await lose(); await working(6, 'An open window is replaced again');
            await lose(); await working(7, 'Try Again in the warning restores the window');
            assert.equal(prompts, 1, 'Giving up on an open window asks what to do');
        }
        assert.ok(backend.pid === backendPid, 'The backend keeps running');
        app.once('will-quit', () => { fs.writeFileSync(join(root, 'validated'), 'passed'); console.log(`PASS: ${mode} restores the window and records why.`); });
        app.quit();
    }).catch(fail);
}
