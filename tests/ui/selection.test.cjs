// Synthetic renderer integration check. No source cards, media, or NAS access.
if (!process.versions.electron) {
    const { spawnSync } = require("node:child_process");
    const { mkdtempSync, rmSync } = require("node:fs");
    const { join } = require("node:path");
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const profile = mkdtempSync(join(require("node:os").tmpdir(), "shot-selection-profile-"));
    // With a mouse connected, macOS can give scroll bars their own space, which narrows the preview and so shortens it.
    // Measure the layout with the overlay scroll bars it is designed for, whatever is connected to this Mac.
    const scrollBars = ["-AppleShowScrollBars", "WhenScrolling"];
    try {
        const result = spawnSync(require('../background.cjs').electronPath(), [`--user-data-dir=${profile}`, __filename, ...scrollBars], { env, stdio: "inherit" });
        if (result.error) console.error(result.error);
        process.exitCode = result.status ?? 1;
    } finally {
        rmSync(profile, { recursive: true, force: true });
    }
} else {
    const { app, BrowserWindow, ipcMain, protocol } = require("electron");
    require('../background.cjs').runInBackground(require('electron'));
    const assert = require("node:assert/strict");
    const { mkdtemp, writeFile, rm } = require("node:fs/promises");
    const { tmpdir } = require("node:os");
    const { join } = require("node:path");
    protocol.registerSchemesAsPrivileged([
        {
            scheme: "shot-media",
            privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true },
        },
    ]);
    let root, window;
    app.on("window-all-closed", () => {});
    const timer = setTimeout(() => {
        console.error("Selection check timed out");
        app.exit(1);
    }, 30000);
    app.whenReady().then(async () => {
        try {
            root = await mkdtemp(join(tmpdir(), "shot-selection-check-"));
            let sources = ["A", "B"].map((id) => ({
                id,
                name: `Source ${id}`,
                path: `/synthetic/${id}`,
                type: "folder",
                cameraModels: [],
                available: true,
            }));
            const metadata = {
                device: { model: "ILME-FX30", manufacturer: "Sony", software: null, evidence: null },
                codec: { name: "h264", profile: null, bitDepth: 8, chroma: "4:2:0" },
                color: {
                    label: "Rec.709",
                    primaries: "bt709",
                    transfer: "bt709",
                    matrix: "bt709",
                    range: "tv",
                    evidence: null,
                    confidence: "declared",
                    conflicts: [],
                },
                resolution: { width: 256, height: 144, displayWidth: 256, displayHeight: 144, rotation: 0 },
                frameRate: { nominal: 30, average: 30, rational: "30/1", mode: "constant", evidence: null },
            };
            let collection = {
                revision: 1,
                scans: sources.map((source) => ({
                    discoveryId: source.id,
                    state: "complete",
                    clipCount: 3,
                    warnings: [],
                })),
                shots: Array.from({ length: 6 }, (_, i) => ({
                    id: String(i + 1).padStart(64, "0"),
                    filename: `Clip ${i + 1}.mp4`,
                    relativePath: `${i + 1}.mp4`,
                    filePath: `/synthetic/${i < 3 ? 'A' : 'B'}/${i + 1}.mp4`,
                    timestamp: `2026-11-0${i < 3 ? 1 : 2}T12:00:0${i}Z`,
                    dateSource: "embedded",
                    dateEvidence: "",
                    dateConfidence: "declared",
                    metadata: i < 3 ? metadata : { ...metadata, device: { ...metadata.device, model: "ZV-E10M2" } },
                    cameraModel: "ILME-FX30",
                    bytes: 100,
                    durationSeconds: 3,
                    hasThumbnail: false,
                    warnings: [],
                    available: true,
                    editable: true,
                    fingerprint: {
                        algorithm: "sha256",
                        scheme: "sampled-sha256-v2",
                        value: String(i + 1).padStart(64, "0"),
                        fileSize: 100,
                        sampleBytes: 262144,
                        sampledBytes: 100,
                    },
                    organization: { brand: null, production: null, scene: "", tags: [], notes: "" },
                })),
            };
            ipcMain.handle("fixture:sources", () => sources);
            ipcMain.handle("fixture:shots", () => collection);
            const vocabulary = {
                brand: ["acme", "studio"],
                series: [],
                production: ["demo-production"],
                links: { series: {}, productions: { "demo-production": { brands: [], series: null } } },
                tags: [
                    "music",
                    "music/edm",
                    "music/rock",
                    "studio",
                    ...Array.from({ length: 20 }, (_, i) => `topic-${String(i).padStart(2, "0")}`),
                ],
            };
            let failOrganizationSave = false;
            let optionSaves = 0;
            let failOptionsSave = false;
            const previewOptions = (removals) => ({
                reviewToken: "a".repeat(64),
                clips: collection.shots.flatMap((shot) => {
                    const data = shot.organization;
                    const removed = {
                        brand: data.brand && removals.brand.includes(data.brand) ? [data.brand] : [],
                        series: data.series && removals.series.includes(data.series) ? [data.series] : [],
                        production: data.production && removals.production.includes(data.production) ? [data.production] : [],
                        tags: data.tags.filter((value) => removals.tags.includes(value)),
                    };
                    return Object.values(removed).some((values) => values.length)
                        ? [
                              {
                                  key: shot.id,
                                  name: shot.filename,
                                  path: "/synthetic/" + shot.filename,
                                  status: "active",
                                  removals: removed,
                              },
                          ]
                        : [];
                }),
            });
            ipcMain.handle("fixture:preview-options", (_, removals) => previewOptions(removals));
            ipcMain.handle("fixture:save-options", (_, removals) => {
                // The fixture treats taking an option out of its section as removing it.
                for (const { field, name } of removals.unlinks ?? []) removals[field] = [...(removals[field] ?? []), name];
                if (failOptionsSave) {
                    failOptionsSave = false;
                    throw new Error("Synthetic option save failure");
                }
                optionSaves++;
                collection = {
                    ...collection,
                    revision: collection.revision + 1,
                    shots: collection.shots.map((shot) => ({
                        ...shot,
                        organization: {
                            ...shot.organization,
                            brand: removals.brand.includes(shot.organization.brand)
                                ? null
                                : shot.organization.brand,
                            production: removals.production.includes(shot.organization.production)
                                ? null
                                : shot.organization.production,
                            tags: shot.organization.tags.filter((value) => !removals.tags.includes(value)),
                            ...(shot.organization.series && removals.series?.includes(shot.organization.series) ? { series: undefined } : {}),
                        },
                    })),
                };
                window.webContents.send("shots:changed", {
                    revision: collection.revision,
                    vocabularyRevision: collection.revision,
                });
                for (const field of ["brand", "series", "production", "tags"])
                    vocabulary[field] = vocabulary[field].filter((value) => !removals[field].includes(value));
                return { vocabulary, collection };
            });
            const currentVocabulary = () => ({
                ...vocabulary,
                tags: [...new Set(collection.shots.flatMap((shot) => shot.organization.tags))].sort(),
            });
            ipcMain.handle("fixture:vocabulary", () => currentVocabulary());
            let failedEdit;
            const organize = (_, ids, action) => {
                if (failOrganizationSave) {
                    failOrganizationSave = false;
                    failedEdit = { ids, action };
                    throw new Error("Synthetic save failure");
                }
                if (["brand", "series", "production"].includes(action.field))
                    action = {
                        ...action,
                        value:
                            vocabulary[action.field].find(
                                (value) => value.toLowerCase() === action.value.toLowerCase(),
                            ) ?? action.value,
                    };
                collection = {
                    ...collection,
                    revision: collection.revision + 1,
                    shots: collection.shots.map((shot) => {
                        if (!ids.includes(shot.id)) return shot;
                        if (!shot.editable) throw new Error("Locked");
                        const data = structuredClone(shot.organization);
                        if (action.field === "all")
                        { Object.assign(data, { brand: null, production: null, scene: "", sequence: '', take: null, shot: '', camera: '', rank: null, tags: [], notes: "" }); delete data.keyAudio; delete data.role; }
                        else if (action.field === 'rank') data.rank = action.value || null;
                        else if (action.field === 'keyAudio') { if (action.value) data.keyAudio = action.value; else delete data.keyAudio; }
                        else if (action.field === 'role') { if (action.value) data.role = action.value; else delete data.role; }
                        else if (action.field === "notes" || action.field === "scene" || action.field === 'shot' || action.field === 'camera')
                            data[action.field] = action.value;
                        else if (action.field === "series") {
                            if (action.operation === "add") data.series = action.value;
                            else if (action.operation === "clear" || data.series === action.value) delete data.series;
                        }
                        else if (action.field === "brand" || action.field === "production") {
                            if (action.operation === "add") data[action.field] = action.value;
                            else if (action.operation === "clear" || data[action.field] === action.value) data[action.field] = null;
                        } else
                            data[action.field] =
                                action.operation === "add"
                                    ? [...new Set([...data[action.field], action.value])]
                                    : data[action.field].filter((tag) => tag !== action.value);
                        return { ...shot, organization: data };
                    }),
                };
                if (
                    action.field !== "notes" &&
                    action.operation === "add" &&
                    !vocabulary[action.field].includes(action.value)
                )
                    vocabulary[action.field].push(action.value);
                return { collection, vocabulary: currentVocabulary() };
            };
            ipcMain.handle("fixture:organization", organize);
            ipcMain.handle("fixture:retry-saves", () => {
                if (failedEdit) {
                    const { ids, action } = failedEdit;
                    failedEdit = undefined;
                    return organize(null, ids, action);
                }
            });
            let configuration = { version: 1, libraryPath: null };
            let cache = { bytes: 2048, files: 2 };
            let cancelLibrary = true;
            ipcMain.handle("fixture:configuration", () => configuration);
            ipcMain.handle("fixture:choose-library", () =>
                cancelLibrary ? null : { token: "library-choice", path: "/synthetic/library" },
            );
            ipcMain.handle("fixture:save-locations", () => ({
                configuration: (configuration = { ...configuration, libraryPath: "/synthetic/library" }),
            }));
            let resetCalls = 0;
            let failReset = false;
            const localSummary = () => ({
                ...cache,
                options: vocabulary.brand.length + vocabulary.production.length + vocabulary.tags.length,
                brands: vocabulary.brand.length,
                productions: vocabulary.production.length,
                tags: vocabulary.tags.length,
                records: 6,
                fingerprints: 6,
                sources: sources.length,
                clips: collection.shots.length,
            });
            ipcMain.handle("fixture:local-summary", localSummary);
            let lastClearSelection;
            ipcMain.handle("fixture:local-clear", (_, selection) => {
                if (failReset) {
                    failReset = false;
                    throw new Error("Synthetic reset failure");
                }
                resetCalls++;
                lastClearSelection = selection;
                cache = { bytes: 0, files: 0 };
                return { collection, configuration, workspaceReset: true };
            });
            ipcMain.handle("fixture:cache", () => cache);
            ipcMain.handle("fixture:clear-cache", () => (cache = { bytes: 0, files: 0 }));
            const ejectedSelections = [];
            ipcMain.handle("fixture:cancel", (_, ids) => {
                collection={...collection,revision:collection.revision+1,shots:collection.shots.map(shot=>ids.includes(shot.id)&&['queued','processing'].includes(shot.ingestState)?{...shot,editable:true,ingestState:undefined}:shot)};
                return collection;
            });
            ipcMain.handle("fixture:eject", (_, ids) => {
                const targets=collection.shots.filter(shot=>ids.includes(shot.id));
                if(targets.some(shot=>['queued','processing'].includes(shot.ingestState))) throw new Error('Stop queued clips first');
                ejectedSelections.push([...ids]);
                collection={...collection,revision:collection.revision+1,shots:collection.shots.filter(shot=>!ids.includes(shot.id))};
                return collection;
            });
            await writeFile(
                join(root, "preload.cjs"),
                `const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('desktop',{
                flushOrganizationText:async()=>{},getSaveStatus:async()=>({pending:0,failed:0}),onSaveStatusChanged:()=>()=>{},retryOrganizationSaves:()=>ipcRenderer.invoke('fixture:retry-saves'),
                getConfiguration:()=>ipcRenderer.invoke('fixture:configuration'),chooseLibrary:()=>ipcRenderer.invoke('fixture:choose-library'),saveConfigurationLocations:changes=>ipcRenderer.invoke('fixture:save-locations',changes),
                getCacheSummary:()=>ipcRenderer.invoke('fixture:cache'),clearCache:()=>ipcRenderer.invoke('fixture:clear-cache'),
                getLocalDataSummary:()=>ipcRenderer.invoke('fixture:local-summary'),clearLocalData:selection=>ipcRenderer.invoke('fixture:local-clear',selection),browseCache:async()=>{},getCacheInventory:async()=>({metadata:{files:1,bytes:200},thumbnails:{files:2,bytes:2048},fingerprints:{files:6,bytes:600},proxies:{files:1,bytes:4096},total:{files:10,bytes:6944}}),
                hasPreviewProxy:async()=>false,previewConfigurationOptions:removals=>ipcRenderer.invoke('fixture:preview-options',removals),saveConfigurationOptions:(removals,reviewToken)=>ipcRenderer.invoke('fixture:save-options',removals,reviewToken),getTagVocabulary:()=>ipcRenderer.invoke('fixture:vocabulary'),updateOrganization:(ids,action)=>ipcRenderer.invoke('fixture:organization',ids,action),
                getBackendStatus:async()=>({state:'connected',health:{status:'ok'}}),getShots:()=>ipcRenderer.invoke('fixture:shots'),
                onShotsChanged:listener=>{const fn=(_,value)=>listener(value);ipcRenderer.on('shots:changed',fn);return()=>ipcRenderer.removeListener('shots:changed',fn)},
                onOrphanCleanupRequested:()=>()=>{}, setReprocessEnabled:async()=>{}, onReprocessRequested:()=>()=>{},
                
                getShotThumbnail:async()=>null,getShotDetails:async()=>({file:{filename:'fixture',path:'/synthetic/fixture',bytes:100},embeddedMetadata:[],errors:[]}),
                cancelClips:ids=>ipcRenderer.invoke('fixture:cancel',ids),
                ejectClips:ids=>ipcRenderer.invoke('fixture:eject',ids)
            });`,
            );
            protocol.handle("shot-media", () => new Response(null, { status: 404 }));
            window = new BrowserWindow({
                show: false,
                width: 1800,
                height: 1118,
                webPreferences: {
                    backgroundThrottling: false,
                    sandbox: true,
                    contextIsolation: true,
                    nodeIntegration: false,
                    preload: join(root, "preload.cjs"),
                },
            });
            await window.loadFile(join(__dirname, "../../out/renderer/index.html"));
            const js = async (code) => {
                try {
                    return await window.webContents.executeJavaScript(code);
                } catch (error) {
                    console.error("Failed renderer check:", code);
                    throw error;
                }
            };
            const wait = async (code) => {
                for (let i = 0; i < 250; i++) {
                    if (await js(code)) return;
                    await new Promise((resolve) => setTimeout(resolve, 10));
                }
                throw new Error(`UI did not settle: ${code}`);
            };
            const click = async (label, modifiers = {}) => {
                const target = `document.querySelector('button[aria-label=${JSON.stringify(label)}],input[aria-label=${JSON.stringify(label)}]')`;
                await wait(`!!${target}`);
                await js(`${target}.dispatchEvent(new MouseEvent('click',{bubbles:true,...${JSON.stringify(modifiers)}}))`);
                await new Promise((resolve) => setTimeout(resolve, 15));
            };
            const inspect = (n, modifiers) => click(`Inspect Clip ${n}.mp4`, modifiers);
            // Configuration cleans up one Brand at a time, chosen by its label in the dropdown.
            const brandChoices = `Array.from(document.querySelectorAll('#options-brand-list [role="option"]')).map(o=>o.textContent.replace('✓',''))`;
            const chooseBrand = async (label) => {
                await wait(`${brandChoices}.includes(${JSON.stringify(label)})`);
                await js(`document.querySelector('#options-brand').click()`);
                await wait(`document.querySelector('#options-brand-list')?.hidden===false`);
                await js(`Array.from(document.querySelectorAll('#options-brand-list [role="option"] button')).find(b=>b.textContent.replace('✓','')===${JSON.stringify(label)}).click()`);
                await wait(`document.querySelector('#options-brand')?.textContent===${JSON.stringify(label)}&&document.querySelector('#options-brand-list')?.hidden`);
            };
            const removeBrand = async (label) => {
                await chooseBrand(label);
                await js(`Array.from(document.querySelectorAll('dialog button')).find(b=>b.textContent==='Remove Brand…').click()`);
                await wait(`document.querySelector('#remove-brand-title')?.textContent===${JSON.stringify(`Remove ${label}?`)}`);
                await js(`Array.from(document.querySelectorAll('dialog[role="alertdialog"] button')).find(b=>b.textContent==='Remove Brand').click()`);
                await wait(`!document.querySelector('#remove-brand-title')`);
            };
            const arrow = async (key) => {
                window.webContents.sendInputEvent({ type: "keyDown", keyCode: key });
                window.webContents.sendInputEvent({ type: "keyUp", keyCode: key });
                await new Promise((resolve) => setTimeout(resolve, 30));
            };
            const selected = () =>
                js(
                    `Array.from(document.querySelectorAll('button[aria-label^="Inspect "][aria-pressed="true"]')).map(b=>Number(b.getAttribute('aria-label').match(/Clip (\u005cd+)/)[1])).sort((a,b)=>a-b)`,
                );
            const push = async (shots) => {
                collection = { ...collection, revision: collection.revision + 1, shots };
                window.webContents.send("shots:changed", {
                    revision: collection.revision,
                    vocabularyRevision: collection.revision,
                });
                await new Promise((resolve) => setTimeout(resolve, 280));
            };
            await wait(`document.querySelectorAll('button[aria-label^="Inspect "]').length===6`);
            const originals = structuredClone(collection.shots);
            const encoding = {...originals[0],proxyState:'encoding',remoteProxy:true,proxyPercent:70};
            await push([encoding,...originals.slice(1)]);
            assert.equal(await js(`document.querySelector('[data-work-type="proxy"][data-remote="true"]').value`),70);
            await push([{...encoding,proxyState:'ready'},...originals.slice(1)]);
            assert.equal(await js(`document.querySelectorAll('[data-shot-progress]').length`),0);
            await push(originals);
            assert.equal(await js(`!!document.querySelector('aside [aria-label="Total clips"]')`), false, 'Sidebar has no redundant total');
            assert.equal(await js(`document.querySelector('[aria-label="Clear filters"]').hasAttribute('aria-pressed')`),false,'Clear is a neutral action');
            assert.equal(await js(`document.querySelector('[aria-label="Clear filters"]').disabled`),true,'Clear is disabled without any filters');
            assert.equal(await js(`!!document.querySelector('aside [aria-label="Add shots"]')`),false,'Sidebar has no Add button');
            await click("Filter shots by device: Sony ZV-E10 II");
            assert.equal(await js(`document.querySelector('[aria-label="Clear filters"]').disabled`),false,'A selected filter enables Clear');
            await wait(`document.querySelectorAll('button[aria-label^="Inspect "]').length===3`);
            assert.equal(await js(`document.querySelector('[aria-label="Clear filters"]').hasAttribute('aria-pressed')`),false,'Clear stays neutral with a device selected');
            assert.equal(await js(`!!document.querySelector('[aria-label="Inspect Clip 1.mp4"]')`),false,"Filtering uses per-clip metadata, independent of discovery folder");
            await click("Filter shots by device: Sony FX30");
            assert.equal(await js(`document.querySelector('[aria-label="Clear filters"]').hasAttribute('aria-pressed')`),false,'Clear stays neutral with multiple device filters');
            await click("Clear filters");
            await wait(`document.querySelectorAll('button[aria-label^="Inspect "]').length===6`);
            assert.equal(await js(`document.querySelector('[aria-label="Clear filters"]').hasAttribute('aria-pressed')`),false);
            assert.equal(await js(`document.querySelectorAll('[aria-label^="Filter shots by device:"][aria-pressed="true"]').length`),0,'All clears every device filter');
            await js(`(() => { const input=document.querySelector('[aria-label="Search shots"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'Clip 1'); input.dispatchEvent(new Event('input',{bubbles:true})); })()`);
            await wait(`document.querySelectorAll('[data-shot-card]').length===1`);
            assert.ok(await js(`!!document.querySelector('[aria-label="Inspect Clip 1.mp4"]')`),'Sidebar search narrows the grid');
            assert.equal(await js(`document.querySelector('[aria-label="Shot selection summary"]').textContent.trim()`),'1 shot total','Commit summary follows search results');
            assert.equal(await js(`document.querySelectorAll('[aria-label^="Filter shots by device:"]').length`),2,'Search leaves hierarchical device options unchanged');
            assert.equal(await js(`document.querySelector('[aria-label="Clear filters"]').disabled`),true,'Search alone does not enable Clear Filters');
            await click('Filter shots by device: Sony FX30');
            await click('Clear filters');
            assert.equal(await js(`document.querySelector('[aria-label="Search shots"]').value`),'Clip 1','Clearing filters preserves Search');
            await js(`(() => { const input=document.querySelector('[aria-label="Search shots"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,''); input.dispatchEvent(new Event('input',{bubbles:true})); })()`);
            await wait(`document.querySelectorAll('[data-shot-card]').length===6 && document.querySelector('[aria-label="Search shots"]')?.value===''`);
            await push(originals.map((shot, index) => ({ ...shot, organization: { ...shot.organization,
                brand: index < 2 ? null : 'Example', production: index < 3 ? 'Tour' : 'Build', tags: index < 3 ? ['studio'] : ['outside'],
            } })));
            await js(`(() => { const select=document.querySelector('[aria-label="Filter by Brand"]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(select,Array.from(select.options).find(o=>o.textContent.startsWith('Unassigned')).value); select.dispatchEvent(new Event('change',{bubbles:true})); })()`);
            await wait(`document.querySelectorAll('[data-shot-card]').length===2`);
            const reapplyDisabled = () => js(`document.querySelector('[aria-label="Refresh search and filters"]').disabled`);
            assert.equal(await reapplyDisabled(), true, 'A fresh query dims Reapply');
            await inspect(1);
            await push(collection.shots.map((shot, index) => index === 0
                ? { ...shot, organization: { ...shot.organization, brand: 'Example' } } : shot));
            assert.deepEqual(await selected(), [1], 'An edited clip stays selected in the Unassigned worklist');
            assert.equal(await js(`document.querySelectorAll('[data-shot-card]').length`), 2);
            await wait(`document.querySelector('[aria-label="Refresh search and filters"]')?.disabled===false`);
            await click('Refresh search and filters');
            await wait(`document.querySelectorAll('[data-shot-card]').length===1 && !document.querySelector('[aria-label="Inspect Clip 1.mp4"]')`);
            assert.equal(await reapplyDisabled(), true, 'Reapply dims again after rerunning the query');
            assert.equal(collection.shots[0].organization.brand, 'Example', 'Reapply keeps the local edit');
            await click('Clear filters');
            await click('Choose filter production');
            await click('Filter by production: Tour');
            await wait(`document.querySelectorAll('[data-shot-card]').length===3 && !!document.querySelector('[aria-label="Remove production filter Tour"]')`);
            await js(`(() => { const input=document.querySelector('[aria-label="Find filter production"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'Never create this'); input.dispatchEvent(new Event('input',{bubbles:true})); input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true})); })()`);
            assert.equal(await js(`document.querySelectorAll('[aria-label="Selected filter production"] > li').length`),1,'Typing an unknown option creates no filter or metadata');
            await click('Choose filter production');
            await click('Remove production filter Tour');
            await wait(`document.querySelectorAll('[data-shot-card]').length===6`);
            await click('Choose filter tags');await click('Filter by tags: studio');
            await wait(`document.querySelectorAll('[data-shot-card]').length===3 && !!document.querySelector('[aria-label="Remove tags filter studio"]')`);
            await click('Choose filter production');await click('Filter by production: Build');
            await js(`(() => { const select=document.querySelector('[aria-label="Filter by Brand"]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(select,Array.from(select.options).find(o=>o.textContent.startsWith('Unassigned')).value); select.dispatchEvent(new Event('change',{bubbles:true})); })()`);
            await wait(`document.querySelector('[aria-label="Choose filter tags"]')?.disabled && document.querySelector('[aria-label="Choose filter production"]')?.disabled`);
            assert.equal(await js(`document.querySelector('[aria-label="Remove tags filter studio"]').disabled`),false,'An incompatible selection can still be cleared');
            await click('Remove tags filter studio');
            await click('Clear filters');await push(originals);
            // Series filters between Brand and Production.
            assert.deepEqual(await js(`Array.from(document.querySelectorAll('[aria-label="Filters"] [aria-label="Filter by Brand"],[aria-label="Filters"] [aria-label^="Choose filter "]')).map(item=>item.getAttribute('aria-label'))`),
                ['Filter by Brand','Choose filter series','Choose filter production','Choose filter tags','Choose filter status']);
            await push(originals.map((shot, index) => ({ ...shot, organization: { ...shot.organization, ...(index < 2 ? { series: 'Diaries' } : index < 3 ? { series: 'Workshop' } : {}) } })));
            await wait(`document.querySelector('[aria-label="Refresh search and filters"]')?.disabled===false`);await click('Refresh search and filters');
            await click('Choose filter series');await click('Filter by series: Diaries');
            await wait(`document.querySelectorAll('[data-shot-card]').length===2 && !!document.querySelector('[aria-label="Remove series filter Diaries"]')`);
            await click('Clear filters');
            await click('Choose filter series');await click('Filter by series: No Series Set');
            await wait(`document.querySelectorAll('[data-shot-card]').length===3 && !!document.querySelector('[aria-label="Remove series filter No Series Set"]')`);
            await click('Clear filters');
            await wait(`document.querySelectorAll('[data-shot-card]').length===6`);
            // The loading animation runs only on cards in view, and follows the scroll position.
            const shimmers = `(() => { const pane=document.querySelector('[data-shot-scroll]').getBoundingClientRect();
                return Array.from(document.querySelectorAll('[data-thumbnail-shimmer]')).map(item=>{ const box=item.getBoundingClientRect();
                    return { shown:box.bottom>pane.top&&box.top<pane.bottom, running:item.getAnimations().length>0 }; }); })()`;
            await push(Array.from({ length: 90 }, (_, index) => ({ ...originals[index % 6], id: String(index + 1).padStart(64, '0'), filename: `Clip ${index + 1}.mp4` })));
            const settled = `(items=>items.length>0&&items.some(item=>item.shown)&&items.every(item=>item.shown===item.running))(${shimmers})`;
            await wait(settled);
            const top = await js(shimmers);
            assert.ok(top.some(item=>!item.shown),'Some loading cards are out of view');
            await js(`(() => { const pane=document.querySelector('[data-shot-scroll]'); pane.scrollTop=pane.scrollHeight; })()`);
            await wait(`${settled}&&(${shimmers}).at(-1).running&&!(${shimmers})[0].running`);
            await js(`document.querySelector('[data-shot-scroll]').scrollTop=0`);
            await push(originals);
            // The backend chooses a matching copy; the renderer receives one updated record.
            const relocated = { ...structuredClone(originals[0]), filename: "Copied Clip.mp4", filePath: "/synthetic/B/copy.mp4" };
            await push([relocated, ...originals.slice(1)]);
            await wait(`!!document.querySelector('[aria-label="Inspect Copied Clip.mp4"]')`);
            assert.equal(
                await js(`document.querySelectorAll('button[aria-label^="Inspect "]').length`),
                6,
                "Changing a clip's active file location keeps one workspace card",
            );
            await push(
                originals.map((shot, index) =>
                    index === 0
                        ? { ...shot, organization: { ...shot.organization, notes: "Original clip note" } }
                        : shot,
                ),
            );
            await inspect(1);
            await wait(`document.querySelector('[aria-label="Notes"]')?.value==='Original clip note'`);
            await push(
                collection.shots.map((shot, index) =>
                    index === 0 ? { ...shot, filename: "Renamed.mp4", relativePath: "renamed.mp4" } : shot,
                ),
            );
            await wait(
                `document.querySelector('[aria-label="Inspect Renamed.mp4"]')?.getAttribute('aria-pressed')==='true'`,
            );
            assert.equal(
                await js(`document.querySelector('[aria-label="Notes"]').value`),
                "Original clip note",
                "Renaming keeps the selected fingerprint and notes",
            );
            const samePathReplacement = {
                ...collection.shots[0],
                id: "f".repeat(64),
                fingerprint: { ...collection.shots[0].fingerprint, value: "f".repeat(64) },
                organization: { brand: null, production: null, scene: "", tags: [], notes: "" },
            };
            await push([samePathReplacement, ...collection.shots.slice(1)]);
            await wait(`document.querySelectorAll('button[aria-label^="Inspect "][aria-pressed="true"]').length===0`);
            await click("Inspect Renamed.mp4");
            await wait(`document.querySelector('[aria-label="Notes"]')?.value===''`);
            assert.equal(
                await js(`document.querySelector('[aria-label="Notes"]').value`),
                "",
                "New content at the same path cannot inherit selected notes",
            );
            await push(originals);
            await wait(`document.querySelectorAll('button[aria-label^="Inspect "]').length===6`);
            await wait(
                `document.querySelector('[aria-label="Library location"]')?.textContent.includes('Library Not Configured')`,
            );
            await click("Configuration");
            await wait(`!!document.querySelector('dialog[open] #options-brand')`);
            await wait(`${brandChoices}.includes('acme')`);
            assert.deepEqual(await js(brandChoices), ["acme", "studio", "No Brand"], "One dropdown lists the Brands, then No Brand");
            assert.deepEqual(await js(`Array.from(document.querySelectorAll('dialog h3')).map(e=>e.textContent)`), [
                "Series",
                "Productions",
                "Cache Summary",
            ], "The chosen Brand's Series and Productions sit in two columns");
            assert.equal(await js(`document.querySelector('[aria-label="Key for acme"]').textContent`), "acme", "The chosen Brand shows its key");
            assert.equal(await js(`document.querySelectorAll('dialog select').length`), 0, "Configuration has no reassign dropdowns");
            await js(`document.querySelector('#options-brand').click()`);
            assert.ok(await js(`document.querySelector('#options-brand-list').getBoundingClientRect().top>=document.querySelector('#options-brand').getBoundingClientRect().bottom`), "The Brand menu drops below the field");
            await js(`document.querySelector('#options-brand').click()`);
            assert.equal(await js(`getComputedStyle(document.querySelector('[aria-label="acme Productions"]')).height`), "192px", "The lists have a fixed height");
            assert.ok(
                await js(
                    `document.querySelector('[aria-label="Configured Library location"]').getBoundingClientRect().left > Array.from(document.querySelectorAll('dialog button')).find(b=>b.textContent==='Set Library Location').getBoundingClientRect().right`,
                ),
            );
            await removeBrand("acme");
            assert.ok(vocabulary.brand.includes("acme"), "Deletion is staged until Save");
            await js(
                `Array.from(document.querySelectorAll('dialog button')).find(b=>b.textContent==='Cancel').click()`,
            );
            await wait(`!document.querySelector('dialog[open]')`);
            await click("Configuration");
            await removeBrand("acme");
            await chooseBrand("No Brand");
            await click("Remove Production demo-production from No Brand");
            const organizationBeforeSave = collection.shots.map((shot) => structuredClone(shot.organization));
            failOptionsSave = true;
            await click("Save configuration");
            await wait(`document.querySelector('dialog [role="alert"]')?.textContent.includes('Could not save')`);
            assert.equal(
                await js(`${brandChoices}.includes('acme')`),
                false,
                "Failure retains staged deletions",
            );
            await click("Save configuration");
            await wait(`!document.querySelector('dialog[open]')`);
            assert.equal(optionSaves, 1);
            assert.ok(!vocabulary.brand.includes("acme"));
            assert.ok(!vocabulary.production.includes("demo-production"));
            assert.ok(vocabulary.tags.includes("topic-00"));
            assert.deepEqual(
                collection.shots.map((shot) => shot.organization),
                organizationBeforeSave,
                "Configuration never changes clip information",
            );
            await click("Configuration");
            await wait(`${brandChoices}.includes('studio')`);
            collection = {
                ...collection,
                revision: collection.revision + 1,
                shots: collection.shots.map((shot, index) =>
                    index < 2
                        ? {
                              ...shot,
                              organization: {
                                  ...shot.organization,
                                  brand: "studio",
                                  tags: ["music", "studio"],
                                  notes: "Keep notes",
                              },
                          }
                        : shot,
                ),
            };
            const affectedBefore = structuredClone(collection.shots.map((shot) => shot.organization));
            await removeBrand("studio");
            await click("Save configuration");
            await wait(
                `document.querySelector('[role="alertdialog"]')?.textContent.includes('saved options and 2 shot drafts')`,
            );
            assert.equal(
                await js(`document.querySelectorAll('[aria-label="Shots affected by removal"] tbody tr').length`),
                2,
            );
            assert.ok(
                await js(
                    `document.querySelector('[aria-label="Shots affected by removal"]').textContent.includes('Brand: studio')`,
                ),
            );
            assert.equal(await js(`document.querySelectorAll('[aria-label="Active shot"]').length`), 2);
            assert.equal(
                await js(`document.querySelector('#remove-options-title').textContent`),
                "Remove Saved Values?",
            );
            assert.ok(
                await js(
                    `(()=>{const cols=document.querySelectorAll('[aria-label="Shots affected by removal"] th');return cols[1].textContent==='Metadata to Remove'&&Math.abs(cols[0].getBoundingClientRect().width-cols[1].getBoundingClientRect().width)<1})()`,
                ),
            );
            await js(`document.querySelector('[role="alertdialog"] button').click()`);
            await wait(`!document.querySelector('[role="alertdialog"]')`);
            assert.deepEqual(
                collection.shots.map((shot) => shot.organization),
                affectedBefore,
                "Cancel preserves all assignments",
            );
            await wait(`${brandChoices}.includes('studio')`);
            assert.equal(
                await js(`document.querySelector('[aria-label="Save configuration"]').disabled`),
                true,
                "Cancel restores the list and clears staged changes",
            );
            await removeBrand("studio");
            await click("Save configuration");
            await wait(`!!document.querySelector('[aria-label="Shots affected by removal"]')`);
            if (process.env.SHOT_MANAGER_OPTIONS_SCREENSHOT)
                await writeFile(
                    process.env.SHOT_MANAGER_OPTIONS_SCREENSHOT,
                    (await window.webContents.capturePage()).toPNG(),
                );
            await click("Confirm remove saved values");
            await wait(`!document.querySelector('dialog[open]')`);
            assert.equal(collection.shots[0].organization.brand, null);
            assert.deepEqual(collection.shots[0].organization.tags, ["music", "studio"]);
            assert.equal(collection.shots[0].organization.notes, "Keep notes");
            assert.ok(!vocabulary.brand.includes("studio"));
            await click("Configuration");
            await wait(`!!document.querySelector('#options-brand')`);
            assert.equal(await js(`!!document.querySelector('[aria-label="Tags options"]')`), false);
            await wait(`document.querySelector('[aria-label="Cache summary"]')?.textContent.includes('6.8 KB used')`);
            assert.ok(await js(`document.querySelector('[aria-label="Cache summary"]').textContent.includes('Proxies: 4.0 KB')`));
            assert.ok(await js(`document.querySelector('#cache-summary-title + p + p').textContent.includes('90 days')`));
            if (process.env.SHOT_MANAGER_CONFIGURATION_SCREENSHOT) {
                await new Promise((resolve) => setTimeout(resolve, 150));
                await writeFile(
                    process.env.SHOT_MANAGER_CONFIGURATION_SCREENSHOT,
                    (await window.webContents.capturePage()).toPNG(),
                );
            }
            await js(
                `Array.from(document.querySelectorAll('dialog button')).find(b=>b.textContent==='Set Library Location').click()`,
            );
            await wait(`!Array.from(document.querySelectorAll('dialog button')).some(b=>b.textContent==='Choosing…')`);
            assert.equal(configuration.libraryPath, null, "Cancel preserves configuration");
            cancelLibrary = false;
            await js(
                `Array.from(document.querySelectorAll('dialog button')).find(b=>b.textContent==='Set Library Location').click()`,
            );
            await wait(
                `document.querySelector('[aria-label="Configured Library location"]')?.textContent==='/synthetic/library'`,
            );
            assert.equal(configuration.libraryPath, null, "Picker only stages the location");
            assert.equal(await js(`document.querySelector('[aria-label="Save configuration"]').disabled`), false);
            await click("Save configuration");
            await wait(`!document.querySelector('dialog[open]')`);
            await click("Configuration");
            await wait(`!!document.querySelector('dialog[open]')`);
            assert.equal(
                await js(`document.querySelector('[aria-label="Local Data usage"]')===null`),
                true,
                "No usage status beside Clear Cache",
            );
            await js(
                `Array.from(document.querySelectorAll('dialog button')).find(b=>b.textContent==='Clear Cache').click()`,
            );
            await wait(`!!document.querySelector('[aria-label="Confirm clear cache"]')`);
            await js(`document.querySelector('[role="alertdialog"] button').click()`);
            await wait(`!document.querySelector('[role="alertdialog"]')`);
            assert.equal(resetCalls, 0, "Cancel preserves local records");
            await js(
                `Array.from(document.querySelectorAll('dialog button')).find(b=>b.textContent==='Clear Cache').click()`,
            );
            await wait(`!!document.querySelector('[aria-label="Confirm clear cache"]')`);
            await js(
                `document.querySelector('[role="alertdialog"]').dispatchEvent(new Event('cancel',{bubbles:true,cancelable:true}))`,
            );
            await wait(`!document.querySelector('[role="alertdialog"]') && !!document.querySelector('dialog[open]')`);
            await js(
                `Array.from(document.querySelectorAll('dialog button')).find(b=>b.textContent==='Clear Cache').click()`,
            );
            await wait(`!!document.querySelector('[aria-label="Confirm clear cache"]')`);
            assert.equal(await js(`document.querySelectorAll('[role="alertdialog"] input:checked').length`), 5, 'All categories start checked for deletion');
            await js(`document.querySelectorAll('[role="alertdialog"] input:checked').forEach(input=>input.click())`);
            assert.ok(await js(`document.querySelector('[aria-label="Confirm clear cache"]').disabled`),'Clear Cache requires a category');
            await js(`document.querySelectorAll('[role="alertdialog"] input:not([aria-label="Delete proxies"])').forEach(input=>input.click())`);
            failReset = true;
            await click("Confirm clear cache");
            await wait(`!!document.querySelector('[role="alertdialog"] [role="alert"]')`);
            await click("Confirm clear cache");
            await wait(`!!document.querySelector('#configuration-title') && !document.querySelector('#clear-cache-title')`);
            await click('Close configuration');
            await wait(`!document.querySelector('dialog[open]')`);
            assert.equal(resetCalls, 1);
            assert.deepEqual(lastClearSelection, {
                catalogue: true,
                metadata: true,
                thumbnails: true,
                fingerprints: true,
                proxies: false,
            });
            assert.equal(configuration.libraryPath, "/synthetic/library", "Clear Cache preserves Library setting");
            assert.equal(sources.length, 2, "Clear Cache preserves sources");
            await wait(`document.querySelector('[aria-label="Library location"]')?.textContent==='/synthetic/library'`);
            await wait(`document.querySelectorAll('button[aria-label^="Inspect "]').length===6`);
            assert.equal(await js(`document.querySelector('button[aria-label="Reverse order"]')`), null);
            assert.equal(await js(`document.querySelector('main > section header')`), null);
            assert.ok(
                await js(`document.querySelector('footer').textContent.includes('6 shots total')`),
            );
            assert.equal(await js(`document.querySelectorAll('[data-shot-card] button[aria-label^="Inspect "]').length`), 6);
            assert.equal(await js(`document.querySelectorAll('button[aria-label^="Skip Clip "]').length`), 0);
            window.webContents.focus();
            await js(`document.querySelector('button[aria-label="Inspect Clip 1.mp4"]').focus()`);
            for (const modifiers of [[], ["shift"]]) {
                window.webContents.sendInputEvent({ type: "keyDown", keyCode: "Tab", modifiers });
                window.webContents.sendInputEvent({ type: "keyUp", keyCode: "Tab", modifiers });
                await new Promise((resolve) => setTimeout(resolve, 15));
                assert.equal(await js(`document.activeElement.getAttribute('aria-label')`), "Inspect Clip 1.mp4");
            }
            assert.equal(
                await js(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true}))`),
                false,
            );
            await js(`document.activeElement.blur()`);
            await inspect(1);
            assert.deepEqual(await selected(), [1]);
            await inspect(1);
            assert.deepEqual(await selected(), []);
            await inspect(1);
            await arrow("Left");
            assert.deepEqual(await selected(), [2]);
            await arrow("Right");
            assert.deepEqual(await selected(), [1]);
            await arrow("Right");
            assert.deepEqual(await selected(), [1]);
            await inspect(6);
            await arrow("Left");
            assert.deepEqual(await selected(), [6]);
            await inspect(5);
            await arrow("Down");
            assert.deepEqual(await selected(), [2]);
            await arrow("Up");
            assert.deepEqual(await selected(), [5]);
            await arrow("Up");
            assert.deepEqual(await selected(), [5]);
            window.setSize(1400, 1080);
            await wait(
                `document.querySelector('button[aria-label="Inspect Clip 4.mp4"]')?.getBoundingClientRect().top>document.querySelector('button[aria-label="Inspect Clip 5.mp4"]')?.getBoundingClientRect().top+8`,
            );
            await arrow("Down");
            assert.deepEqual(await selected(), [4]);
            await arrow("Up");
            assert.deepEqual(await selected(), [6]);
            window.setSize(1400, 560);
            await wait(`document.querySelector('[data-shot-scroll]')?.clientHeight<500`);
            await inspect(4);
            await arrow("Down");
            assert.deepEqual(await selected(), [3]);
            assert.ok(
                await js(
                    `(()=>{const viewport=document.querySelector('[data-shot-scroll]').getBoundingClientRect(),card=document.querySelector('button[aria-label="Inspect Clip 3.mp4"]').getBoundingClientRect();return card.top>=viewport.top+19&&card.bottom<=viewport.bottom-19})()`,
                ),
            );
            await arrow("Up");
            assert.deepEqual(await selected(), [4]);
            await arrow("Up");
            assert.deepEqual(await selected(), [6]);
            assert.ok(
                await js(
                    `(()=>{const card=document.querySelector('button[aria-label="Inspect Clip 6.mp4"]'),heading=card.closest('[data-shot-day]').querySelector('h3').getBoundingClientRect(),viewport=document.querySelector('[data-shot-scroll]').getBoundingClientRect();return heading.top>=viewport.top+19&&card.getBoundingClientRect().bottom<=viewport.bottom-19})()`,
                ),
            );
            await js(
                `(()=>{const viewport=document.querySelector('[data-shot-scroll]');viewport.scrollTop=viewport.scrollHeight})()`,
            );
            assert.ok(
                await js(
                    `(()=>{const viewport=document.querySelector('[data-shot-scroll]'),cards=document.querySelectorAll('[data-shot-card] > button'),last=cards[cards.length-1].getBoundingClientRect();return viewport.scrollHeight>viewport.clientHeight&&viewport.getBoundingClientRect().bottom-last.bottom>=39})()`,
                ),
                "Last card should have visible bottom padding when fully scrolled",
            );
            window.setSize(1800, 1118);
            await wait(
                `Math.abs(document.querySelector('button[aria-label="Inspect Clip 4.mp4"]')?.getBoundingClientRect().top-document.querySelector('button[aria-label="Inspect Clip 5.mp4"]')?.getBoundingClientRect().top)<8`,
            );
            await inspect(1);
            await js(`document.querySelector('button[aria-label="Inspect Clip 1.mp4"]').focus()`);
            window.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
            window.webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
            await wait(`document.querySelectorAll('button[aria-label^="Inspect "][aria-pressed="true"]').length===0`);
            assert.equal(await js(`document.activeElement?.getAttribute('aria-label')==='Inspect Clip 1.mp4'`), false);
            await inspect(1);
            assert.equal(await js(`!!document.querySelector('#clip-inspector [aria-label="Skip selected shots"]')`), false);
            const inspectorLayout = () => js(`Array.from(document.querySelectorAll(
                '#clip-inspector [data-inspector-preview], #clip-inspector [role="tablist"], #clip-inspector [data-attribute-field]'
            ), element => element.getBoundingClientRect().top)`);
            const singleLayout = await inspectorLayout();
            await inspect(2, { metaKey: true });
            assert.deepEqual(await selected(), [1, 2]);
            assert.deepEqual(await inspectorLayout(), singleLayout, "Selecting multiple shots keeps the preview, tabs and fields aligned");
            assert.equal(await js(`document.querySelector('#clip-inspector h2').textContent`), "2 Selected Shots");
            assert.equal(await js(`document.querySelector('#clip-inspector video')`), null);
            assert.deepEqual(
                await js(
                    `Array.from(document.querySelectorAll('ul[aria-label="Selected shots"] li')).map(item=>item.textContent)`,
                ),
                ["Clip 2.mp4", "Clip 1.mp4"],
            );
            assert.equal(
                await js(`document.querySelector('ul[aria-label="Selected shots"] li').title`),
                "/synthetic/A/2.mp4",
            );
            assert.equal(
                await js(
                    `Array.from(document.querySelectorAll('#clip-inspector button')).some(b=>b.textContent==='Clear selection')`,
                ),
                false,
            );
            await inspect(1, { ctrlKey: true });
            assert.deepEqual(await selected(), [2]);
            await inspect(3, { metaKey: true });
            await arrow("Left");
            assert.deepEqual(await selected(), [4]);
            await inspect(2);
            await inspect(3, { metaKey: true });
            assert.deepEqual(await selected(), [2, 3]);
            assert.equal(await js(`document.querySelector('[aria-label="Shot selection summary"]').textContent.trim()`), '2 shots selected');
            if (process.env.SHOT_MANAGER_SELECTION_SCREENSHOT) {
                await new Promise((resolve) => setTimeout(resolve, 350));
                await writeFile(
                    process.env.SHOT_MANAGER_SELECTION_SCREENSHOT,
                    (await window.webContents.capturePage()).toPNG(),
                );
            }
            await js(`document.querySelector('main > section').click()`);
            assert.deepEqual(await selected(), []);
            await js(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
            await wait(`document.querySelectorAll('button[aria-label^="Inspect "][aria-pressed="true"]').length===0`);
            await inspect(2);
            await arrow("Right");
            assert.deepEqual(await selected(), [1]);
            await js(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
            await inspect(2);
            await inspect(5, { shiftKey: true });
            assert.deepEqual(await selected(), [2, 3, 4, 5]);
            await inspect(6, { shiftKey: true, metaKey: true });
            assert.deepEqual(await selected(), [2, 3, 4, 5, 6]);
            await inspect(6);
            assert.deepEqual(await selected(), [6]);
            await js(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
            await wait(`document.querySelectorAll('button[aria-label^="Inspect "][aria-pressed="true"]').length===0`);
            await inspect(1);
            await click("Filter shots by device: Sony ZV-E10 II");
            await wait(`document.querySelectorAll('button[aria-label^="Inspect "]').length===3`);
            assert.deepEqual(await selected(), []);
            assert.equal(await js(`document.querySelector('[aria-label="Shot selection summary"]').textContent.trim()`),'3 shots total','Commit excludes hidden selections');
            await inspect(5);
            await arrow("Down");
            assert.deepEqual(await selected(), [5]);
            await arrow("Right");
            assert.deepEqual(await selected(), [4]);
            await arrow("Right");
            assert.deepEqual(await selected(), [4]);
            await js(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
            await click("Filter shots by device: Sony ZV-E10 II");
            await wait(`document.querySelectorAll('button[aria-label^="Inspect "]').length===6`);
            await push(
                collection.shots.map((shot) => (shot.filename === "Clip 2.mp4" ? { ...shot, editable: false } : shot)),
            );
            await inspect(3);
            await arrow("Right");
            assert.deepEqual(await selected(), [1]);
            await inspect(5);
            await arrow("Down");
            assert.deepEqual(await selected(), [3]);
            await push(collection.shots.map((shot) => ({ ...shot, editable: true })));
            await inspect(5);
            await arrow("Left");
            assert.deepEqual(await selected(), [6]);
            await arrow("Right");
            assert.deepEqual(await selected(), [5]);
            await arrow("Down");
            assert.deepEqual(await selected(), [2]);
            await arrow("Up");
            assert.deepEqual(await selected(), [5]);
            await inspect(2, { shiftKey: true });
            assert.deepEqual(await selected(), [2, 3, 4, 5]);
            await inspect(1);
            await push(
                collection.shots.map((shot) =>
                    shot.filename === "Clip 1.mp4" ? { ...shot, available: false, editable: true } : shot,
                ),
            );
            assert.equal(await js(`document.querySelector('button[aria-label="Inspect Clip 1.mp4"]').disabled`), false);
            await wait(`Array.from(document.querySelectorAll('#clip-inspector [role="status"]')).some(el=>el.textContent.trim()==='source unavailable')`);
            assert.equal(
                await js(`document.querySelector('button[aria-label="Set current frame as thumbnail"]').disabled`),
                true,
            );
            await inspect(1);
            await inspect(1);
            assert.deepEqual(await selected(), [1]);
            await arrow("Left");
            assert.deepEqual(await selected(), [2]);
            await arrow("Right");
            assert.deepEqual(await selected(), [1]);
            await push(collection.shots.map((shot) => ({ ...shot, available: true, editable: true })));
            await push(
                collection.shots.map((shot) => (shot.filename === "Clip 1.mp4" ? { ...shot, editable: false } : shot)),
            );
            assert.equal(await js(`document.querySelector('button[aria-label="Inspect Clip 1.mp4"]').disabled`), false, 'Locked metadata does not block selecting a clip for Eject');
            await push(collection.shots.map((shot) => ({ ...shot, editable: true })));
            await push(collection.shots.filter((shot) => shot.filename !== "Clip 1.mp4"));
            await wait(`document.querySelector('[aria-label="Shot selection summary"]')?.textContent.trim()==='5 shots total'`);
            assert.deepEqual(await selected(), []);
            await inspect(2);
            await inspect(3, {metaKey:true});
            await click("Eject selected shots");
            await wait(`!!document.querySelector('#eject-title')`);
            assert.equal(collection.shots.length,5,'Eject makes no changes before confirmation');
            assert.equal(await js(`document.querySelector('dialog p').textContent`),'Remove these shots from the workspace.');
            assert.equal(await js(`document.querySelectorAll('dialog ul[aria-label="Affected shots"] li').length`),2);
            await js(`document.querySelector('dialog[open]').dispatchEvent(new Event('cancel',{bubbles:true,cancelable:true}))`);
            await wait(`!document.querySelector('#eject-title')`);
            assert.deepEqual(await selected(),[2,3],'Dismissed Eject preserves selection');
            await click("Eject selected shots");
            await wait(`!!document.querySelector('#eject-title')`);
            await click("Confirm eject shots");
            await wait(`document.querySelectorAll('button[aria-label^="Inspect "]').length===3`);
            await wait(`document.querySelector('[aria-label="Shot selection summary"]')?.textContent.trim()==='3 shots total'`);
            assert.deepEqual(await selected(), []);
            assert.equal(
                await js(
                    `Array.from(document.querySelectorAll('footer button')).find(b=>b.textContent==='Commit').disabled`,
                ),
                true,
            );
            Object.assign(vocabulary, {
                brand: ["acme", "studio"],
                series: [],
                production: ["demo-production"],
                tags: [
                    "music",
                    "music/edm",
                    "music/rock",
                    "studio",
                    ...Array.from({ length: 20 }, (_, i) => `topic-${String(i).padStart(2, "0")}`),
                ],
            });
            await push(
                collection.shots.map((shot) =>
                    shot.filename === "Clip 6.mp4"
                        ? { ...shot, organization: { ...shot.organization, tags: [...vocabulary.tags] } }
                        : shot,
                ),
            );
            const fill = async (label, value) => {
                const field = ["Production", "Brand"].includes(label) ? label : null;
                if (field && !(await js(`!!document.querySelector('input[aria-label=${JSON.stringify(label)}]')`)))
                    await click(`${field} selection`);
                await js(
                    `(()=>{const input=document.querySelector('[aria-label=${JSON.stringify(label)}]');input.focus();const prototype=input.tagName==='SELECT'?HTMLSelectElement.prototype:input.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(prototype,'value').set.call(input,${JSON.stringify(value)});input.dispatchEvent(new Event(input.tagName==='SELECT'?'change':'input',{bubbles:true}))})()`,
                );
                await new Promise((resolve) => setTimeout(resolve, 10));
            };
            const tag = async (label, value, key = " ") => {
                if (label !== "Tags" && key === " ") key = "Enter";
                await fill(label, value);
                await js(
                    `document.querySelector('[aria-label=${JSON.stringify(label)}]').dispatchEvent(new KeyboardEvent('keydown',{key:${JSON.stringify(key)},bubbles:true,cancelable:true}))`,
                );
                await wait(
                    `!Array.from(document.querySelectorAll('#clip-inspector [role="status"]')).some(node=>node.textContent==='Saving…')`,
                );
            };
            await inspect(4);
            await wait(`document.querySelector('button[aria-label="Production selection"]')?.disabled===false`);
            assert.deepEqual(await js(`Array.from(document.querySelectorAll('[data-brand-row] [data-attribute-field]')).map(e=>e.dataset.attributeField)`), ['brand', 'series', 'production']);
            assert.deepEqual(await js(`Array.from(document.querySelectorAll('[data-clip-grouping] > div')).map(row=>Array.from(row.querySelectorAll(':scope > [data-attribute-field]')).map(e=>e.dataset.attributeField))`),
                [['sequence', 'shot', 'take'], ['role', 'camera', 'rank']], 'Rows read Sequence, Shot, Take, then Role, Camera, Rank');
            assert.deepEqual(
                await js(
                    `Array.from(document.querySelectorAll('#clip-inspector [data-attribute-field]')).map(node=>node.dataset.attributeField)`,
                ),
                ["brand", "series", "production", "sequence", "shot", "take", "role", "camera", "keyAudio", "rank", "scene", "notes", "tags"],
            );
            await fill("Scene", "Walking home, before sunset.");
            await wait(
                `!Array.from(document.querySelectorAll('#clip-inspector [role="status"]')).some(node=>node.textContent==='Saving…')`,
            );
            assert.equal(
                collection.shots.find((shot) => shot.filename === "Clip 4.mp4").organization.scene,
                "Walking home, before sunset.",
            );
            assert.equal(await js(`document.querySelector('[aria-label="Scene"]').maxLength`), 80);
            await fill("Scene", "bad/path");
            assert.equal(
                await js(`document.querySelector('[aria-label="Scene"]').value`),
                "Walking home, before sunset.",
                "Unsupported filename characters are rejected without changing the saved Scene",
            );
            assert.equal(
                await js(`document.querySelector('[aria-label="Scene"]').getAttribute('aria-invalid')`),
                "true",
            );
            await fill("Scene", "Walking home, before sunset.");
            await js(`document.querySelector('[aria-label="Notes"]').focus()`);
            const checkAttributeFit = async () => {
                const fit = await js(
                    `(() => {
                        const panel = document.querySelector('#clip-inspector-content');
                        const bounds = panel.getBoundingClientRect();
                        const fields = ['Scene','Notes','Tags','Clear selected shot information','Revert pending shot attributes'].map(label => {
                            const input = document.querySelector('[aria-label="'+label+'"]');
                            const rect = (label === 'Tags' ? input.closest('.tag-control') : input).getBoundingClientRect();
                            return {label, top: rect.top, bottom: rect.bottom, visible: rect.top >= bounds.top && rect.bottom <= bounds.bottom};
                        });
                        return {panelHeight: panel.clientHeight, scrollHeight: panel.scrollHeight, fields};
                    })()`,
                );
                assert.ok(
                    fit.fields.every((field) => field.visible) && fit.scrollHeight <= fit.panelHeight + 1,
                    `All attributes fit at the default window size: ${JSON.stringify(fit)}`,
                );
                if (process.env.SHOT_MANAGER_SCENE_SCREENSHOT)
                    await writeFile(
                        process.env.SHOT_MANAGER_SCENE_SCREENSHOT,
                        (await window.webContents.capturePage()).toPNG(),
                    );
            };
            await checkAttributeFit();

            await inspect(6);
            await wait(`document.querySelectorAll('[data-tag][data-field="tags"]').length===24`);
            const visibleTagRows = await js(`(() => {
                const field = document.querySelector('[data-attribute-field="tags"] .tag-control');
                const bounds = field.getBoundingClientRect();
                const visible = Array.from(field.querySelectorAll('[data-tag]'), chip => chip.getBoundingClientRect())
                    .filter(rect => rect.top >= bounds.top && rect.bottom <= bounds.bottom);
                return new Set(visible.map(rect => rect.top)).size;
            })()`);
            assert.equal(visibleTagRows, 2, 'A large tag set shows two complete rows');
            const buttonGaps = await js(`(() => {
                const tags = document.querySelector('[data-attribute-field="tags"] .tag-control').getBoundingClientRect();
                const buttons = document.querySelector('.attribute-clear button').getBoundingClientRect();
                const footer = document.querySelector('footer').getBoundingClientRect();
                return { above: buttons.top - tags.bottom, below: footer.top - buttons.bottom };
            })()`);
            assert.equal(buttonGaps.above, 16);
            assert.ok(Math.abs(buttonGaps.below - buttonGaps.above) <= 2, `Balanced gaps above and below Clear/Revert: ${JSON.stringify(buttonGaps)}`);
            await checkAttributeFit();
            await inspect(4);

            const initialPreview = await js(`(() => { const image=document.querySelector('#clip-inspector .preview-image').getBoundingClientRect(); return {width:image.width,height:image.height}; })()`);
            await js(`document.querySelector('[aria-label="Resize shot inspector"]').dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true,cancelable:true}))`);
            await wait(`document.querySelector('#clip-inspector .preview-image')?.getBoundingClientRect().height>${initialPreview.height + 100}`);
            assert.ok(await js(`document.querySelector('#clip-inspector .preview-image').getBoundingClientRect().width>${initialPreview.width + 100}`), "Expanding the inspector enlarges the video image in both dimensions");
            await js(`document.querySelector('[aria-label="Resize shot inspector"]').dispatchEvent(new KeyboardEvent('keydown',{key:'Home',bubbles:true,cancelable:true}))`);
            await wait(`Math.abs(document.querySelector('#clip-inspector .preview-image')?.getBoundingClientRect().width-${initialPreview.width})<1`);
            await js(`document.querySelector('#clip-inspector-content').scrollTop=0`);
            await checkAttributeFit();

            await click("Production selection");
            await wait(`!!document.querySelector('[role="listbox"][aria-label="Production suggestions"]')`);
            assert.ok(
                await js(
                    `document.querySelector('[role="listbox"][aria-label="Production suggestions"]').textContent.includes('demo-production')`,
                ),
            );
            if (process.env.SHOT_MANAGER_DROPDOWN_SCREENSHOT)
                await writeFile(
                    process.env.SHOT_MANAGER_DROPDOWN_SCREENSHOT,
                    (await window.webContents.capturePage()).toPNG(),
                );
            assert.ok(
                await js(`document.querySelector('[role="tab"][aria-selected="true"]').textContent==='Attributes'`),
            );
            await fill("Production", "Alpha Production");
            assert.equal(await js(`document.querySelector('input[aria-label="Production"]').value`), "Alpha Production");
            await js(
                `document.querySelector('input[aria-label="Production"]').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))`,
            );
            await wait(`!!document.querySelector('[data-field="production"][data-tag="Alpha Production"]')`);
            assert.equal(await js(`document.querySelector('[data-tag="Alpha Production"]').getAttribute('style')`), null);
            failOrganizationSave = true;
            await tag("Production", "retry-me");
            await wait(`!!document.querySelector('[aria-label="Retry organization save"]')`);
            assert.equal(await js(`document.querySelector('[data-tag="retry-me"]')`), null);
            await click("Retry organization save");
            await wait(`!!document.querySelector('[data-tag="retry-me"]')`);
            // Right-click the field's label and choose Clear.
            await js(`Array.from(document.querySelectorAll('.attribute-label')).find(e=>e.textContent==='Production').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:200,clientY:200}))`);
            await wait(`!!document.querySelector('[role="menu"] [role="menuitem"]')`);
            await js(`document.querySelector('[role="menu"] [role="menuitem"]').click()`);
            await wait(`!document.querySelector('[data-tag="retry-me"]')`);
            await tag("Production", "Alpha Production");
            await tag("Brand", "STUDIO");
            await tag("Brand", "ACME");
            assert.equal(collection.shots.find((shot) => shot.filename === "Clip 4.mp4").organization.brand, "acme");
            await fill("Tags", "topic-1");
            await js(
                `document.querySelector('[aria-label="Tags"]').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}))`,
            );
            const highlighted = await js(
                `document.getElementById(document.querySelector('[aria-label="Tags"]').getAttribute('aria-activedescendant')).textContent.trim()`,
            );
            assert.equal(highlighted, "topic-11");
            await js(
                `document.querySelector('[aria-label="Tags"]').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))`,
            );
            await wait(`!!document.querySelector('[data-field="tags"][data-tag="topic-11"]')`);
            assert.ok(
                !collection.shots.find((shot) => shot.filename === "Clip 4.mp4").organization.tags.includes("topic-1"),
                "Enter adds the highlighted suggestion rather than the typed prefix",
            );
            await click("Remove tag topic-11");
            await tag("Tags", "music/r", "Tab");
            await wait(`!!document.querySelector('[data-field="tags"][data-tag="music/rock"]')`);
            assert.equal(await js(`document.activeElement.getAttribute('aria-label')`), "Tags");
            await tag("Tags", "backspace-test");
            const tagKey = async (key, repeat = false) =>
                js(
                    `document.querySelector('[aria-label="Tags"]').dispatchEvent(new KeyboardEvent('keydown',{key:${JSON.stringify(key)},repeat:${repeat},bubbles:true,cancelable:true}))`,
                );
            await tagKey("Backspace");
            await wait(
                `document.querySelector('[data-tag="backspace-test"]')?.getAttribute('data-tag-selected')==='true'`,
            );
            assert.ok(
                collection.shots
                    .find((shot) => shot.filename === "Clip 4.mp4")
                    .organization.tags.includes("backspace-test"),
                "First Backspace selects without removing",
            );
            await tagKey("Backspace", true);
            assert.ok(
                collection.shots
                    .find((shot) => shot.filename === "Clip 4.mp4")
                    .organization.tags.includes("backspace-test"),
                "Holding Backspace cannot skip the second deliberate press",
            );
            await tagKey("Escape");
            assert.equal(
                await js(`document.querySelectorAll('[data-tag-selected="true"]').length`),
                0,
                "Escape clears tag selection",
            );
            assert.equal(await js(`document.activeElement.getAttribute('aria-label')`), "Tags");
            await tagKey("Backspace");
            await click("Tags");
            assert.equal(
                await js(`document.querySelectorAll('[data-tag-selected="true"]').length`),
                0,
                "Clicking the field restores typing",
            );
            await tagKey("Backspace");
            await fill("Tags", "typing");
            assert.equal(
                await js(`document.querySelectorAll('[data-tag-selected="true"]').length`),
                0,
                "Typing cancels tag selection",
            );
            await tagKey("Backspace");
            assert.ok(
                collection.shots
                    .find((shot) => shot.filename === "Clip 4.mp4")
                    .organization.tags.includes("backspace-test"),
                "Backspace in nonempty text does not remove a tag",
            );
            await fill("Tags", "");
            await tagKey("Backspace");
            await tagKey("Backspace");
            await wait(`!document.querySelector('[data-tag="backspace-test"]')`);
            assert.ok(
                !collection.shots
                    .find((shot) => shot.filename === "Clip 4.mp4")
                    .organization.tags.includes("backspace-test"),
                "Second Backspace saves removal",
            );

            await tag("Tags", "music//bad", "Enter");
            assert.ok(
                await js(
                    `Array.from(document.querySelectorAll('[role="alert"]')).some(node=>node.textContent.includes('64 lowercase'))`,
                ),
            );
            await fill("Tags", "");
            await fill("Notes", "Review the final take");
            await wait(
                `document.querySelector('[aria-label="Notes"]')?.value==='Review the final take'&&!Array.from(document.querySelectorAll('[role="status"]')).some(node=>node.textContent==='Saving…')`,
            );
            assert.equal(
                collection.shots.find((shot) => shot.filename === "Clip 4.mp4").organization.notes,
                "Review the final take",
            );
            assert.equal(await js(`document.querySelector('[aria-label="Notes"]').rows`), 3);
            await fill("Notes", "First line\nSecond line\nThird line\nFourth line");
            await wait(
                `!Array.from(document.querySelectorAll('#clip-inspector [role="status"]')).some(node=>node.textContent==='Saving…')`,
            );
            assert.equal(
                collection.shots.find((shot) => shot.filename === "Clip 4.mp4").organization.notes,
                "First line\nSecond line\nThird line\nFourth line",
                "Notes preserves multiple lines",
            );
            await fill("Notes", "Review the final take");

            await inspect(5);
            await tag("Production", "beta");
            await inspect(4, { metaKey: true });
            for (const label of ['Production', 'Brand']) {
                assert.equal(await js(`document.querySelector('[aria-label="${label} selection"]').textContent`), 'Mixed');
            }
            await click('Production selection');
            await wait(`Array.from(document.querySelectorAll('[aria-label="Production suggestions"] [role="option"]'), el => el.textContent).includes('Alpha Production1')`);
            assert.ok(await js(`Array.from(document.querySelectorAll('[aria-label="Production suggestions"] [role="option"]'), el => el.textContent).includes('beta1')`));
            await wait(`document.querySelector('[aria-label="Tags"]')?.placeholder==='Mixed'`);
            assert.equal(await js(`!!document.querySelector('[data-field="tags"][data-tag]')`), false);
            await js(`document.querySelector('[aria-label="Tags"]').focus()`);
            assert.equal(await js(`document.querySelector('[data-tag="music/rock"] > span:nth-child(2)').textContent`), '1');
            await tag("Production", "shared");
            await wait(`!!document.querySelector('[data-tag="shared"][data-shared="true"]')`);
            assert.deepEqual(
                collection.shots.find((shot) => shot.filename === "Clip 4.mp4").organization.production,
                "shared",
            );
            assert.deepEqual(
                collection.shots.find((shot) => shot.filename === "Clip 5.mp4").organization.production,
                "shared",
            );
            assert.equal(await js(`document.querySelector('[data-tag="Alpha Production"]')`), null);
            assert.ok(vocabulary.production.includes("Alpha Production"));
            await tag("Brand", "studio");
            assert.ok(
                collection.shots
                    .filter((shot) => ["Clip 4.mp4", "Clip 5.mp4"].includes(shot.filename))
                    .every((shot) => shot.organization.brand === "studio"),
            );
            await tag("Tags", "studio");
            await wait(`!!document.querySelector('[data-tag="studio"][data-shared="true"]')`);
            await fill("Tags", "");
            assert.equal(
                await js(`!!document.querySelector('[aria-label="Tag suggestions"]')`),
                false,
                "Empty focused tag input has no dropdown",
            );
            await fill("Tags", "t");
            await wait(`!!document.querySelector('[aria-label="Tag suggestions"]')`);
            assert.ok(
                await js(
                    `Array.from(document.querySelectorAll('[aria-label="Tag suggestions"] [role="option"]')).every(node=>node.textContent.startsWith('topic-')||node.textContent.startsWith('Add'))`,
                ),
                "First character filters suggestions",
            );
            assert.ok(
                await js(
                    `(()=>{const list=document.querySelector('[aria-label="Tag suggestions"]');return list.scrollHeight>list.clientHeight&&getComputedStyle(list).overflowY==='auto'})()`,
                ),
            );
            await js(
                `Array.from(document.querySelectorAll('[aria-label="Tag suggestions"] button')).find(b=>b.textContent.includes('topic-19')).click()`,
            );
            await wait(`!!document.querySelector('[data-tag="topic-19"]')`);
            assert.equal(
                await js(`!!document.querySelector('[aria-label="Tag suggestions"]')`),
                false,
                "Adding a tag closes suggestions",
            );
            await tag("Tags", "z-last");
            await tag("Tags", "a-after");
            assert.deepEqual(
                await js(
                    `Array.from(document.querySelectorAll('[data-field="tags"]')).map(node=>node.dataset.tag).filter(tag=>['z-last','a-after'].includes(tag))`,
                ),
                ["z-last", "a-after"],
                "Tags retain insertion order rather than sorting",
            );
            if (process.env.SHOT_MANAGER_ORGANIZATION_SCREENSHOT) {
                await writeFile(
                    process.env.SHOT_MANAGER_ORGANIZATION_SCREENSHOT,
                    (await window.webContents.capturePage()).toPNG(),
                );
            }
            await checkAttributeFit();
            await click("Remove tag music/rock");
            await wait(`!document.querySelector('[data-tag="music/rock"]')`);
            assert.ok(vocabulary.tags.includes("music/rock"));
            await fill("Scene", "Friends arriving at the studio.");
            await js(`document.activeElement?.blur()`);
            await push(collection.shots.map(shot=>['Clip 4.mp4','Clip 5.mp4'].includes(shot.filename)?{...shot,organization:{...shot.organization,sequence: '', take: null, shot:shot.filename==='Clip 4.mp4'?'TH01':'TH02',camera:shot.filename==='Clip 4.mp4'?'A':'B',rank:shot.filename==='Clip 4.mp4'?'preferred':'approved',...(shot.filename==='Clip 4.mp4'?{keyAudio:'dialogue'}:{})}}:shot));
            await wait(`document.querySelector('[aria-label="Shot"]')?.placeholder==='Mixed'&&document.querySelector('[aria-label="Camera"]')?.value==='mixed'&&document.querySelector('[aria-label="Rank"]')?.value==='mixed'`);
            assert.equal(await js(`document.querySelector('[aria-label="Key audio"]').dataset.keyAudio`), 'mixed', 'A mixed key audio selection shows as mixed');
            await click('Key audio');
            await wait(`!!document.querySelector('[aria-label="Key audio: Dialogue"]')`);
            assert.equal(await js(`document.querySelector('[aria-label="Key audio: Dialogue"]').textContent`), 'Dialogue (1)', 'Mixed choices count their clips');
            await click('Key audio: Music');
            await wait(`document.querySelector('[aria-label="Key audio"]')?.dataset.keyAudio==='music'&&!document.querySelector('[aria-label="Key audio: Music"]')`);
            assert.ok(collection.shots.filter(shot=>['Clip 4.mp4','Clip 5.mp4'].includes(shot.filename)).every(shot=>shot.organization.keyAudio==='music'),'Key audio applies to the full selection');
            for (const label of ['Camera', 'Rank']) {
                assert.equal(await js(`document.querySelector('[aria-label="${label}"] option:checked').textContent`), 'Mixed');
                assert.equal(await js(`Array.from(document.querySelectorAll('[aria-label="${label}"] option')).filter(option => option.textContent.endsWith('(1)')).length`), 2);
            }
            await fill('Shot','TH01-T02');await fill('Camera','B');
            await js(`(()=>{const el=document.querySelector('[aria-label="Rank"]');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(el,'approved');el.dispatchEvent(new Event('change',{bubbles:true}));})()`);
            await fill("Notes", "Shared notes");
            await wait(
                `!Array.from(document.querySelectorAll('[role="status"]')).some(node=>node.textContent==='Saving…')`,
            );
            assert.ok(
                collection.shots
                    .filter((shot) => ["Clip 4.mp4", "Clip 5.mp4"].includes(shot.filename))
                    .every((shot) => shot.organization.notes === "Shared notes"),
            );
            assert.ok(collection.shots.filter(shot=>['Clip 4.mp4','Clip 5.mp4'].includes(shot.filename)).every(shot=>shot.organization.shot==='TH01-T02'&&shot.organization.camera==='B'&&shot.organization.rank==='approved'),'Grouping edits apply to the full selection');
            await new Promise((resolve) => {
                window.webContents.once("did-finish-load", resolve);
                window.webContents.reload();
            });
            await wait(`document.querySelectorAll('button[aria-label^="Inspect "]').length===3`);
            await inspect(4);
            await wait(`!!document.querySelector('[data-tag="shared"]')`);
            assert.equal(await js(`document.querySelector('[aria-label="Notes"]').value`), "Shared notes");
            assert.equal(
                await js(`document.querySelector('[aria-label="Scene"]').value`),
                "Friends arriving at the studio.",
                "Scene restores after selection changes and renderer reload",
            );

            const beforeClipClear = structuredClone(
                collection.shots.find((shot) => shot.filename === "Clip 4.mp4").organization,
            );
            await click("Clear selected shot information");
            await wait(`!!document.querySelector('#clear-organization-title')`);
            await js(
                `Array.from(document.querySelectorAll('dialog button')).find(button=>button.textContent==='Cancel').click()`,
            );
            await wait(`!document.querySelector('#clear-organization-title')`);
            assert.deepEqual(
                collection.shots.find((shot) => shot.filename === "Clip 4.mp4").organization,
                beforeClipClear,
            );
            await inspect(5, { metaKey: true });
            assert.ok(
                await js(
                    `(() => {
                        const button = document.querySelector('[aria-label="Clear selected shot information"]');
                        const tags = button.closest('[role="tabpanel"]').querySelector('[data-attribute-field="tags"] .tag-control');
                        const bounds = button.getBoundingClientRect();
                        const field = tags.getBoundingClientRect();
                        return Math.abs(bounds.left - field.left) < 1 && bounds.top - field.bottom === 16;
                    })()`,
                ),
                "Bulk Clear sits just below the left edge of the Tags field",
            );
            await click("Clear selected shot information");
            await wait(
                `document.querySelector('#clear-organization-description')?.textContent.includes('2 shots')`,
            );
            assert.equal(
                await js(`document.querySelector('#clear-organization-description').textContent.trim()`),
                "Clear all attributes on 2 shots.",
            );
            assert.equal(
                await js(
                    `document.querySelector('#clear-organization-description').nextElementSibling?.textContent.includes('thumbnail')??false`,
                ),
                false,
            );
            if (process.env.SHOT_MANAGER_CLEAR_SCREENSHOT) {
                await new Promise(resolve=>setTimeout(resolve,150));
                await writeFile(
                    process.env.SHOT_MANAGER_CLEAR_SCREENSHOT,
                    (await window.webContents.capturePage()).toPNG(),
                );
            }
            await click("Confirm clear shot information");
            await wait(`!document.querySelector('#clear-organization-title')`);
            await wait(
                `document.querySelectorAll('#clip-inspector [data-tag]').length===0&&document.querySelector('[aria-label="Notes"]')?.value===''`,
            );
            assert.equal(await js(`document.querySelectorAll('[data-shot-card]').length`), 3);
            assert.deepEqual(await selected(), [4, 5]);
            assert.ok(vocabulary.tags.includes("studio"), "Clip Clear preserves available options");
            for (const shot of collection.shots.filter((shot) => ["Clip 4.mp4", "Clip 5.mp4"].includes(shot.filename)))
                assert.deepEqual(shot.organization, {
                    brand: null,
                    production: null,
                    scene: "",
                    sequence: '', take: null, shot: '',
                    camera: '',
                    rank: null,
                    tags: [],
                    notes: "",
                });
            assert.equal(await js(`document.querySelectorAll('[data-shot-card] button[aria-label^="Eject "], [data-shot-card] button[aria-label^="Stop "]').length`),0,'Eject and Stop are inspector-only actions');
            // Stop leaves cards selected and editable; Eject is a separate control.
            const readyCards=structuredClone(collection.shots);
            await push(collection.shots.map(shot=>({...shot,editable:false,ingestState:shot.filename==='Clip 4.mp4'?'queued':'processing'})));
            await inspect(4); await inspect(5,{metaKey:true});
            assert.ok(await js(`document.querySelector('[aria-label="Eject selected shots"]').disabled`),'Eject is disabled while selected shots are committing');
            await wait(`(() => {
                const selected = [...document.querySelectorAll('[aria-pressed="true"]:is(.card-status-working, .card-status-queued)')];
                return selected.length === 2 && selected.every(card => getComputedStyle(card).boxShadow.includes('2px'));
            })()`);
            await click("Stop selected shots");
            await wait(`!!document.querySelector('#stop-title')`);
            assert.equal(await js(`document.querySelector('#stop-title').textContent`),'Stop Commit?');
            assert.equal(await js(`document.querySelectorAll('dialog ul[aria-label="Affected shots"] li').length`),2);
            assert.ok(collection.shots.filter(shot=>['Clip 4.mp4','Clip 5.mp4'].includes(shot.filename)).every(shot=>!shot.editable),'Stop awaits confirmation');
            await js(`Array.from(document.querySelectorAll('dialog button')).find(button=>button.textContent==='Cancel').click()`);
            await wait(`!document.querySelector('#stop-title')`);
            await click("Stop selected shots");
            await wait(`!!document.querySelector('#stop-title')`);
            await click("Confirm stop shots");
            await wait(`!!document.querySelector('button[aria-label="Eject selected shots"]:enabled')`);
            assert.equal(collection.shots.length,3,'Cancel preserves workspace membership');
            assert.deepEqual(await selected(),[4,5],'Cancel preserves selection');
            assert.ok(collection.shots.filter(shot=>['Clip 4.mp4','Clip 5.mp4'].includes(shot.filename)).every(shot=>shot.editable));
            await inspect(6);
            await click("Stop selected shot");
            await wait(`!!document.querySelector('#stop-title')`);
            await click("Confirm stop shots");
            await wait(`!!document.querySelector('button[aria-label="Eject selected shot"]')`);
            assert.equal(collection.shots.length,3,'Inspector Stop also preserves membership');
            await push(collection.shots.map(shot=>shot.filename==='Clip 6.mp4'?{...shot,editable:false,ingestState:'queued'}:shot));
            await inspect(4); await inspect(5,{metaKey:true}); await inspect(6,{metaKey:true});
            await click("Stop selected shot");
            await wait(`!!document.querySelector('#stop-title')`);
            assert.equal(await js(`document.querySelectorAll('dialog ul[aria-label="Affected shots"] li').length`),1,'Mixed Stop lists only the queued clip');
            // Completion during review cannot turn Stop into Eject.
            await push(collection.shots.map(shot=>({...shot,editable:true,ingestState:undefined})));
            await click("Confirm stop shots");
            await wait(`!!document.querySelector('button[aria-label="Eject selected shots"]')`);
            assert.equal(collection.shots.length,3,'Mixed selection Cancel never ejects already editable clips');
            assert.deepEqual(await selected(),[4,5,6]);
            await inspect(6);
            await wait(`!!document.querySelector('button[aria-label="Eject selected shot"]')`);
            await click("Eject selected shot");
            await wait(`!!document.querySelector('#eject-title')`);
            await js(`Array.from(document.querySelectorAll('dialog button')).find(button=>button.textContent==='Cancel').click()`);
            assert.equal(collection.shots.length,3,'Cancel button preserves the card');
            await wait(`!document.querySelector('#eject-title')`);
            await wait(`!!document.querySelector('button[aria-label="Eject selected shot"]')`);
            await click("Eject selected shot");
            await wait(`!!document.querySelector('#eject-title')`);
            await click("Confirm eject shots");
            await wait(`document.querySelectorAll('[data-shot-card]').length===2`);
            await push(readyCards);
            collection={...collection,directories:[{path:'/synthetic/B',clipIds:collection.shots.map(shot=>shot.id),available:false,outage:1}]};
            await push(collection.shots.map(shot=>({...shot,available:false,editable:true})));
            await wait(`!!document.querySelector('#unavailable-directory-title')`);
            assert.equal(await js(`document.querySelectorAll('dialog[open]').length`),1,'One consolidated directory warning');
            assert.ok(await js(`document.querySelector('dialog[open]').textContent.includes('3 shots are affected')`));
            await js(`Array.from(document.querySelectorAll('dialog button')).find(button=>button.textContent==='Dismiss').click()`);
            await push(collection.shots);
            assert.equal(await js(`!!document.querySelector('#unavailable-directory-title')`),false,'Polling the same outage does not repeat its warning');
            collection={...collection,directories:collection.directories.map(directory=>({...directory,available:true}))};
            await push(collection.shots.map(shot=>({...shot,available:true})));
            collection={...collection,directories:collection.directories.map(directory=>({...directory,available:false,outage:2}))};
            await push(collection.shots.map(shot=>({...shot,available:false})));
            await wait(`!!document.querySelector('#unavailable-directory-title')`);
            await js(`Array.from(document.querySelectorAll('dialog button')).find(button=>button.textContent==='Eject affected shots').click()`);
            await wait(`!!document.querySelector('#eject-title')`);
            await click("Confirm eject shots");
            await wait(`document.querySelectorAll('[data-shot-card]').length===0`);
            assert.equal(ejectedSelections.at(-1).length,3,'Eject affected shots removes exactly the directory members');
            console.log(
                "PASS: four-arrow navigation, responsive Up/Down rows and partial rows, date/filter/sort boundaries, locked-clip skipping, multi-selection, input guards, editing selections, background deselection, blocked Tab, Escape, inspector-only single/bulk Eject, two-stage Cancel/Eject, directory outage warnings, and disabled processing.",
            );
            window.destroy();
            await rm(root, { recursive: true, force: true });
            clearTimeout(timer);
            app.exit(0);
        } catch (error) {
            console.error(error);
            window?.destroy();
            if (root) await rm(root, { recursive: true, force: true });
            clearTimeout(timer);
            app.exit(1);
        }
    });
}
