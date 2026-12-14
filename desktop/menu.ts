import { app, dialog, Menu, nativeImage, shell, Tray } from 'electron';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export interface StartHiddenSetting { get: () => boolean; toggle: () => void }

export function createMenuBarIcon(windowVisible: () => boolean, showWindow: () => void, hideWindow: () => void, startHidden: StartHiddenSetting) {
    const image = nativeImage.createFromPath(join(__dirname, '../../resources/icon/menuBarTemplate.png'));
    if (image.isEmpty()) throw new Error('Could not load the Shot Manager menu bar icon.');
    image.setTemplateImage(true);
    const tray = new Tray(image);
    tray.setToolTip('Shot Manager');
    let lastState: string | undefined;
    function refresh() {
        const visible = windowVisible();
        const hiddenAtLaunch = startHidden.get();
        const state = `${visible}:${hiddenAtLaunch}`;
        if (tray.isDestroyed() || lastState === state) return;
        lastState = state;
        tray.setContextMenu(Menu.buildFromTemplate([
            { label: visible ? 'Hide Shot Manager' : 'Show Shot Manager', click: visible ? hideWindow : showWindow },
            { id: 'start-hidden', label: 'Start Hidden', type: 'checkbox', checked: hiddenAtLaunch, click: startHidden.toggle },
            { type: 'separator' },
            { label: 'Exit', click: () => app.quit() },
        ]));
    }
    refresh();
    return { refresh, destroy: () => tray.destroy() };
}

export interface AdvancedMenuActions {
    openOrphanCleanup: () => void;
    openReprocess: () => void;
    selectByShotList: () => void;
    exportAgentContext: () => void;
}

export function installApplicationMenu(lutDirectory: string, hideWindow: () => void, actions: AdvancedMenuActions) {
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
            { id: 'clean-orphaned-data', label: 'Clean Orphaned Data', click: actions.openOrphanCleanup },
            { id: 'reprocess-shots', label: 'Rebuild Shot Outputs', enabled: false, click: actions.openReprocess },
            { type: 'separator' },
            // Both act on the Library tab, so the renderer enables them as its selection changes.
            { id: 'export-agent-context', label: 'Export Agent Context', enabled: false, click: actions.exportAgentContext },
            { id: 'select-by-shot-list', label: 'Select by Shot List', enabled: false, click: actions.selectByShotList },
        ] },
        { role: 'windowMenu' },
    ]));
}
