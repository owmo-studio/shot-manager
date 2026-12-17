// Keeps Electron tests off the screen on macOS. The app gets no Dock icon and is not brought to the front,
// and every window it opens is transparent and ignores the mouse, so one a test must show stays invisible.
// Set SHOT_MANAGER_TEST_SHOW=1 to watch a run.
module.exports = function offscreen(electron) {
    if (process.platform !== 'darwin' || process.env.SHOT_MANAGER_TEST_SHOW === '1') return;
    electron.app.setActivationPolicy('accessory');
    electron.app.on('browser-window-created', (_, window) => {
        window.setOpacity(0);
        window.setIgnoreMouseEvents(true);
    });
};
