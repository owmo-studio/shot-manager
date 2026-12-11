// Clip card status styling, rendered in isolation without the desktop app.
const assert = require('node:assert/strict');
const { resolve } = require('node:path');

(async () => {
    // One bundle, so the card and the provider share the same React context.
    const entry = '\0shot-card-entry';
    const bundle = await (await import('vite')).build({ configFile: false, logLevel: 'silent', esbuild: { jsx: 'automatic' },
        plugins: [{ name: 'entry', resolveId: id => id === entry ? id : null, load: id => id === entry
            ? `export { ShotCard } from ${JSON.stringify(resolve('client/src/ShotGrid.tsx'))}; export { ClipViewProvider } from ${JSON.stringify(resolve('client/src/ClipViewContext.tsx'))};`
            : null }],
        build: { ssr: true, write: false, rollupOptions: { input: entry, external: [/^react/], output: { format: 'cjs' } } },
    });
    const loaded = new (require('node:module'))(__filename, module); loaded.paths = module.paths;
    loaded._compile(bundle.output.find(item => item.type === 'chunk' && item.isEntry).code, __filename);
    const { ShotCard, ClipViewProvider } = loaded.exports;
    const { createElement } = require('react');
    const { renderToStaticMarkup } = require('react-dom/server');
    globalThis.window = { desktop: {} };

    const shot = {
        id: 'a', filePath: '/a.mov', filename: 'a.mov', relativePath: 'a.mov', bytes: 1, timestamp: '', dateSource: 'file-modified',
        dateEvidence: '', dateConfidence: 'uncertain', cameraModel: null, metadata: { device: {} }, durationSeconds: 1, hasThumbnail: true,
        warnings: [], available: true, editable: true, mediaReadiness: { state: 'filled' }, analysisTasks: { shot: 'done' },
    };
    function card(overrides) {
        const html = renderToStaticMarkup(createElement(ClipViewProvider, { mode: 'library' },
            createElement(ShotCard, { shot: { ...shot, ...overrides }, selected: false, onSelect() {} })));
        const button = html.match(/<button id="shot-a"[^>]*class="([^"]*)"/);
        assert.ok(button, 'Card button rendered');
        return { classes: button[1].split(/\s+/), html };
    }

    const pendingWhileEncoding = card({ ingestState: 'changes-pending', proxyState: 'encoding', proxyPercent: 40 });
    assert.ok(pendingWhileEncoding.classes.includes('ingest-card-needs-sync'), 'Pending changes keep the yellow card');
    assert.ok(!pendingWhileEncoding.classes.includes('shot-card-dimmed'), 'Pending changes are not covered by the dark processing card');
    assert.match(pendingWhileEncoding.html, /data-thumbnail-state="processing"/, 'Thumbnail still shows processing');
    assert.match(pendingWhileEncoding.html, /animate-spin/, 'Proxy spinner still shows');

    const pendingWhileAnalysing = card({ ingestState: 'changes-pending', analysisTasks: { shot: 'processing' } });
    assert.ok(pendingWhileAnalysing.classes.includes('ingest-card-needs-sync'));
    assert.ok(!pendingWhileAnalysing.classes.includes('shot-card-dimmed'), 'Analysis also yields to pending changes');

    const encodingOnly = card({ proxyState: 'encoding' });
    assert.ok(encodingOnly.classes.includes('shot-card-dimmed'), 'Processing without pending changes stays dark');

    const pendingIdle = card({ ingestState: 'changes-pending' });
    assert.ok(pendingIdle.classes.includes('ingest-card-needs-sync') && !pendingIdle.classes.includes('shot-card-dimmed'));
    console.log('PASS: pending changes take priority over the processing card style.');
})().catch(error => { console.error(error); process.exitCode = 1; });
