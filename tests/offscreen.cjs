// Keeps Electron tests off the screen and out of the way on macOS. The app gets no Dock icon and never
// activates: showing a window shows it without focus, and focusing a window or the app does nothing.
// Every window is transparent and ignores the mouse, so one a test must show stays invisible.
// A window created with show: true still activates the app, so tests create windows hidden and show them.
// Set SHOT_MANAGER_TEST_SHOW=1 to watch a run.
module.exports = function offscreen(electron) {
    if (process.platform !== 'darwin' || process.env.SHOT_MANAGER_TEST_SHOW === '1') return;
    const { app, BrowserWindow } = electron;
    app.setActivationPolicy('accessory');
    app.show = () => {};
    app.focus = () => {};
    BrowserWindow.prototype.show = function () { this.showInactive(); };
    BrowserWindow.prototype.focus = function () {};
    BrowserWindow.prototype.moveTop = function () {};
    app.on('browser-window-created', (_, window) => {
        window.setOpacity(0);
        window.setIgnoreMouseEvents(true);
        window.setFocusable(false);
    });
};
