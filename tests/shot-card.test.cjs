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

    const status = html => html.match(/data-card-status="([^"]+)"/)[1];

    const pendingWhileEncoding = card({ ingestState: 'changes-pending', proxyState: 'encoding', proxyPercent: 40 });
    assert.equal(status(pendingWhileEncoding.html), 'working', 'Running work outranks pending changes');
    assert.ok(pendingWhileEncoding.classes.includes('card-pulse'), 'Working cards pulse');
    assert.match(pendingWhileEncoding.html, /data-thumbnail-state="processing"/, 'Thumbnail still shows processing');
    assert.match(pendingWhileEncoding.html, /animate-spin/, 'Proxy spinner still shows');
    assert.match(pendingWhileEncoding.html, /data-work-type="proxy"/);

    const queued = card({ ingestState: 'queued', editable: false, workKind: 'commit' });
    assert.equal(status(queued.html), 'queued');
    assert.ok(!queued.classes.includes('card-pulse'), 'Queued cards do not pulse');
    assert.match(queued.html, /aria-label="Editing locked"/);

    const pendingIdle = card({ ingestState: 'changes-pending' });
    assert.ok(pendingIdle.classes.includes('card-status-pending') && !pendingIdle.classes.includes('card-pulse'));

    const proxyFailed = card({ mediaReadiness: { state: 'unavailable', detail: 'Encoder crashed', retryTask: 'proxy', reason: 'job' } });
    assert.equal(status(proxyFailed.html), 'failed', 'A failed proxy marks the card Failed');
    assert.match(proxyFailed.html, /data-card-failure="proxy"[^>]*aria-label="Proxy failed. Show options"/, 'The proxy icon becomes a red !');
    assert.doesNotMatch(proxyFailed.html, /aria-label="Proxy: /);
    assert.match(proxyFailed.html, /data-thumbnail-state="not-ready"/);

    const analysisFailed = card({ libraryProxyReady: true, analysisTasks: { shot: 'error' },
        mediaReadiness: { state: 'unavailable', detail: 'Model missing', retryTask: 'analysis', reason: 'job' } });
    assert.match(analysisFailed.html, /data-card-failure="analysis"/, 'The insights icon becomes a red !');
    assert.match(analysisFailed.html, /aria-label="Proxy: Ready"/);

    const missing = card({ available: false });
    assert.equal(status(missing.html), 'failed');
    assert.match(missing.html, /aria-label="Source unavailable"/);
    assert.match(missing.html, /data-card-failure="source"/);
    assert.doesNotMatch(missing.html, /source unavailable</, 'No text label for a missing source');

    const informational = card({ warnings: ['A recording date has no timezone; it was not assumed to use the computer\'s timezone.'] });
    assert.equal(status(informational.html), 'idle', 'Informational warnings do not change the card');
    assert.doesNotMatch(informational.html, /Metadata incomplete/);
    const unreadable = card({ warnings: ['No video stream was confirmed; inspect this file before committing.'] });
    assert.equal(status(unreadable.html), 'failed', 'A file with no confirmed video stream is Failed');

    const transferHtml = renderToStaticMarkup(createElement(ClipViewProvider, { mode: 'import' },
        createElement(ShotCard, { shot: { ...shot, mediaReadiness: undefined }, transfer: { id: 'a', filename: 'a.mov', message: 'Disk full', eventId: 'e1', kind: 'commit' },
            selected: false, onSelect() {} })));
    assert.match(transferHtml, /data-card-status="failed"/);
    assert.match(transferHtml, /data-card-failure="commit"[^>]*aria-label="Commit failed. Show options"/);
    const retrying = renderToStaticMarkup(createElement(ClipViewProvider, { mode: 'import' },
        createElement(ShotCard, { shot: { ...shot, mediaReadiness: undefined, ingestState: 'queued', editable: false }, transfer: { id: 'a', filename: 'a.mov', message: 'Disk full', eventId: 'e1', kind: 'commit' },
            selected: false, onSelect() {} })));
    assert.match(retrying, /data-card-status="queued"/, 'A queued retry supersedes the earlier Commit failure');
    console.log('PASS: card status, failure icons and pulse follow the unified card states.');
})().catch(error => { console.error(error); process.exitCode = 1; });
