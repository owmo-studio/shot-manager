// Runs Electron tests in the background on macOS, so they never take focus or appear on screen or in the Dock.
// Set SHOT_MANAGER_TEST_SHOW=1 to run them with the ordinary Electron app, visible windows and the real Dock.
const { execFileSync } = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } = require('node:fs');
const { dirname, join } = require('node:path');

const inBackground = process.platform === 'darwin' && process.env.SHOT_MANAGER_TEST_SHOW !== '1';

// The Electron executable for a test. macOS reads whether an app has a Dock icon from its Info.plist before
// any script runs, so changing the policy at startup still flashes an icon. The tests use a copy marked as a
// background app instead. Copying is a clone on APFS, and each Electron version is copied once.
function electronPath() {
    const original = require('electron');
    if (!inBackground) return original;
    const bundle = dirname(dirname(dirname(original)));
    const cache = join(__dirname, '..', 'node_modules', '.cache', 'shot-manager-tests');
    const installed = join(cache, `electron-${require('electron/package.json').version}-${process.arch}`);
    const executable = join(installed, 'Electron.app', 'Contents', 'MacOS', 'Electron');
    if (existsSync(executable)) return executable;
    mkdirSync(cache, { recursive: true });
    const temporary = mkdtempSync(join(cache, 'preparing-'));
    try {
        const copy = join(temporary, 'Electron.app');
        execFileSync('/bin/cp', ['-Rc', bundle, copy]);
        execFileSync('/usr/bin/plutil', ['-replace', 'LSUIElement', '-bool', 'YES', join(copy, 'Contents', 'Info.plist')]);
        // The signature covers Info.plist, so sign the copy again for this Mac only.
        execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', copy], { stdio: 'pipe' });
        // Another test may have finished the same copy first.
        try { renameSync(temporary, installed); } catch (error) { if (!existsSync(executable)) throw error; }
    } finally { rmSync(temporary, { recursive: true, force: true }); }
    return executable;
}

// Call before the app is ready. Windows a test shows are transparent, ignore the mouse and never take focus.
function runInBackground({ app, BrowserWindow }) {
    if (!inBackground) return;
    app.show = () => {};
    app.focus = () => {};
    BrowserWindow.prototype.show = function () { this.showInactive(); };
    BrowserWindow.prototype.focus = function () {};
    BrowserWindow.prototype.moveTop = function () {};
    app.on('browser-window-created', (_event, window) => {
        window.setOpacity(0);
        window.setIgnoreMouseEvents(true);
        // Focusing the contents of a visible window also activates the app. A hidden window's contents are safe to focus.
        const contents = window.webContents, focus = contents.focus.bind(contents);
        contents.focus = () => { if (!window.isDestroyed() && !window.isVisible()) focus(); };
    });
    // Showing the real Dock icon would turn the test back into an ordinary app. This stand-in keeps
    // Electron's rule that hiding the icon does nothing within a second of showing it.
    let visible = true, shownAt = -Infinity;
    app.dock.show = async () => { visible = true; shownAt = Date.now(); };
    app.dock.hide = () => { if (Date.now() - shownAt >= 1000) visible = false; };
    app.dock.isVisible = () => visible;
}

// A window created with show: true activates the app, so create it hidden and then show it.
function backgroundWindow(BrowserWindow) {
    if (!inBackground) return BrowserWindow;
    return class extends BrowserWindow {
        constructor(options = {}) {
            super({ ...options, show: false });
            if (options.show !== false) this.show();
        }
    };
}

module.exports = { electronPath, runInBackground, backgroundWindow };
