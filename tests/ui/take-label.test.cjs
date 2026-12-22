// The Take label turns red as a wrong Take is entered, and its reason is logged. Synthetic renderer check with no media.
const { join } = require('node:path');
if (!process.versions.electron) {
    const { spawnSync } = require('node:child_process');
    const { mkdtempSync, rmSync } = require('node:fs');
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const profile = mkdtempSync(join(require('node:os').tmpdir(), 'take-label-profile-'));
    try {
        const result = spawnSync(require('../background.cjs').electronPath(), [`--user-data-dir=${profile}`, __filename], { env: { ...env, TAKE_LABEL_ROOT: profile }, stdio: 'inherit' });
        if (result.error) console.error(result.error);
        process.exitCode = result.status ?? 1;
    } finally { rmSync(profile, { recursive: true, force: true }); }
} else {
    const { app, BrowserWindow, ipcMain } = require('electron');
    require('../background.cjs').runInBackground(require('electron'));
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const timer = setTimeout(() => { console.error('Take label check timed out'); app.exit(1); }, 30000);
    const metadata = { device: { model: 'ILME-FX30', manufacturer: 'Sony', software: null, evidence: null },
        codec: { name: 'h264', profile: null, bitDepth: 8, chroma: '4:2:0' },
        color: { label: 'Rec.709', primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', range: 'tv', evidence: null, confidence: 'declared', conflicts: [] },
        resolution: { width: 256, height: 144, displayWidth: 256, displayHeight: 144, rotation: 0 },
        frameRate: { nominal: 30, average: 30, rational: '30/1', mode: 'constant', evidence: null } };
    const ids = ['a', 'b'].map(letter => letter.repeat(64));
    const clip = (id, filename, take) => ({ id, filename, filePath: '/synthetic/' + filename, relativePath: filename, bytes: 100,
        timestamp: '2026-12-07T15:00:00Z', dateSource: 'camera', dateEvidence: '', dateConfidence: 'declared', cameraModel: 'ILME-FX30', durationSeconds: 60,
        metadata, fingerprint: { algorithm: 'sha256', scheme: 'sampled-sha256-v2', value: id, fileSize: 100, sampleBytes: 1, sampledBytes: 1 },
        hasThumbnail: false, warnings: [], available: true, editable: true,
        organization: { brand: null, production: null, scene: '', notes: '', tags: [], sequence: '', shot: 'INTRO', take, camera: 'A', rank: null } });
    let collection = { revision: 1, scans: [], shots: [clip(ids[0], 'clip_1.MP4', 1), clip(ids[1], 'clip_2.MP4', null)] };
    const vocabulary = { brand: [], series: [], production: [], tags: [] };
    const notes = new Map();
    ipcMain.handle('shots', () => collection);
    ipcMain.handle('notes', (_, list) => { for (const note of list) notes.set(note.shotId, note.message); });
    ipcMain.handle('update', (_, selected, action) => {
        collection = { ...collection, revision: collection.revision + 1, shots: collection.shots.map(shot => selected.includes(shot.id)
            ? { ...shot, organization: { ...shot.organization, [action.field]: action.field === 'take' ? Number(action.value) || null : action.value } } : shot) };
        return { collection, vocabulary };
    });
    app.whenReady().then(async () => {
        const preload = join(process.env.TAKE_LABEL_ROOT, 'take-label-preload.cjs');
        fs.writeFileSync(preload, `const {contextBridge,ipcRenderer}=require('electron');const off=()=>()=>{};contextBridge.exposeInMainWorld('desktop',{
            getBackendStatus:async()=>({state:'connected',health:{status:'ok'}}),getShots:()=>ipcRenderer.invoke('shots'),onShotsChanged:off,
            flushOrganizationText:async()=>{},getSaveStatus:async()=>({pending:0,failed:0}),onSaveStatusChanged:off,retryOrganizationSaves:async()=>{},
            getConfiguration:async()=>({libraryPath:null}),getTagVocabulary:async()=>(${JSON.stringify(vocabulary)}),updateOrganization:(ids,action)=>ipcRenderer.invoke('update',ids,action),
            noteTakeIssues:list=>ipcRenderer.invoke('notes',list),onOrphanCleanupRequested:off,setReprocessEnabled:async()=>{},onReprocessRequested:off,
            hasPreviewProxy:async()=>false,getShotThumbnail:async()=>null,getShotDetails:async()=>({file:{filename:'fixture',path:'/synthetic/fixture',bytes:100},embeddedMetadata:[],errors:[]})});`);
        const window = new BrowserWindow({ show: false, width: 1400, height: 900, webPreferences: { backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false, preload } });
        await window.loadFile(join(__dirname, '../../out/renderer/index.html'));
        const js = code => window.webContents.executeJavaScript(code);
        const until = async (test, message) => {
            for (let n = 0; n < 250; n++) { if (await test()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
            throw new Error(message);
        };
        const label = `document.querySelector('[data-attribute-field="take"] .attribute-label')`;
        const red = () => js(`${label}?.classList.contains('text-red-400') && getComputedStyle(${label}).color !== getComputedStyle(document.querySelector('[data-attribute-field="shot"] .attribute-label')).color`);
        const type = value => js(`(() => { const input = document.querySelector('[aria-label="Take"]');
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
            input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
        const noted = text => until(() => text === null ? notes.get(ids[1]) === null : notes.get(ids[1])?.includes(text), 'Logged: ' + text);
        await until(() => js(`!!document.getElementById('shot-${ids[1]}')`), 'Cards shown');
        await js(`document.getElementById('shot-${ids[1]}').click()`);
        await until(red, 'A clip with no Take is flagged beside a numbered one');
        await type('1');
        await noted('already used by clip_1.MP4 (Camera A)');
        assert.ok(await red(), 'A repeated Camera is flagged');
        if (process.env.TAKE_LABEL_SCREENSHOT) fs.writeFileSync(process.env.TAKE_LABEL_SCREENSHOT, (await window.webContents.capturePage()).toPNG());
        await type('3');
        await noted('no Take 2');
        assert.ok(await red(), 'A skipped number is flagged');
        await type('2');
        await noted(null);
        assert.ok(!await red(), 'The right Take clears the label and its log entry');
        assert.deepEqual(collection.shots.map(shot => shot.organization.take), [1, 2], 'Only the typed Take is saved');
        clearTimeout(timer);
        console.log('PASS: The Take label turns red for a wrong Take, logs why, and clears once it is right.');
        app.exit(0);
    }).catch(error => { console.error(error); app.exit(1); });
}
