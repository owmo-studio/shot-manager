import type { DesktopAPI, PreviewPreference } from '../../shared/desktop';

// The preview's Proxy and LUT toggles are global, persisted preferences (`previewProxy` and
// `previewLut` in configuration.json) with no Configuration control. Read them once per launch
// and keep the latest choice here so every preview starts from it.
const saved: Partial<Record<PreviewPreference, boolean>> = {};
let loading: Promise<void> | undefined;

export function savedPreviewPreference(name: PreviewPreference) {
    return saved[name];
}

export function loadPreviewPreferences(api: DesktopAPI) {
    loading ??= Promise.resolve().then(() => api.getConfiguration()).then(configuration => {
        saved.proxy ??= configuration.previewProxy === true;
        saved.lut ??= configuration.previewLut !== false;
    }, () => {
        saved.proxy ??= false;
        saved.lut ??= true;
    });
    return loading;
}

export function rememberPreviewPreference(api: DesktopAPI, name: PreviewPreference, enabled: boolean) {
    saved[name] = enabled;
    api.setPreviewPreference(name, enabled).catch(error => console.error(`Could not save the ${name === 'lut' ? 'LUT' : 'Proxy'} preference:`, error));
}
