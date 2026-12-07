import { app, dialog, Menu, nativeImage, shell, Tray } from 'electron';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export function createMenuBarIcon(windowVisible: () => boolean, showWindow: () => void, hideWindow: () => void) {
    const image = nativeImage.createFromPath(join(__dirname, '../../resources/icon/menuBarTemplate.png'));
    if (image.isEmpty()) throw new Error('Could not load the Shot Manager menu bar icon.');
    image.setTemplateImage(true);
    const tray = new Tray(image);
    tray.setToolTip('Shot Manager');
    let lastVisible: boolean | undefined;
    function refresh() {
        const visible = windowVisible();
        if (tray.isDestroyed() || lastVisible === visible) return;
        lastVisible = visible;
        tray.setContextMenu(Menu.buildFromTemplate([
            { label: visible ? 'Hide Shot Manager' : 'Show Shot Manager', click: visible ? hideWindow : showWindow },
            { label: 'Exit', click: () => app.quit() },
        ]));
    }
    refresh();
    return { refresh, destroy: () => tray.destroy() };
}

export function installApplicationMenu(lutDirectory: string, hideWindow: () => void, openOrphanCleanup: () => void, openReprocess: () => void) {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
        {
            label: app.getName(), submenu: [
                { role: 'about' }, { type: 'separator' },
                { role: 'services' }, { type: 'separator' },
                { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' },
                { id: 'hide-shot-manager-window', label: 'Hide Main Window', accelerator: 'Command+Q', click: hideWindow },
                { id: 'quit-shot-manager', label: 'Quit Shot Manager', click: () => app.quit() },
            ],
        },
        { role: 'editMenu' }, { role: 'viewMenu' },
        { id: 'advanced', label: 'Advanced', submenu: [
            { label: 'Open Resources Folder', click: async () => {
                try {
                    await mkdir(lutDirectory, { recursive: true });
                    const error = await shell.openPath(dirname(lutDirectory));
                    if (error) throw new Error(error);
                } catch (error) { dialog.showErrorBox('Could not open resources folder', String(error)); }
            } },
            { id: 'clean-orphaned-data', label: 'Clean Orphaned Data', click: openOrphanCleanup },
            { id: 'reprocess-shots', label: 'Rebuild Shot Outputs', enabled: false, click: openReprocess },
        ] },
        { role: 'windowMenu' },
    ]));
}
