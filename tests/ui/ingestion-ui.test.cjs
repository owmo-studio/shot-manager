// Real Electron/preload/backend integration with an isolated profile and dummy Library.
const fs = require("node:fs");
const { join } = require("node:path");
if (!process.versions.electron) {
    const { spawnSync } = require("node:child_process");
    const root = fs.realpathSync(fs.mkdtempSync(join(require("node:os").tmpdir(), "shot-manager-ingest-ui-")));
    try {
        fs.mkdirSync(join(root, "profile"));
        fs.mkdirSync(join(root, "profile", "Cache", "Cache_Data"), { recursive: true });
        fs.mkdirSync(join(root, "profile", "Cache", "No_Vary_Search"));
        fs.mkdirSync(join(root, "profile", "Cache", "proxies"));
        fs.writeFileSync(join(root, "profile", "Cache", "proxies", `${"f".repeat(64)}.proxy.mov`), "existing managed Cache");
        fs.writeFileSync(join(root, "profile", "Cache", "Cache_Data", "chromium-marker"), "Electron cache");
        fs.mkdirSync(join(root, "library"));
        fs.mkdirSync(join(root, "source"));
        fs.mkdirSync(join(root, "destination"));
        fs.writeFileSync(
            join(root, "profile", "configuration.json"),
            JSON.stringify({ version: 1, libraryPath: null }),
        );
        const lutFolder = join(root, 'profile', 'Resources', 'LUT');
        fs.mkdirSync(lutFolder, { recursive: true });
        fs.writeFileSync(join(lutFolder, 'apple-log-rec709.cube'), 'LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n');
        for (const color of ["blue", "red"]) {
            const video = spawnSync("ffmpeg", [
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                `color=c=${color}:s=160x90:r=10`,
                "-t",
                "0.3",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                '-bsf:v', 'h264_metadata=colour_primaries=9:transfer_characteristics=2:matrix_coefficients=9',
                '-metadata', 'com.apple.quicktime.colorSpace=apple_log', '-movflags', '+use_metadata_tags',
                join(root, "source", `${color}.mp4`),
            ]);
            if (video.status !== 0) throw new Error("Could not generate synthetic video");
        }
        const { provisionWorker, workerEnv } = require('../worker-fixture.cjs');
        provisionWorker(root);
        const env = { ...process.env, ...workerEnv(root, process.env.PATH), SHOT_MANAGER_INGEST_UI_ROOT: root };
        delete env.ELECTRON_RUN_AS_NODE;
        const result = spawnSync(require('../background.cjs').electronPath(), [__filename], { env, stdio: "inherit", timeout: 90000 });
        if (result.error) console.error(result.error);
        if (result.status !== 0 || !fs.existsSync(join(root, "validated"))) process.exitCode = 1;
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
} else {
    const assert = require("node:assert/strict");
    const electron = require("electron");
    require('../background.cjs').runInBackground(require('electron'));
    const { app } = electron;
    const root = process.env.SHOT_MANAGER_INGEST_UI_ROOT;
    if (!root) throw new Error("Missing isolated profile");
    app.setPath("userData", join(root, "profile"));
    let window,
        backend,
        statusOverride,
        shotsOverride,
        ingestReads = 0,
        catalogueRefreshes = 0,
        rendererLoads = 0,
        browsedPath;
    let hidePreviewProxy = false;
    const originalFetch = global.fetch;
    let holdLibraryThumbnail = false, libraryThumbnailHeld = false, releaseLibraryThumbnail;
    let holdCatalogueRefresh = false, releaseCatalogueRefresh;
    global.fetch = async (url, options) => {
        if (hidePreviewProxy && String(url).endsWith("/preview-proxy")) return Response.json(false);
        if (String(url).endsWith("/api/ingestion") && (!options?.method || options.method === "GET")) ingestReads++;
        if (statusOverride && String(url).endsWith('/api/work/queue')) {
            const { queue, pause } = JSON.parse(options.body);
            statusOverride = { ...statusOverride, revision: statusOverride.revision + 1,
                pausedQueues: { ...statusOverride.pausedQueues, [queue]: pause },
                ...(queue === 'commit' && pause ? { current: undefined } : {}),
            };
            backend.emit('message', { type: 'ingestion:changed', status: statusOverride });
            return Response.json(statusOverride);
        }
        if ((String(url).endsWith('/api/library/refresh') || String(url).endsWith('/api/library/processing/retry')) && options?.method === 'POST') {
            catalogueRefreshes++;
            if (holdCatalogueRefresh) {
                holdCatalogueRefresh = false;
                await new Promise(resolve => { releaseCatalogueRefresh = resolve; });
            }
        }
        const result = await originalFetch(url, options);
        if (holdLibraryThumbnail && /\/api\/library\/[a-f0-9]{64}\/thumbnail$/.test(String(url))) {
            holdLibraryThumbnail = false; libraryThumbnailHeld = true;
            await new Promise(resolve => { releaseLibraryThumbnail = resolve; });
        }
        if (shotsOverride && String(url).endsWith("/api/shots"))
            return new Response(JSON.stringify(shotsOverride), {
                status: 200,
                headers: { "Content-Type": "application/json" },
            });
        return result;
    };
    const originalLoad = require("node:module")._load;
    const fork = electron.utilityProcess.fork.bind(electron.utilityProcess);
    const wrapped = {
        ...electron,
        BrowserWindow: class extends electron.BrowserWindow {
            constructor(options) {
                super({
                    ...options,
                    show: false,
                    webPreferences: { ...options.webPreferences, backgroundThrottling: false },
                });
                if (options.parent) return;
                window = this;
                this.webContents.on("did-finish-load", () => { rendererLoads++; });
            }
        },
        utilityProcess: {
            ...electron.utilityProcess,
            fork(...args) {
                backend = fork(...args);
                return backend;
            },
        },
        shell: {
            ...electron.shell,
            openPath: async (path) => {
                browsedPath = path;
                return "";
            },
        },
    };
    require("node:module")._load = function (request, parent, isMain) {
        return request === "electron" ? wrapped : originalLoad.call(this, request, parent, isMain);
    };
    // Most of a run, about 50 seconds, is spent waiting for the app's own 5 and 10 second checks.
    const timer = setTimeout(() => {
        console.error("Ingest UI fixture timed out");
        backend?.kill();
        app.exit(1);
    }, 85000);
    require("../../out/main/index.cjs");
    app.whenReady().then(async () => {
        const js = async (code) => {
            try { return await window.webContents.executeJavaScript(code); }
            catch (error) { console.error('Renderer check failed:', code); throw error; }
        };
        const until = async (condition, message) => {
            for (let i = 0; i < 500; i++) {
                if (await condition()) return;
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            throw new Error(message);
        };
        const screenshot = async (name) => {
            if (!process.env.SHOT_MANAGER_UX_SCREENSHOTS) return;
            const directory = join(__dirname, "../../test-results/screenshots");
            await fs.promises.mkdir(directory, { recursive: true });
            await new Promise(resolve => setTimeout(resolve, 150));
            await fs.promises.writeFile(join(directory, name + ".png"), (await window.webContents.capturePage()).toPNG());
        };
        const click = (text) =>
            js(
                `Array.from((document.querySelector('dialog[open]') ?? document).querySelectorAll('button')).find(button => (button.textContent.trim() === ${JSON.stringify(text)} || button.getAttribute('aria-label') === ${JSON.stringify(text)})).click()`,
            );
        const fillAttribute = (label,value) => js(`(()=>{const el=document.querySelector('[aria-label="${label}"]');const select=el.tagName==='SELECT';Object.getOwnPropertyDescriptor(select?HTMLSelectElement.prototype:HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event(select?'change':'input',{bubbles:true}));})()`);
        try {
            await until(() => window && !window.webContents.isLoading(), "Renderer not loaded");
            await until(
                () => js(`window.desktop.getBackendStatus().then(status=>status.state==='connected')`),
                "Backend not connected",
            );
            await until(
                () =>
                    js(
                        `document.querySelector('[aria-label="Application status"]')?.textContent==='Library Not Configured' && !!document.querySelector('[data-application-level="error"]')`,
                    ),
                "Missing configuration did not show red app status",
            );
            assert.equal(
                await js(
                    `Array.from(document.querySelectorAll('button[aria-label="Add shots"]')).length===1 && Array.from(document.querySelectorAll('button[aria-label="Add shots"]')).every(button=>button.disabled)`,
                ),
                true,
                "Critical status disables the empty-workspace Add button",
            );
            assert.equal(
                await js(
                    `document.querySelector('section[aria-label="Shot cards"] h2')?.textContent==='Library Not Configured'`,
                ),
                true,
                "Empty workspace reflects the critical status",
            );
            await assert.rejects(
                js(`window.desktop.chooseClips()`),
                /Library Not Configured/,
                "Source IPC rejects a critical status",
            );
            // Exercise the real source IPC without exposing renderer paths: chooseClips uses the native picker.
            wrapped.dialog = {
                ...electron.dialog,
                showOpenDialog: async (_owner, options) => ({
                    canceled: false,
                    filePaths: [join(root, options.title === "Set Library Location" ? "library" : options.title === 'Choose Export Destination' ? 'destination' : "source")],
                }),
            };
            const openConfiguration = () => js(`document.querySelector('[aria-label="Configuration"]').click()`);
            const chooseLibrary = async () => {
                await click("Set Library Location");
                await until(
                    () =>
                        js(
                            `document.querySelector('[aria-label="Configured Library location"]')?.textContent===${JSON.stringify(join(root, "library"))}`,
                        ),
                    "Library choice not staged",
                );
                assert.equal(
                    await js(`document.querySelector('[aria-label="Save configuration"]').disabled`),
                    false,
                    "Library choice enables Save",
                );
                assert.equal(
                    (await js("window.desktop.getConfiguration()")).libraryPath,
                    null,
                    "Library is unchanged until Save",
                );
                assert.equal(
                    await js(`document.querySelector('[aria-label="Library location"]').textContent`),
                    "Library Not Configured",
                    "Header shows committed location",
                );
            };
            await openConfiguration();
            await until(() => js(`document.querySelector('[aria-label="Cache summary"]')?.textContent.includes(' used') && document.querySelector('[aria-label="Cache summary"]')?.textContent.includes('Proxies:')`), 'Cache Summary did not load');
            assert.ok(await js(`document.querySelector('#cache-summary-title + p + p')?.textContent.includes('90 days')`), 'Cache retention note missing');
            await screenshot("ux-configuration");
            assert.equal(
                await js(`!!document.querySelector('button[aria-label="Configured Cache location"]')`),
                false,
                "Cache chooser is absent",
            );
            assert.equal(
                await js(
                    `(() => { const clear=Array.from(document.querySelectorAll('dialog button')).find(button=>button.textContent==='Clear Cache').getBoundingClientRect(); const browse=Array.from(document.querySelectorAll('dialog button')).find(button=>button.textContent==='Browse Cache').getBoundingClientRect(); return browse.left>clear.right && browse.left-clear.right<24; })()`,
                ),
                true,
                "Browse Cache sits beside Clear Cache",
            );
            await click("Browse Cache");
            await until(
                () => browsedPath === join(root, "profile", "Shot Manager Cache"),
                "Browse Cache did not open managed folder",
            );
            assert.equal(
                fs.existsSync(join(root, "profile", "Shot Manager Cache")),
                true,
                "The dedicated Cache folder was created",
            );
            assert.equal(fs.readFileSync(join(root, "profile", "Cache", "proxies", `${"f".repeat(64)}.proxy.mov`), "utf8"), "existing managed Cache");
            assert.equal(fs.readFileSync(join(root, "profile", "Cache", "Cache_Data", "chromium-marker"), "utf8"), "Electron cache");
            await chooseLibrary();
            await click("Cancel");
            await openConfiguration();
            await until(
                () => js(`!!document.querySelector('[aria-label="Save configuration"]')`),
                "Configuration did not reopen",
            );
            assert.equal(
                await js(`document.querySelector('[aria-label="Save configuration"]').disabled`),
                true,
                "Cancel discards pending locations",
            );
            await chooseLibrary();
            await js(
                `document.querySelector('dialog[open]').dispatchEvent(new Event('cancel',{bubbles:true,cancelable:true}))`,
            );
            await openConfiguration();
            await chooseLibrary();
            await click("Save");
            await until(() => js(`!document.querySelector('dialog[open]')`), "Location Save did not complete");
            const configured = await js("window.desktop.getConfiguration()");
            assert.equal(configured.libraryPath, join(root, "library"));
            assert.ok(configured.libraryMount, "Save records the Library mounted volume");
            await until(
                () =>
                    js(
                        `document.querySelector('[aria-label="Application status"]')?.textContent==='Ready' && !!document.querySelector('[data-application-level="ready"]')`,
                    ),
                "Saving valid locations did not show green Ready",
            );
            // Native-backed File -> renderer drop -> preload -> main -> backend.
            await js(`(() => { const input=document.createElement('input'); input.type='file'; input.id='fixture-file-drop'; input.hidden=true; document.body.append(input); })()`);
            window.webContents.debugger.attach('1.3');
            try {
                const {root:documentRoot}=await window.webContents.debugger.sendCommand('DOM.getDocument');
                const {nodeId}=await window.webContents.debugger.sendCommand('DOM.querySelector',{nodeId:documentRoot.nodeId,selector:'#fixture-file-drop'});
                await window.webContents.debugger.sendCommand('DOM.setFileInputFiles',{nodeId,files:[join(root,'source','blue.mp4')]});
            } finally { window.webContents.debugger.detach(); }
            await js(`(() => { const input=document.getElementById('fixture-file-drop'); const data=new DataTransfer(); data.items.add(input.files[0]); document.querySelector('main > section').dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data})); input.remove(); })()`);
            await until(()=>js(`document.querySelectorAll('[data-shot-card]').length===1&&window.desktop.getShots().then(value=>value.scans.every(scan=>scan.state==='complete'))`),'Dropped video file was not added individually');
            assert.equal((await js('window.desktop.getShots()')).shots[0].filename,'blue.mp4','File drop excludes sibling red.mp4');
            await js(`Array.from(document.querySelectorAll('nav button')).find(button=>button.textContent==='Library').click()`);
            await until(()=>js(`document.querySelector('nav button[aria-current="page"]')?.textContent==='Library'`),'Library tab did not open');
            await js(`(() => { const input=document.createElement('input'); input.type='file'; input.id='fixture-library-file-drop'; input.hidden=true; document.body.append(input); })()`);
            window.webContents.debugger.attach('1.3');
            try {
                const {root:documentRoot}=await window.webContents.debugger.sendCommand('DOM.getDocument');
                const {nodeId}=await window.webContents.debugger.sendCommand('DOM.querySelector',{nodeId:documentRoot.nodeId,selector:'#fixture-library-file-drop'});
                await window.webContents.debugger.sendCommand('DOM.setFileInputFiles',{nodeId,files:[join(root,'source','red.mp4')]});
            } finally { window.webContents.debugger.detach(); }
            await js(`(() => { const input=document.getElementById('fixture-library-file-drop'); const data=new DataTransfer(); data.items.add(input.files[0]); document.querySelector('main > section').dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data})); input.remove(); })()`);
            await until(()=>js(`document.querySelector('nav button[aria-current="page"]')?.textContent==='Import' && document.querySelectorAll('[data-shot-card]').length===2 && window.desktop.getShots().then(value=>value.scans.every(scan=>scan.state==='complete'))`),'Library drop did not switch to Import and add the file');
            await js("window.desktop.chooseClips()");
            await until(
                () =>
                    js(
                        `document.querySelectorAll('[data-shot-card]').length===2 && Array.from(document.querySelectorAll('button')).some(button=>button.textContent==='Commit'&&!button.disabled)`,
                    ),
                "Clips did not become eligible",
            );
            assert.equal(await js(`!!document.querySelector('ul[aria-label="Import sources"]') || Array.from(document.querySelectorAll('aside h2')).some(item=>['Sources','Devices'].includes(item.textContent))`), false, 'Source list and Devices heading are removed');
            const cardIds = await js(`Array.from(document.querySelectorAll('button[aria-label^="Inspect "]')).map(button=>button.id)`);
            const selectCard = (index, additive = false) => js(`document.getElementById(${JSON.stringify(cardIds[index])}).dispatchEvent(new MouseEvent('click',{bubbles:true,metaKey:${additive}}))`);
            const commitDisabled = () => js(`Array.from(document.querySelectorAll('footer button')).find(button=>button.textContent==='Commit').disabled`);
            await selectCard(0);
            assert.deepEqual(await js(`Array.from(document.querySelectorAll('[data-clip-grouping] .attribute-label')).map(el=>el.textContent)`),['Sequence','Shot','Take','Role','Camera','Rank']);
            assert.equal(await js(`document.querySelector('[aria-label="Notes"]').rows`),3,'Notes shows three lines');
            await fillAttribute('Sequence','Studio');await fillAttribute('Take','2');await fillAttribute('Shot','TH01-T02');await fillAttribute('Camera','A');await fillAttribute('Rank','preferred');
            await js('window.desktop.flushOrganizationText()');
            await until(()=>js(`window.desktop.getShots().then(c=>c.shots.find(s=>s.id===${JSON.stringify(cardIds[0].replace('shot-',''))}).organization.rank==='preferred')`),'Import grouping saves');
            await fillAttribute('Rank','fallback');
            await until(()=>js(`window.desktop.getShots().then(c=>c.shots.find(s=>s.id===${JSON.stringify(cardIds[0].replace('shot-',''))}).organization.rank==='fallback')`),'Low Rank saves through Electron IPC and backend');
            const importGrouping=await js(`window.desktop.getShots().then(c=>c.shots.find(s=>s.id===${JSON.stringify(cardIds[0].replace('shot-',''))}).organization)`);
            assert.equal(importGrouping.take,2);assert.equal(importGrouping.sequence,'Studio');assert.equal(importGrouping.shot,'TH01-T02');assert.equal(importGrouping.camera,'A');
            const openFieldMenu = async field => {
                await js(`document.querySelector('[data-attribute-field="${field}"] .attribute-label').dispatchEvent(
                    new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:300,clientY:200}))`);
                await until(()=>js(`document.querySelector('[role="menu"]:popover-open')?.textContent==='Clear'`),'Single Clear menu item for '+field);
            };
            const clearField = async field => {
                await openFieldMenu(field);
                await js(`document.querySelector('[role="menu"]:popover-open [role="menuitem"]').click()`);
            };
            await openFieldMenu('shot');
            await js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))`);
            assert.equal(await js(`document.querySelector('[aria-label="Shot"]').value`),'TH01-T02','Escape dismisses without clearing or deselecting');
            await clearField('camera');
            const shotIds=cardIds.map(value=>value.slice(5));
            await until(()=>js(`window.desktop.getShots().then(c=>c.shots.find(s=>s.id==='${shotIds[0]}').organization.camera==='')`),'Single-field clear saved');
            for(const [index,id] of shotIds.entries()) {
                await js(`window.desktop.updateOrganization(['${id}'],{field:'tags',operation:'add',value:'unique-${index}'})`);
            }
            await selectCard(1,true);
            await until(()=>js(`document.querySelector('[aria-label="Tags"]')?.placeholder==='Mixed'`),'Multi-selection summarizes mixed tags');
            await clearField('tags');
            await until(()=>js(`window.desktop.getShots().then(c=>c.shots.every(s=>s.organization.tags.length===0))`),'All mixed tags removed in one action');
            assert.equal(await js(`window.desktop.getShots().then(c=>c.shots.find(s=>s.id==='${shotIds[0]}').organization.shot)`),'TH01-T02','Clearing Tags preserves Group');
            await selectCard(0);
            await js(`window.desktop.updateOrganization([${JSON.stringify(cardIds[0].replace('shot-',''))}],{field:'all',operation:'clear',value:''})`);
            await until(()=>js(`document.querySelector('[aria-label="Shot"]')?.value===''&&document.querySelector('[aria-label="Camera"]')?.value===''&&document.querySelector('[aria-label="Rank"]')?.value===''`),'Clear resets grouping controls');
            assert.equal(await js(`Array.from(document.querySelectorAll('#clip-inspector header button, #clip-inspector header input')).map(el=>el.getAttribute('aria-label')).join(',')`),'Stop selected shots,Set current frame as thumbnail,Eject selected shot','Import icon button order');
            await until(() => js(`document.querySelector('footer')?.textContent.includes('1 shot selected')`), 'Footer identifies selected Commit scope');
            assert.ok(await js(`(() => {
                const path = document.querySelector('[aria-label="Library location"]').cloneNode();
                const original = document.querySelector('[aria-label="Library location"]');
                original.replaceWith(path);
                const text = '/Volumes/NAS/' + 'long-directory/'.repeat(30) + 'library';
                path.textContent = text;
                const fits = path.scrollWidth <= path.clientWidth && path.scrollHeight <= path.clientHeight && path.clientHeight > 40;
                path.replaceWith(original);
                return fits;
            })()`), 'Long Library location wraps fully inside the header');
            await click('Commit');
            await until(() => js(`document.querySelectorAll('dialog [data-review-included]').length===1`), 'Only selected clip enters review');
            await click('Cancel');
            assert.ok(await js(`document.querySelector('footer [aria-label="Export"]').disabled`), 'Import keeps Export disabled');
            assert.equal(await js(`document.querySelector('footer [aria-label="Export"]').nextElementSibling.textContent.trim()`), 'Commit');
            await selectCard(1, true);
            await click('Commit');
            await until(() => js(`document.querySelectorAll('dialog [data-review-included]').length===2`), 'Bulk selection reviews eligible selected shots');
            await click('Cancel');
            await selectCard(0); await selectCard(0);
            await until(() => js(`document.querySelector('footer')?.textContent.includes('2 shots total')`), 'No selection restores all-workspace Commit scope');
            await fillAttribute('Search shots','blue.mp4');
            await until(()=>js(`document.querySelectorAll('[data-shot-card]').length===1 && document.querySelector('[aria-label="Shot selection summary"]')?.textContent.trim()==='1 shot total'`),'Search scopes Commit to visible clips');
            await click('Commit');
            await until(()=>js(`document.querySelectorAll('dialog [data-review-included]').length===1`),'Commit review excludes hidden clips without a selection');
            await click('Cancel');await fillAttribute('Search shots','');
            await until(()=>js(`document.querySelectorAll('[data-shot-card]').length===2`),'Clear Filters restores Commit scope');
            const idleReads = ingestReads;
            await new Promise((resolve) => setTimeout(resolve, 1200));
            assert.equal(ingestReads, idleReads, "Idle footer does not poll ingestion status");
            await click("Commit");
            await until(
                () => js(`document.querySelector('dialog[open]')?.textContent.includes('Ready to Commit?')`),
                "Review did not open",
            );
            assert.equal(await js(`Array.from(document.querySelectorAll('dialog span')).some(tag=>tag.textContent.trim()==='Proxy')`), false, "Commit review shows no Proxy tag");
            assert.equal(await js(`(() => { const tags=Array.from(document.querySelectorAll('dialog span')).filter(tag=>tag.textContent.trim()==='New'); return tags.length===2 && tags.every(tag=>tag.classList.contains('text-blue-300')); })()`), true, "New tags are blue without a plus");
            assert.equal(await js(`document.querySelectorAll('dialog button[aria-label^="Remove "]').length`), 2);
            assert.equal(await js(`(() => { const style=getComputedStyle(document.querySelector('dialog button[aria-label^="Remove "]')); return style.borderTopWidth==='0px' && style.fontSize==='24px'; })()`), true, "Review removal control is large and borderless");
            await js(`document.querySelector('dialog button[aria-label^="Remove "]').click()`);
            assert.equal(await js(`document.querySelectorAll('dialog [data-review-included]').length`), 2, "Excluded row remains visible");
            assert.equal(await js(`document.querySelectorAll('dialog [data-review-included="false"]').length`), 1, "Excluded row is marked as dimmed");
            assert.equal(await js(`document.querySelector('dialog button[aria-label^="Restore "]').textContent.trim()`), "−", "Excluded row offers a dash to restore it");
            assert.equal(await js(`document.querySelector('dialog p').textContent.includes('1 shot')`), true, "Excluded row leaves the submission count");
            await js(`document.querySelector('dialog button[aria-label^="Restore "]').click()`);
            assert.equal(await js(`document.querySelectorAll('dialog [data-review-included="true"]').length`), 2, "Excluded row can be restored");
            await js(`document.querySelector('dialog button[aria-label^="Remove "]').click()`);
            await screenshot("ingest-review");
            await click("Commit");
            await until(async () => !(await js('window.desktop.getIngestStatus()')).active &&
                (await js('window.desktop.getShots()')).shots.length === 1, 'Successful Commit removes its Import card');
            const publishedId = fs.readdirSync(join(root, 'library')).find(name => name.endsWith('.metadata.json')).split('.')[0];
            assert.equal(fs.existsSync(join(root, 'library', publishedId + '.proxy.mov')), false);
            await click('Worker Mode');
            await until(() => js(`document.querySelector('dialog[role="alertdialog"]')?.textContent.includes('Tools are missing')`), 'Incomplete Worker shows a setup warning');
            assert.equal(fs.existsSync(join(root, 'library', publishedId + '.proxy.mov')), false);
            await click('Dismiss');
            await until(() => js(`document.querySelector('[aria-label="Worker Mode"]')?.getAttribute('aria-checked')==='false' && document.querySelector('[data-work-kind="proxy"] button:not([role="switch"])')?.disabled===false`),'Rejected Worker still allows manual refresh');
            const {completeAnalysis, publishPeerProxy} = require('../insights-fixture.cjs');
            publishPeerProxy(join(root,'library'),publishedId);
            const empty = {version:1, fingerprint:publishedId, recipe:'small.en-dtw-v1', stream:'0:a:0',
                model:'c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d', durationMs:500, outcome:'empty'};
            completeAnalysis(join(root,'library'),publishedId,empty);
            await js('window.desktop.refreshCatalogue()');
            const beforeLibraryEdit = Object.fromEntries(['source.mp4', 'thumb.jpg', 'proxy.mov'].map(role => [role, fs.readFileSync(join(root, 'library', `${publishedId}.${role}`))]));
            await js(`document.querySelector('[aria-label^="Filter shots by device:"]').click()`);
            await click('Library');
            await until(() => js(`document.querySelectorAll('[data-shot-card]').length===1 && !document.querySelector('[data-shot-status="synced"]')`), 'Library shows the committed clip with neutral styling');
            const transcriptPath = join(root, 'library', publishedId + '.transcript.json');
            const emptyRecord = fs.readFileSync(transcriptPath);
            const analysisPath = join(root, 'library', publishedId + '.analyzing.json');
            const indicator = state => `!!document.querySelector('[data-analysis-readiness="${state}"]')`;
            await until(() => js(indicator('complete')), 'Remote completed Analysis shows its star');
            assert.equal(await js(`!!document.querySelector('[aria-label^="Transcript:"]')`), false);
            fs.writeFileSync(transcriptPath, JSON.stringify({ ...JSON.parse(emptyRecord), outcome: 'speech',
                executableSha256: 'a'.repeat(64), recognition: { transcription: [{ text: ' Test', tokens: [{ text:' Test', t_dtw:0 }] }] } }));
            fs.writeFileSync(analysisPath, JSON.stringify({version:1, requests:{}, error:'Synthetic analysis failure'}));
            await js('window.desktop.refreshCatalogue()');
            const retry = 'Retry failed processing';
            const retryButton = `document.querySelector('#clip-inspector button[aria-label="${retry}"]')`;
            await until(() => js(`!!document.querySelector('[data-media-readiness="unavailable"] [data-thumbnail-state="not-ready"]') && !!document.querySelector('[data-card-failure="analysis"], [data-analysis-readiness="error"]')`), 'Failed Analysis dims the thumbnail and turns its task icon into a red !');
            await until(() => js(`(() => {
                const image = document.querySelector('[data-thumbnail-state="not-ready"]');
                const style = getComputedStyle(image);
                return style.opacity === '0.3' && style.filter === 'saturate(0.4)'
                    && image.closest('button').dataset.cardStatus === 'failed'
                    && !image.parentElement.querySelector('[aria-label="Editing locked"]');
            })()`), 'Failed Analysis marks the card Failed, distinct from locked');
            assert.equal(await js(`!!${retryButton} || !!document.querySelector('[data-shot-card] [aria-label="${retry}"]')`), false, 'No retry action without a failed selection');
            await js(`document.getElementById('shot-${publishedId}').click()`);
            await until(()=>js(`${retryButton}?.nextElementSibling?.getAttribute('aria-label').startsWith('Stop selected')`),'Retry appears just left of Stop');
            await click(retry);
            await until(() => !JSON.parse(fs.readFileSync(analysisPath)).error, 'Inspector retry requeues the failed Analysis');
            await until(() => js(`!${retryButton}`), 'Retry disappears after requeue');
            await js(`document.getElementById('shot-${publishedId}').click()`);
            for (const refresh of ['Refresh Library', 'Refresh Processing']) {
                fs.writeFileSync(analysisPath, JSON.stringify({version:1, requests:{}, error:'Synthetic analysis failure'}));
                await js('window.desktop.refreshCatalogue()');
                await click(refresh);
                await until(() => !JSON.parse(fs.readFileSync(analysisPath)).error, refresh + ' requeues a failed Analysis with Worker Mode off');
            }
            fs.writeFileSync(analysisPath, JSON.stringify({version:1,requests:{},claim:{token:require('node:crypto').randomUUID(),until:Date.now()+90000}}));
            await js('window.desktop.refreshCatalogue()');
            await until(() => js(indicator('processing')), 'A remote claim spins the analysis indicator');
            const cardAnalysisBar = `document.querySelector('#shot-${publishedId} [data-work-type="analysis"]')`;
            assert.equal(await js(`(()=>{const bar=${cardAnalysisBar};return bar?.matches('progress:indeterminate') && bar.getBoundingClientRect().height===6})()`),true);
            const analysisClaim = JSON.parse(fs.readFileSync(analysisPath));
            const metadataPath = join(root, 'library', publishedId + '.metadata.json');
            const originalMetadata = fs.readFileSync(metadataPath);
            fs.writeFileSync(metadataPath, JSON.stringify({...JSON.parse(originalMetadata), sequence: '', take: null, shot: 'Intro', camera: 'A'}));
            analysisClaim.claim.percent = 35;
            fs.writeFileSync(analysisPath, JSON.stringify(analysisClaim));
            await js('window.desktop.refreshCatalogue()');
            await until(() => js(`(() => {
                const insights = ${cardAnalysisBar};
                const thumbnail = insights?.closest('[data-shot-thumbnail]');
                return insights?.value === 35 && insights.getAttribute('aria-label') === 'Analysis'
                    && thumbnail.querySelectorAll('progress').length === 1
                    && insights.parentElement === thumbnail && insights.getBoundingClientRect().height === 6
                    && Math.abs(insights.getBoundingClientRect().bottom - thumbnail.getBoundingClientRect().bottom) < 1
                    && thumbnail.querySelectorAll('[data-shot-tag]').length === 2
                    && [...thumbnail.querySelectorAll('[data-shot-tag]')].every(tag =>
                        tag.getBoundingClientRect().bottom <= insights.getBoundingClientRect().top)
                    && Math.abs(insights.getBoundingClientRect().width - thumbnail.getBoundingClientRect().width) < 1;
            })()`), 'Analysis uses the full thumbnail width and reports its own percentage');
            assert.equal(await js(`!!document.querySelector('[data-media-readiness="claimed"]')`),true);
            const tagged = JSON.parse(originalMetadata);
            await fillAttribute('Search shots', 'hydrophones');
            await until(() => js(`!document.querySelector('[data-shot-card]')`), 'Unmatched shot hidden by search');
            tagged.tags.push('hydrophone');
            fs.writeFileSync(metadataPath, JSON.stringify(tagged));
            await js('window.desktop.refreshCatalogue()');
            await until(() => js(`!!document.getElementById('shot-${publishedId}')`), 'A newly published singular tag matches the active plural search');
            completeAnalysis(join(root,'library'),publishedId);
            await js('window.desktop.refreshCatalogue()');
            await until(() => js(`!!document.querySelector('[data-analysis-readiness="complete"][aria-label="Insights ready"]')`), 'Confirmed insights show the star');
            fs.writeFileSync(analysisPath, JSON.stringify({version:1, requests:{}, completed:true}));
            await js('window.desktop.refreshCatalogue()');
            await until(() => js(indicator('pending')), 'Legacy results stay blank even when the shot has tags');
            await fillAttribute('Search shots', '');
            fs.writeFileSync(metadataPath, originalMetadata);
            fs.unlinkSync(analysisPath);
            completeAnalysis(join(root,'library'),publishedId,JSON.parse(emptyRecord));
            await js('window.desktop.refreshCatalogue()');
            await until(() => js(indicator('complete')), 'Completed no-speech Analysis satisfies readiness');
            assert.equal(await js(`!!${cardAnalysisBar}`), false, 'Completing analysis removes the shot bar');
            assert.equal(await js(`document.querySelector('[aria-label^="Filter shots by device:"]').getAttribute('aria-pressed')`),'false','Library starts with its own filters');
            await js(`document.querySelector('[aria-label^="Filter shots by device:"]').click()`);
            await js(`document.getElementById('shot-${publishedId}').click()`);
            await until(()=>js(`!!document.querySelector('video') && document.querySelector('[aria-label="Notes"]')?.value===''`),'Library inspector and playback');
            assert.equal(await js(`document.querySelector('video').getAttribute('src')`),`shot-media://local/library/${publishedId}/original`);
            const proxyToggle = `document.querySelector('[aria-label="Toggle proxy playback"]')`;
            await until(()=>js(`${proxyToggle}?.getAttribute('aria-pressed')==='false'`),'Proxy defaults off for a confirmed proxy');
            const lutToggle = `document.querySelector('[aria-label="Toggle viewing LUT"]')`;
            await until(()=>js(`${lutToggle}?.getAttribute('aria-pressed')==='true'`),'Installed profile LUT defaults on for matching footage');
            await click('Toggle viewing LUT');
            await click('Toggle proxy playback');
            const proxyDecoded = `document.querySelector('video').currentSrc.includes('/proxy?start=') && document.querySelector('video').readyState>=2`;
            await until(()=>js(proxyDecoded),'Electron decodes the streamed ProRes proxy');
            await until(()=>js('window.desktop.getConfiguration().then(c=>c.previewProxy===true)'),'The Proxy toggle is saved as a global setting');
            assert.equal(await js(`${lutToggle}.getAttribute('aria-pressed')`), 'false', 'Proxy uses the same LUT choice');
            await until(()=>js('window.desktop.getConfiguration().then(c=>c.previewLut===false)'),'The LUT toggle is saved as a global setting');
            await click('Toggle viewing LUT');
            await until(()=>js('window.desktop.getConfiguration().then(c=>c.previewLut===true)'),'Switching the LUT back on saves the global setting');
            await fillAttribute('Seek preview', '0.1');
            await until(()=>js(`${proxyDecoded} && document.querySelector('video')?.currentSrc.endsWith('start=0.100')`),'Proxy seeks use the clip timeline');
            await js(`document.getElementById('shot-${publishedId}').click()`);
            await until(()=>js(`!document.querySelector('video')`),'Deselecting releases playback');
            await js(`document.getElementById('shot-${publishedId}').click()`);
            await until(()=>js(proxyDecoded),'Proxy preference survives a selection change');
            hidePreviewProxy = true;
            await js('window.desktop.refreshCatalogue()');
            assert.ok(await js(proxyDecoded), 'A background refresh does not switch a playing preview');
            await js(`document.getElementById('shot-${publishedId}').click()`);
            await js(`document.getElementById('shot-${publishedId}').click()`);
            await until(()=>js(`!${proxyToggle} && document.querySelector('video')?.currentSrc.endsWith('/original')`),'A shot without a proxy plays the original');
            hidePreviewProxy = false;
            await js('window.desktop.refreshCatalogue()');
            assert.ok(await js(`!${proxyToggle}`), 'A newly available proxy waits for reselection');
            await js(`document.getElementById('shot-${publishedId}').click()`);
            await js(`document.getElementById('shot-${publishedId}').click()`);
            await until(()=>js(proxyDecoded),'Reselecting discovers the proxy without losing the session preference');
            await click('Toggle proxy playback');
            await until(()=>js(`document.querySelector('video')?.currentSrc.endsWith('/original') && document.querySelector('video')?.readyState>=2`),'Switching off restores original playback');
            await until(()=>js('window.desktop.getConfiguration().then(c=>c.previewProxy===false)'),'Switching off saves the global setting');
            // The card slides into place on entry. Compare its settled position across refresh.
            await js(`Promise.all(document.querySelector('[data-shot-card]').getAnimations().map(animation => animation.finished)).then(() => true)`);
            await screenshot("library-view");
            await until(()=>js(`!!document.querySelector('[data-shot-image]')`),'Library thumbnail is visible before refresh');
            await js(`window.libraryImageBeforeRefresh=document.querySelector('[data-shot-image]'); window.libraryGridTop=document.querySelector('[data-shot-card]').getBoundingClientRect().top;`);
            holdLibraryThumbnail = true;
            const thumbToRefresh = join(root, 'library', publishedId + '.thumb.jpg');
            fs.utimesSync(thumbToRefresh, new Date(), new Date());
            await js('window.desktop.refreshCatalogue()');
            await until(()=>libraryThumbnailHeld,'Refreshed thumbnail request is held');
            assert.equal(await js(`document.querySelector('[data-shot-image]')===window.libraryImageBeforeRefresh`),true,'Refresh keeps the existing image visible while its replacement loads');
            assert.equal(await js(`document.querySelector('[data-shot-card]').getBoundingClientRect().top===window.libraryGridTop`),true,'Refreshing does not shift the grid');
            releaseLibraryThumbnail();
            await until(()=>js(`!!document.querySelector('[aria-label="Set current frame as thumbnail"]:not(:disabled)') && document.querySelector('video')?.readyState>=2`),'Library Thumb button becomes ready');
            const committedLibraryThumb=fs.readFileSync(join(root,'library',`${publishedId}.thumb.jpg`));
            const committedLibraryJSON=fs.readFileSync(join(root,'library',`${publishedId}.metadata.json`));
            await click('Set current frame as thumbnail');
            await until(()=>js(`document.getElementById('shot-${publishedId}')?.getAttribute('data-shot-status')==='changes-pending'`),'Library Thumb makes the card yellow');
            const pendingLibraryThumb=await js(`window.desktop.getLibraryThumbnail('${publishedId}')`);
            assert.notEqual(pendingLibraryThumb,'data:image/jpeg;base64,'+committedLibraryThumb.toString('base64'));
            assert.deepEqual(fs.readFileSync(join(root,'library',`${publishedId}.thumb.jpg`)),committedLibraryThumb,'Thumb stays local until Commit');
            assert.deepEqual(fs.readFileSync(join(root,'library',`${publishedId}.metadata.json`)),committedLibraryJSON);
            await click('Commit');await until(()=>js(`!!document.querySelector('dialog[open] [data-review-mode="replace"]')`),'Thumbnail Update enters Commit review');
            assert.equal(await js(`document.querySelectorAll('dialog details').length`),0,'Commit review omits per-file destinations');
            await click('Cancel');await click('Revert');await js(`document.querySelector('[aria-label="Confirm revert shot attributes"]').click()`);
            await until(()=>js(`!document.querySelector('dialog[open]') && !document.querySelector('[data-shot-status="changes-pending"]')`),'Revert clears the thumbnail draft');
            assert.equal(await js(`window.desktop.getLibraryThumbnail('${publishedId}')`),'data:image/jpeg;base64,'+committedLibraryThumb.toString('base64'));
            await until(()=>js(`!!document.querySelector('[aria-label="Set current frame as thumbnail"]:not(:disabled)')`),'Thumb is ready again after Revert');
            await click('Set current frame as thumbnail');await until(()=>js(`!!document.querySelector('[data-shot-status="changes-pending"]')`),'Second thumbnail edit');
            const acceptedThumbnail=await js(`window.desktop.getLibraryThumbnail('${publishedId}')`);
            await click('Commit');await until(()=>js(`document.querySelector('dialog[open]')?.textContent.includes('Ready to Commit?')`),'Thumbnail Commit confirmation');await click('Commit');
            await until(async()=>!(await js('window.desktop.getIngestStatus()')).active && fs.readFileSync(join(root,'library',`${publishedId}.thumb.jpg`)).equals(Buffer.from(acceptedThumbnail.split(',')[1],'base64')),'Library thumbnail transfer finishes');
            for(const role of ['source.mp4','proxy.mov']) assert.deepEqual(fs.readFileSync(join(root,'library',`${publishedId}.${role}`)),beforeLibraryEdit[role],'Thumbnail Commit preserves source and proxy');
            // Restore the fixture thumbnail for the remaining metadata-only regression checks.
            await js(`(async()=>{await window.desktop.setLibraryThumbnail('${publishedId}',${JSON.stringify('data:image/jpeg;base64,'+committedLibraryThumb.toString('base64'))}); const r=await window.desktop.reviewLibraryCommit(['${publishedId}']); await window.desktop.startLibraryCommit(r.token,['${publishedId}']);})()`);
            await until(async()=>!(await js('window.desktop.getIngestStatus()')).active,'Restore fixture thumbnail');
            assert.equal(await js(`!!document.querySelector('[aria-label="Skip selected shots"]') || !!document.querySelector('[aria-label^="Eject "]')`),false,'Library omits Skip and Eject');
            await js(`window.desktop.updateLibraryOrganization(['${publishedId}'],{field:'notes',operation:'set',value:'Library draft'})`);
            await fillAttribute('Shot','Studio/Intro-T02');await fillAttribute('Camera','B');await fillAttribute('Rank','fallback');await js('window.desktop.flushOrganizationText()');
            await until(()=>js(`window.desktop.getLibrary().then(c=>c.shots.find(s=>s.id==='${publishedId}').organization.rank==='fallback')`),'Low Rank saves in Library');
            await until(()=>js(`document.querySelector('[data-shot-status="changes-pending"]') && document.querySelector('[aria-label="Notes"]')?.value==='Library draft'`),'Library edits show yellow');
            await clearField('shot');
            await until(()=>js(`window.desktop.getLibrary().then(c=>c.shots.find(s=>s.id==='${publishedId}').organization.shot==='')`),'Library field clear saved to draft');
            assert.equal(await js(`document.querySelector('[aria-label="Notes"]').value`),'Library draft');
            assert.equal(await js(`document.querySelector('[aria-label="Rank"]').value`),'fallback');
            await click('Revert');await js(`document.querySelector('[aria-label="Confirm revert shot attributes"]').click()`);
            await until(()=>js(`!document.querySelector('dialog[open]') && !document.querySelector('[data-shot-status="changes-pending"]') && document.querySelector('[aria-label="Notes"]')?.value===''`),'Library Revert restores committed metadata');
            await until(()=>js(`document.querySelector('[aria-label="Shot"]')?.value===''&&document.querySelector('[aria-label="Camera"]')?.value===''&&document.querySelector('[aria-label="Rank"]')?.value===''`),'Library Revert restores blank grouping fields');
            await js(`window.desktop.updateLibraryOrganization(['${publishedId}'],{field:'notes',operation:'set',value:'Library committed edit'})`);
            await until(()=>js(`!!document.querySelector('[data-shot-status="changes-pending"]')`),'Library update ready');
            await fillAttribute('Search shots', 'Library committed edit');
            await until(()=>js("!document.querySelector('[data-shot-card]')"),'Notes alone do not match Search');
            await fillAttribute('Search shots', '');
            await until(()=>js("!!document.querySelector('[data-shot-card]')"),'Search reset');
            await js("document.getElementById('shot-"+publishedId+"').click()");
            await js(`window.desktop.updateLibraryOrganization(['${publishedId}'],{field:'notes',operation:'set',value:'Library committed update'})`);
            await until(()=>js(`document.querySelector('[aria-label="Notes"]')?.value==='Library committed update' && !!document.getElementById('shot-${publishedId}')`),'Library draft edit stays visible and selected');
            await click('Commit');await until(()=>js(`document.querySelector('dialog[open]')?.textContent.includes('Ready to Commit?')`),'Library Commit review');
            assert.equal(await js(`document.querySelectorAll('dialog details').length`),0,'Library review omits per-file destinations');
            await click('Commit');
            await until(async()=>!(await js('window.desktop.getIngestStatus()')).active && fs.readFileSync(join(root,'library',`${publishedId}.metadata.json`),'utf8').includes('Library committed update'),'Library metadata Commit');
            for(const [role,bytes] of Object.entries(beforeLibraryEdit)) assert.deepEqual(fs.readFileSync(join(root,'library',`${publishedId}.${role}`)),bytes,'Metadata Commit preserves media assets');
            // Restore empty Notes for the remaining Import regression checks.
            await js(`(async()=>{ await window.desktop.updateLibraryOrganization(['${publishedId}'],{field:'notes',operation:'set',value:''}); const r=await window.desktop.reviewLibraryCommit(['${publishedId}']); await window.desktop.startLibraryCommit(r.token,['${publishedId}']); })()`);
            await until(async()=>!(await js('window.desktop.getIngestStatus()')).active,'Library reset Commit');
            await until(()=>js(`!document.querySelector('[data-shot-status="changes-pending"]')`),'Reset Library draft settles');
            await until(() => js(`document.querySelector('#clip-inspector [aria-label^="Stop selected"]')?.disabled`),'Library Stop is disabled for idle clips');
            assert.equal(await js(`Array.from(document.querySelectorAll('#clip-inspector header button')).map(el=>el.getAttribute('aria-label')).join(',')`),'Stop selected shots,Set current frame as thumbnail,Delete','Library icon button order');
            assert.equal(await js(`document.querySelector('#clip-inspector button[aria-label="Delete"]').disabled`),false,'Delete is enabled for editable Library clips');
            const mediaDelivery=`Array.from(document.querySelectorAll('dialog[open] label')).find(el=>el.textContent.trim()==='Media Delivery')?.querySelector('input[type="checkbox"]')`;
            const deliverMedia=async()=>{await until(()=>js(`${mediaDelivery}?.disabled===false`),'Media Delivery is offered');assert.equal(await js(`${mediaDelivery}.checked`),false,'Media Delivery is unchecked each time the dialog opens');await js(`${mediaDelivery}.click()`);};
            await click('Export');
            await until(()=>js(`document.querySelectorAll('[data-sync-included]').length===1 && document.querySelector('dialog[open]')?.textContent.includes(${JSON.stringify(join(root,'destination'))})`),'Export reviews selected Library clip and native-picked destination');
            assert.equal(await js(`document.querySelector('dialog[open]').textContent.includes('Direct Copy')`),false,'No redundant Export format note');
            assert.equal(await js(`(()=>{const row=document.querySelector('[data-sync-included]'),tag=row.querySelector('span'),name=row.querySelector('p');return tag.getBoundingClientRect().right<name.getBoundingClientRect().left && Math.abs(tag.getBoundingClientRect().top-name.getBoundingClientRect().top)<3;})()`),true,'New/Update tag sits left of filename');
            await js(`document.querySelector('dialog button[aria-label^="Remove "]').click()`);
            assert.equal(await js(`!!document.querySelector('[data-sync-included="false"]') && Array.from(document.querySelectorAll('dialog button')).find(el=>el.textContent.trim()==='Export').disabled`),true,'Exclusion retains the row and disables empty submission');
            assert.equal(await js(`document.querySelector('dialog button[aria-label^="Restore "]').textContent.trim()`),'−');
            await js(`document.querySelector('dialog button[aria-label^="Restore "]').click()`);
            await click('Cancel');assert.equal(fs.readdirSync(join(root,'destination')).length,0,'Cancel never exports');
            await click('Export');
            await until(()=>js(`!!document.querySelector('dialog [data-sync-included]') && Array.from(document.querySelectorAll('dialog button')).find(el=>el.textContent.trim()==='Export')?.disabled===false`),'Export plan ready');
            await screenshot("sync-review");
            assert.equal(await js(`Array.from(document.querySelectorAll('dialog[open] button')).filter(el=>['Context','Export'].includes(el.textContent.trim())).length`),1,'The dialog has one Export button');
            assert.equal(await js(`(()=>{const box=${mediaDelivery}.getBoundingClientRect(),field=document.querySelector('[aria-label="Primary Production"]').getBoundingClientRect();return box.left>field.right && box.top>=field.top && box.bottom<=field.bottom;})()`),true,'Media Delivery ends the Brand, Series and Production row');
            assert.ok(await js(`document.querySelector('dialog[open]').textContent.includes('No media')`),'Without Media Delivery the review says no media is copied');
            await deliverMedia();
            assert.equal(await js(`document.querySelector('dialog[open]').textContent.includes('No media')`),false,'Media Delivery shows the size to copy');
            await click('Export');
            await until(async()=>!(await js('window.desktop.getIngestStatus()')).active && fs.existsSync(join(root,'destination','Media','Metadata','resolve-import.csv')),'Resolve Export completes');
            const exportBase=publishedId;
            assert.deepEqual(fs.readdirSync(join(root,'destination')).sort(),['Context','Media']);
            assert.ok(fs.readdirSync(join(root,'destination','Context','Frames',exportBase)).includes('thumb.jpg'),'Export copies the chosen thumbnail');
            assert.deepEqual(fs.readdirSync(join(root,'destination','Context')).sort(),['Frames','Takes','Transcripts','Visual','digest.json']);
            assert.deepEqual(fs.readdirSync(join(root,'destination','Media')).sort(),['Metadata','Proxy',`${exportBase}.mp4`].sort());
            for(const [name,role] of [[`Media/${exportBase}.mp4`,'source.mp4'],[`Media/Proxy/${exportBase}.mov`,'proxy.mov'],[`Context/Transcripts/${exportBase}.json`,'transcript.json']]) assert.deepEqual(fs.readFileSync(join(root,'destination',name)),fs.readFileSync(join(root,'library',`${publishedId}.${role}`)));
            assert.ok(!fs.existsSync(join(root,'destination','Metadata')),'Export does not create a top-level Metadata folder');
            const manifest=fs.readFileSync(join(root,'destination','Media','Metadata','resolve-import.csv'),'utf8');
            assert.ok(manifest.startsWith('File Name,Clip Directory,Clip Name,'));
            assert.ok(manifest.includes(`\r\n${exportBase}.mp4,`),'CSV matches exported media filename');
            // Without Media Delivery, Export writes only the agent files straight into the folder. Advanced → Export Agent Context is gone.
            const advanced=electron.Menu.getApplicationMenu().getMenuItemById('advanced').submenu;
            assert.equal(advanced.getMenuItemById('export-agent-context'),null,'Export Agent Context is retired from the Advanced menu');
            assert.equal(advanced.getMenuItemById('select-by-shot-list'),null,'Select by Shot List is gone');
            const agentContextFolder=join(root,'agent-context'); fs.mkdirSync(agentContextFolder);
            const pickers=wrapped.dialog;
            const dialogButton=label=>`Array.from(document.querySelectorAll('dialog[open] button')).find(el=>el.textContent.trim()===${JSON.stringify(label)})`;
            await click('Export');
            await until(()=>js(`document.getElementById('sync-title')?.textContent==='Ready to Export?' && document.querySelector('dialog[open] [role="alert"]')?.textContent.includes('holds an Export with media')`),'A folder with media refuses an Export without it');
            assert.equal(await js(`${dialogButton('Export')}.disabled`),true,'Export is disabled for a folder with media until Media Delivery is checked');
            await deliverMedia();
            await until(()=>js(`${dialogButton('Export')}.disabled===false && !document.querySelector('dialog[open] [role="alert"]')`),'Media Delivery suits a folder with media');
            await js(`${mediaDelivery}.click()`);
            wrapped.dialog={...pickers,showOpenDialog:async(owner,options)=>options.title==='Choose Export Destination'?{canceled:false,filePaths:[agentContextFolder]}:pickers.showOpenDialog(owner,options)};
            await click('Change Destination');
            await until(()=>js(`document.querySelector('dialog[open]')?.textContent.includes(${JSON.stringify(agentContextFolder)}) && ${mediaDelivery}?.checked===false && ${dialogButton('Export')}?.disabled===false`),'An empty folder suits an Export without media');
            await click('Export');
            await until(async()=>!(await js('window.desktop.getIngestStatus()')).active && fs.existsSync(join(agentContextFolder,'digest.json')),'Context export completes');
            assert.deepEqual(fs.readdirSync(agentContextFolder).sort(),['Frames','Takes','Transcripts','Visual','digest.json'],'Export without Media Delivery copies no media and adds no Context/ folder');
            assert.equal(JSON.parse(fs.readFileSync(join(agentContextFolder,'digest.json'),'utf8')).contents,'context');
            await click('Export');
            await until(()=>js(`document.querySelector('dialog[open]')?.textContent.includes(${JSON.stringify(agentContextFolder)}) && ${dialogButton('Export')}?.disabled===false`),'A Context folder can be exported to again');
            await deliverMedia();
            await until(()=>js(`document.querySelector('dialog[open] [role="alert"]')?.textContent.includes('holds a Context export')`),'A Context folder refuses Media Delivery');
            assert.equal(await js(`${dialogButton('Export')}.disabled`),true,'Export is disabled for Media Delivery into a Context folder');
            await click('Cancel');
            wrapped.dialog=pickers;
            await js(`window.desktop.updateLibraryOrganization(['${publishedId}'],{field:'scene',operation:'set',value:'Pending Export test'})`);
            await click('Export');
            await deliverMedia();
            await until(()=>js(`document.querySelector('dialog[open]')?.textContent.includes('Commit or Revert changes before Export.')`),'Export explains pending edits');
            assert.equal(await js(`Array.from(document.querySelectorAll('dialog button')).find(el=>el.textContent.trim()==='Export').disabled`),true,'Dirty clip blocks Export until excluded');
            await click('Cancel');await js(`window.desktop.updateLibraryOrganization(['${publishedId}'],{field:'scene',operation:'set',value:''})`);
            // A second temporary catalogue row exercises the actual multi-selection inspector.
            const syncSecondId='f'.repeat(64), syncSecondJSON=JSON.parse(fs.readFileSync(join(root,'library',`${publishedId}.metadata.json`),'utf8'));
            syncSecondJSON.id=syncSecondId; syncSecondJSON.fingerprint.value=syncSecondId;
            syncSecondJSON.originalFilename='Long-Export-Fixture-'.repeat(8)+'.mp4';
            fs.writeFileSync(join(root,'library',`${syncSecondId}.metadata.json`),JSON.stringify(syncSecondJSON));
            for(const role of ['source.mp4','thumb.jpg']) fs.copyFileSync(join(root,'library',`${publishedId}.${role}`),join(root,'library',`${syncSecondId}.${role}`));
            const failureRecord = join(root, 'library', syncSecondId + '.processing.json');
            fs.writeFileSync(failureRecord, JSON.stringify({version:1, requests:{}, error:'Synthetic cue timing failure'}));
            const appStatus = level => `document.querySelector('[aria-label="Application status"][data-application-level="${level}"]')?.textContent`;
            await js('window.desktop.refreshCatalogue()');
            await until(() => js(`${appStatus('warning')} === '1 shot needs attention' &&
                !!document.querySelector('[aria-label="Application status"] .bg-red-400 + .text-red-400') &&
                !!document.querySelector('#shot-${syncSecondId} [data-media-readiness="unavailable"]')`), 'Failed proxy marks Media Readiness and footer');
            await fillAttribute('Search shots', 'no matching fixture');
            await until(() => js(`!document.getElementById('shot-${syncSecondId}') && ${appStatus('warning')} === '1 shot needs attention'`), 'Filtering does not hide the Library warning');
            await click('Import');
            assert.equal(await js(appStatus('warning')), '1 shot needs attention');
            await click('Library');
            await fillAttribute('Search shots', '');
            const thumbnailPath = join(root, 'library', publishedId + '.thumb.jpg');
            fs.renameSync(thumbnailPath, thumbnailPath + '.held');
            await js('window.desktop.refreshCatalogue()');
            await until(() => js(`${appStatus('warning')} === '2 shots need attention'`), 'Counts distinct unavailable Library shots');
            fs.renameSync(thumbnailPath + '.held', thumbnailPath);
            const healthyAnalysis = fs.readFileSync(analysisPath);
            fs.writeFileSync(analysisPath, JSON.stringify({version:1, requests:{}, error:'Other failed shot'}));
            await js('window.desktop.refreshCatalogue()');
            await js(`document.getElementById('shot-${syncSecondId}').click()`);
            await until(()=>js(`!!${retryButton}`),'Failed proxy selection offers Retry');
            await click(retry);
            await until(() => !JSON.parse(fs.readFileSync(failureRecord)).error, 'Inspector retry requeues the proxy');
            assert.equal(JSON.parse(fs.readFileSync(analysisPath)).error, 'Other failed shot', 'Single-shot retry leaves other failures untouched');
            fs.writeFileSync(failureRecord, JSON.stringify({version:1, requests:{}, error:'Failed proxy'}));
            await js('window.desktop.refreshCatalogue()');
            await js(`document.getElementById('shot-${publishedId}').dispatchEvent(new MouseEvent('click',{bubbles:true,metaKey:true}))`);
            await until(()=>js(`${retryButton}?.title.includes('2 selected shots')`),'Bulk Retry counts both failed clips');
            await click(retry);
            await until(() => !JSON.parse(fs.readFileSync(failureRecord)).error && !JSON.parse(fs.readFileSync(analysisPath)).error,
                'Inspector retries both selected task kinds without a local Worker');
            await until(()=>js(`!${retryButton}`),'Bulk Retry disappears after requeue');
            await js(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
            fs.writeFileSync(analysisPath, healthyAnalysis);
            fs.unlinkSync(failureRecord);
            fs.writeFileSync(join(root,'library',syncSecondId+'.processing.json'),JSON.stringify({
                version:1,requests:{},claim:{token:require('node:crypto').randomUUID(),until:Date.now()+90000,percent:42}
            }));
            await js('window.desktop.refreshCatalogue()');
            await until(()=>js(`!!document.querySelector('#shot-${syncSecondId} [data-media-readiness=claimed]')`),'Remote proxy claim reaches the thumbnail');
            await until(() => js(`${appStatus('ready')} === 'Ready' &&
                !!document.querySelector('[aria-label="Application status"] .bg-emerald-400') &&
                !document.querySelector('[aria-label="Application status"] .text-red-400') &&
                document.getElementById('shot-${syncSecondId}') && document.getElementById('shot-${syncSecondId}').dataset.cardStatus !== 'failed'`), 'Normal processing clears the attention indicators');
            assert.equal(await js(`(() => {
                const thumbnail = document.querySelector('#shot-${syncSecondId} [data-shot-thumbnail]');
                const bar = thumbnail.querySelector('progress[data-work-type="proxy"]');
                const card = thumbnail.closest('[data-shot-card]');
                const bounds = thumbnail.getBoundingClientRect();
                const preview = thumbnail.querySelector('[data-thumbnail-state="processing"]');
                const proxy = card.querySelector('[aria-label="Proxy: Processing"]').getBoundingClientRect();
                const insights = card.querySelector('[data-analysis-readiness]').getBoundingClientRect();
                return preview && (matchMedia('(prefers-reduced-motion: reduce)').matches || getComputedStyle(preview).animationName === 'shot-work-pulse')
                    && Math.abs(proxy.top - insights.top) < 1 && proxy.right <= insights.left && insights.left - proxy.right < 12
                    && Math.abs(bounds.right - insights.right) < 12 && Math.abs(insights.top - bounds.top) < 12
                    && thumbnail.querySelectorAll('progress').length === 1 && bar.value === 42 && bar.dataset.remote === 'true'
                    && bar.getBoundingClientRect().height === 6 && Math.abs(bar.getBoundingClientRect().width - bounds.width) < 1;
            })()`),true,'Proxy has one full-width track, with a pulsing thumbnail and unchanged task icons at top right');
            await js(`document.getElementById('shot-${publishedId}').click()`);
            await js(`document.getElementById('shot-${syncSecondId}').dispatchEvent(new MouseEvent('click',{bubbles:true,metaKey:true}))`);
            await until(()=>js(`document.querySelector('#clip-inspector h2')?.textContent==='2 Selected Shots'`),'Library multi-selection inspector');
            await click('Export');
            await deliverMedia();
            await until(()=>js(`document.querySelectorAll('dialog [data-sync-included]').length===2 && Array.from(document.querySelectorAll('dialog button')).find(el=>el.textContent.trim()==='Export')?.disabled===false`),'Export includes the full explicit multi-selection');
            assert.equal(await js(`(() => {
                const row = document.querySelector('dialog [aria-label="Waiting for media"]').closest('[data-sync-included]');
                const name = row.querySelector('p');
                const ready = document.querySelector('dialog [aria-label="Media ready"]');
                const style = getComputedStyle(name);
                return ready?.getBoundingClientRect().left === row.querySelector('[aria-label="Waiting for media"]').getBoundingClientRect().left && style.whiteSpace === 'nowrap' && style.textOverflow === 'ellipsis' && name.scrollWidth > name.clientWidth
                    && name.title.includes(name.textContent) && name.getBoundingClientRect().right <= row.querySelector('button').getBoundingClientRect().left;
            })()`),true,'A long waiting filename truncates on one line and preserves its full name on hover');
            await js("window.desktop.controlQueue('sync', true)");
            await click('Export');
            await until(()=>js(`!document.querySelector('dialog[open]') && !!document.querySelector('#clip-inspector [aria-label="Stop selected shots"]:enabled')`),'Bulk Stop is available for queued Exports');
            assert.equal(await js(`!!document.querySelector('[data-media-readiness="exporting"]')`),false,'Waiting Exports are not marked as transferring');
            await js(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
            await js(`document.getElementById('shot-${publishedId}').click()`);
            await click('Stop selected shot');
            await until(()=>js(`document.querySelector('#stop-title')?.textContent==='Stop Export?'`),'Inspector confirms the selected Export');
            await click('Confirm stop shots');
            await until(()=>js(`!document.querySelector('dialog[open]') && document.querySelector('#clip-inspector [aria-label^="Stop selected"]')?.disabled`),'Stopped Export stays selected and unlocks');
            assert.equal((await js('window.desktop.getIngestStatus()')).tasks.syncsRemaining, 1,'Stopping one Export leaves the other queued');
            // The peer publishes while this Mac's Export lane is paused.
            fs.copyFileSync(join(root,'library',publishedId+'.proxy.mov'), join(root,'library',syncSecondId+'.proxy.mov'));
            const emptyResult = JSON.parse(fs.readFileSync(join(root,'library',publishedId+'.transcript.json')));
            completeAnalysis(join(root,'library'),syncSecondId,{...emptyResult,fingerprint:syncSecondId});
            await until(()=>js(`(() => {
                const card = document.getElementById('shot-${syncSecondId}');
                return card.dataset.shotStatus === 'queued' && card.querySelector('[data-media-readiness="filled"]')
                    && card.parentElement.querySelector('[aria-label="Proxy: Ready"]') && card.parentElement.querySelector('[data-analysis-readiness="complete"]')
                    && !card.querySelector('[data-shot-progress]');
            })()`), 'Remote progress clears as soon as the queued Export sees both results');
            await js(`document.getElementById('shot-${syncSecondId}').click()`);
            await click('Stop selected shot');
            await click('Confirm stop shots');
            await until(async()=>!(await js('window.desktop.getIngestStatus()')).active,'Removing the last paused Export clears active status');
            await js("window.desktop.controlQueue('sync', false)");
            assert.equal(await js(`document.querySelectorAll('[data-shot-card]').length`),2,'Inspector Stop keeps Library clips');
            for(const role of ['source.mp4','processing.json','thumb.jpg','metadata.json','proxy.mov','transcript.json']) fs.unlinkSync(join(root,'library',`${syncSecondId}.${role}`));
            await js('window.desktop.refreshCatalogue()');
            await until(()=>js(`document.querySelectorAll('[data-shot-card]').length===1`),'Temporary Library row removed');
            await click('Import');
            assert.equal(await js(`document.querySelector('[aria-label^="Filter shots by device:"]').disabled`),true,'Import disables the sole device option');
            await js(`document.querySelector('[aria-label="Clear filters"]').click()`);
            await click('Library');
            assert.equal(await js(`document.querySelector('[aria-label^="Filter shots by device:"]').disabled`),true,'Library disables the sole device option');
            await click('Import');
            await js('window.desktop.chooseClips()');
            await until(()=>js(`!!document.querySelector('[data-shot-status="synced"]')`),'Re-adding a committed clip shows blue in Import');
            assert.equal(
                fs.readdirSync(join(root, "library")).filter((name) => name.endsWith(".metadata.json")).length,
                1,
                "X excludes clip from submission",
            );
            let ingested = await js(
                `window.desktop.getShots().then(collection=>collection.shots.find(shot=>shot.ingestState==='synced'))`,
            );
            await js(`document.querySelector('[data-shot-status="synced"]').click()`);
            await until(async()=>!(await commitDisabled()),'Selected synced clip can open Commit review');
            await click('Commit');
            await until(()=>js(`document.querySelectorAll('[data-review-included]').length===1 && !!document.querySelector('[data-review-mode="synced"]')`),'Selected synced clip reviews only its own workspace removal');
            await click('Cancel');
            assert.equal(await js(`!!document.getElementById('shot-${ingested.id}')`),true,'Cancel preserves the selected synced clip');
            const selectedSyncedMedia=fs.readdirSync(join(root,'library')).filter(name=>name!=='.shot-manager-changes').map(name=>[name,fs.readFileSync(join(root,'library',name))]);
            const selectedSyncedTransfers=(await js('window.desktop.getIngestStatus()')).total;
            await click('Commit');
            await until(()=>js(`!!document.querySelector('[data-review-mode="synced"]')`),'Selected synced review reopens');
            await click('Commit');
            await until(()=>js(`!document.querySelector('dialog[open]') && !document.getElementById('shot-${ingested.id}')`),'Selected Synced confirmation removes that workspace card');
            const selectedSyncedStatus=await js('window.desktop.getIngestStatus()');
            assert.equal(selectedSyncedStatus.active,false);assert.equal(selectedSyncedStatus.total,selectedSyncedTransfers,'Synced confirmation adds no transfers');
            assert.equal(await js(`document.querySelectorAll('[data-shot-card]').length`),1,'Unselected new clip stays in Import');
            for(const [name,bytes] of selectedSyncedMedia)assert.deepEqual(fs.readFileSync(join(root,'library',name)),bytes,'Selected Synced removal leaves Library files unchanged');
            await js('window.desktop.chooseClips()');
            await until(()=>js(`!!document.getElementById('shot-${ingested.id}')`),'Rediscovery restores the removed synced clip');
            const retained = await js(`window.desktop.cancelClips([${JSON.stringify(ingested.id)}])`);
            assert.ok(retained.shots.some(shot=>shot.id===ingested.id&&shot.ingestState==='synced'), 'Cancel IPC leaves completed clips and receipts in the workspace');
            await click('Commit');
            await until(()=>js(`!!document.querySelector('[data-review-mode="synced"]') && !!document.getElementById('shot-${ingested.id}')`),'Unselected Commit reviews synced cards without removing them');
            assert.equal(await js(`document.querySelector('[data-review-mode="synced"] span').textContent==='Synced' && document.querySelector('[data-review-mode="synced"] span').classList.contains('text-blue-300')`),true,'Synced tag is blue');
            await js(`document.querySelector('[data-review-mode="synced"] button').click()`);
            assert.equal(await js(`document.querySelector('[data-review-mode="synced"]').getAttribute('data-review-included')`),'false');
            await click('Cancel');
            assert.equal(await js(`!!document.getElementById('shot-${ingested.id}')`),true,'Cancelling review preserves synced clips');
            const newId=await js(`window.desktop.getShots().then(c=>c.shots.find(s=>s.id!==${JSON.stringify(ingested.id)}).id)`);
            await js(`window.desktop.ejectClips(['${newId}'])`);
            await until(()=>js(`document.querySelectorAll('[data-shot-card]').length===1 && Array.from(document.querySelectorAll('footer button')).find(button=>button.textContent==='Commit')?.disabled===false`),'Commit remains available when only synced rows need review');
            await click('Commit');
            await until(()=>js(`document.querySelectorAll('[data-review-included]').length===1 && !!document.querySelector('[data-review-mode="synced"]')`),'Only-synced workspace opens a removal review');
            await click('Cancel');
            await js('window.desktop.chooseClips()');
            await until(()=>js(`document.querySelectorAll('[data-shot-card]').length===2 && !!document.getElementById('shot-${newId}')?.querySelector('[data-shot-image]')`),'Restore the excluded new fixture clip');
            await js(`document.getElementById('shot-${newId}').click()`);await click('Commit');
            await until(()=>js(`document.querySelectorAll('[data-review-included]').length===1`),'Selected-only review targets selected new clip');
            assert.equal(await js(`!!document.querySelector('[data-review-mode="synced"]')`),false,'Selected-only Commit excludes all synced cards');
            await click('Cancel');await js(`document.getElementById('shot-${newId}').click()`);
            await click('Commit');await until(()=>js(`!!document.querySelector('[data-review-mode="synced"]')`),'Review blue card for confirmation');
            await js(`document.querySelector('[data-review-mode="new"] button').click()`);
            await click('Commit');
            await until(()=>js(`!document.querySelector('dialog[open]')&&!document.getElementById('shot-${ingested.id}')`),'Confirming the included Synced row removes only that card');
            assert.equal(await js(`!!document.getElementById('shot-${newId}')`),true,'Excluded new clip remains');
            assert.equal((await js('window.desktop.getIngestStatus()')).active,false,'Synced-only confirmation queues no transfers');
            await js('window.desktop.chooseClips()');
            await until(()=>js(`!!document.querySelector('[data-shot-status="synced"]')`),'Explicit discovery can restore a blue card with its receipt intact');
            await window.loadURL(window.webContents.getURL());
            await until(
                () => js(`!!document.querySelector('[data-shot-status="synced"]')`),
                "Synced badge lost on renderer reload",
            );
            // A missing configured folder is a critical Library issue, not a raw filesystem failure.
            fs.renameSync(join(root, "library"), join(root, "library-offline"));
            await click('Refresh Library');
            await until(
                () => js(`document.querySelector('dialog[open] h2')?.textContent==='Library unavailable'`),
                "Missing Library did not show a focused refresh error",
            );
            assert.equal(await js(`document.querySelector('dialog[open]').textContent.includes('configured Library folder is missing')`), true);
            await until(
                () => js(`document.querySelector('[data-application-level="error"]')?.textContent==='Library Unavailable'`),
                "Missing Library did not show red app status",
            );
            await click("Dismiss");
            fs.renameSync(join(root, "library-offline"), join(root, "library"));
            await click('Refresh Library');
            await until(
                () => js(`document.querySelector('[data-application-level="ready"]')?.textContent==='Ready'`),
                "Restored Library did not recover app status",
            );
            // Externally deleted dummy Library files must become New on an explicit refresh.
            for (const suffix of ["source.mp4", "thumb.jpg", "metadata.json", "embedded.json"])
                fs.unlinkSync(join(root, "library", `${ingested.id}.${suffix}`));
            await until(()=>js(`document.querySelector('header [aria-label="Refresh Library"]')?.disabled===false`),'Library refresh settles after reconnect');
            await click('Refresh Library');
            await until(
                () =>
                    js(
                        `!document.querySelector('#shot-${ingested.id}[data-shot-status="synced"]') && Array.from(document.querySelectorAll('footer button')).some(button=>button.textContent==='Commit'&&!button.disabled)`,
                    ),
                "Deleted shot was still synced",
            );
            await click("Commit");
            await until(
                () => js(`document.querySelector('dialog[open]')?.textContent.includes('Ready to Commit?')`),
                "Fresh review missing",
            );
            assert.equal(
                await js(`document.querySelector('dialog').textContent.includes('↻ Update')`),
                false,
                "Deleted shots are New",
            );
            await click("Cancel");
            await js(
                `(async () => { const review = await window.desktop.reviewIngest([${JSON.stringify(ingested.id)}]); return window.desktop.startIngest(review.token,[${JSON.stringify(ingested.id)}]); })()`,
            );
            await until(async()=>!(await js('window.desktop.getIngestStatus()')).active &&
                !(await js('window.desktop.getShots()')).shots.some(shot=>shot.id===ingested.id),'Fresh Commit removes its card');
            await js('window.desktop.chooseClips()');
            await until(
                () => js(`!!document.querySelector('[data-shot-status="synced"]')`),
                "Fresh re-ingestion failed",
            );
            await js(
                `window.desktop.updateOrganization([${JSON.stringify(ingested.id)}],{field:'notes',operation:'set',value:'Updated after ingestion'})`,
            );
            await until(
                () =>
                    js(
                        `document.getElementById('shot-${ingested.id}')?.getAttribute('data-shot-status')==='changes-pending'`,
                    ),
                "Metadata edit did not show the pending-update card style",
            );
            const committedThumbnail = 'data:image/jpeg;base64,'+fs.readFileSync(join(root,'library',`${ingested.id}.thumb.jpg`)).toString('base64');
            const replacementThumbnail = await js(`window.desktop.getShots().then(collection=>window.desktop.getShotThumbnail(collection.shots.find(shot=>shot.id!==${JSON.stringify(ingested.id)}).id))`);
            assert.notEqual(replacementThumbnail,committedThumbnail);
            await js(`window.desktop.setShotThumbnail(${JSON.stringify(ingested.id)},${JSON.stringify(replacementThumbnail)})`);
            await js(`document.getElementById('shot-${ingested.id}').click()`);
            await until(
                () =>
                    js(
                        `document.querySelector('[aria-label="Notes"]')?.value==='Updated after ingestion' && document.querySelector('[aria-label="Revert pending shot attributes"]')?.disabled===false`,
                    ),
                "Revert was not available beside Clear",
            );
            assert.ok(
                await js(
                    `document.querySelector('[aria-label="Revert pending shot attributes"]').getBoundingClientRect().left > document.querySelector('[aria-label="Clear selected shot information"]').getBoundingClientRect().right`,
                ),
                "Revert sits to the right of Clear",
            );
            await click("Revert");
            await until(
                () => js(`!!document.querySelector('#revert-organization-title')`),
                "Revert confirmation missing",
            );
            await screenshot("ux-revert");
            await click("Cancel");
            assert.equal(
                await js(`document.querySelector('[aria-label="Notes"]').value`),
                "Updated after ingestion",
                "Cancel preserves local edits",
            );
            assert.equal(await js(`window.desktop.getShotThumbnail(${JSON.stringify(ingested.id)})`),replacementThumbnail,'Cancel preserves the local thumbnail');
            await js(
                `(() => { const notes = document.querySelector('[aria-label="Notes"]'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(notes, 'Typing immediately before Revert'); notes.dispatchEvent(new Event('input', { bubbles: true })); })()`,
            );
            await click("Revert");
            await js(`document.querySelector('[aria-label="Confirm revert shot attributes"]').click()`);
            await until(
                () =>
                    js(
                        `!document.querySelector('dialog[open]') && document.querySelector('[aria-label="Notes"]')?.value==='' && document.getElementById('shot-${ingested.id}')?.getAttribute('data-shot-status')==='synced'`,
                    ),
                "Revert did not restore Notes and Synced immediately",
            );
            assert.equal(await js(`window.desktop.getShotThumbnail(${JSON.stringify(ingested.id)})`),committedThumbnail,'Revert restores the Library thumbnail through real IPC');
            await until(()=>js(`document.getElementById('shot-${ingested.id}')?.querySelector('[data-shot-image]')?.src===${JSON.stringify(committedThumbnail)}`),'Reverted thumbnail did not refresh in the card');
            await new Promise((resolve) => setTimeout(resolve, 700));
            assert.equal(
                await js(
                    `window.desktop.getShots().then(collection => collection.shots.find(shot => shot.id === ${JSON.stringify(ingested.id)}).organization.notes)`,
                ),
                "",
                "Debounced Notes save cannot overwrite reverted attributes",
            );
            assert.equal(
                await js(`document.querySelector('[aria-label="Revert pending shot attributes"]').disabled`),
                true,
                "Synced clip has nothing to revert",
            );
            await js(
                `window.desktop.updateOrganization([${JSON.stringify(ingested.id)}],{field:'notes',operation:'set',value:'Updated after ingestion'})`,
            );
            await until(
                () =>
                    js(
                        `document.getElementById('shot-${ingested.id}')?.getAttribute('data-shot-status')==='changes-pending'`,
                    ),
                "Second metadata update did not become pending",
            );
            await click("Commit");
            await until(
                () => js(`document.querySelector('dialog[open]')?.textContent.includes('↻ Update')`),
                "Replacement not labeled",
            );
            assert.equal(await js(`document.querySelector('dialog').textContent.includes('existing Library clip')`), false, 'Update tag provides the replacement context without extra copy');
            await click("Cancel");
            // Existing Library assets must indicate an update even without a local receipt.
            const unprocessed = await js(
                `window.desktop.getShots().then(collection=>collection.shots.find(shot=>shot.id!==${JSON.stringify(ingested.id)}))`,
            );
            assert.equal(unprocessed.ingestion, undefined);
            assert.equal(
                await js(
                    `document.getElementById('shot-${unprocessed.id}').getAttribute('data-shot-status')==='changes-pending'`,
                ),
                false,
                "New clip remains neutral",
            );
            await fs.promises.copyFile(
                join(root, "source", unprocessed.filename),
                join(root, "library", `${unprocessed.id}.source.mp4`),
            );
            await fs.promises.copyFile(
                join(root, "library", `${ingested.id}.thumb.jpg`),
                join(root, "library", `${unprocessed.id}.thumb.jpg`),
            );
            await fs.promises.writeFile(join(root, "library", `${unprocessed.id}.metadata.json`), "{}");
            await click('Refresh Library');
            await until(
                () =>
                    js(
                        `document.getElementById('shot-${unprocessed.id}')?.classList.contains('card-status-pending') && document.getElementById('shot-${unprocessed.id}')?.getAttribute('data-shot-status')==='changes-pending'`,
                    ),
                "Existing clip without receipt was displayed as New",
            );
            await js(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
            await until(() => js(`!document.querySelector('[data-shot-card] > button[aria-pressed="true"]')`), 'Clear selection before all-workspace review');
            await click("Commit");
            await until(
                () => js(`document.querySelectorAll('dialog button[aria-label^="Remove "]').length===2`),
                "Both updates must appear in review",
            );
            assert.equal(
                await js(`document.querySelector('dialog').textContent.includes('New')`),
                false,
                "Update cards agree with review",
            );
            await click("Cancel");
            // Deterministic active progress fixture, with the real Stop IPC and confirmation UI.
            const cardCollection = await js("window.desktop.getShots()");
            shotsOverride = {
                ...cardCollection,
                revision: cardCollection.revision + 1000,
                shots: cardCollection.shots.map((shot, index) => ({
                    ...shot,
                    editable: false,
                    ingestState: index === 0 ? "processing" : "queued",
                    transferPercent: index === 0 ? 42 : undefined,
                    workKind: 'commit',
                })),
            };
            backend.emit("message", {
                type: "shots:changed",
                change: { revision: shotsOverride.revision, vocabularyRevision: shotsOverride.revision },
            });
            await until(() => js(`!!document.querySelector('[data-shot-activity="transfer"]')`), 'Commit activity missing');
            assert.equal(await js(`!!document.querySelector('[data-media-readiness]')`), false, 'Import has no media readiness indicator');
            assert.equal(
                await js(`document.querySelector('[data-shot-status="processing"] [data-shot-progress]').value`),
                42,
                "Transfer progress is shown on its thumbnail",
            );
            assert.equal(await js(`document.querySelector('[data-shot-status="processing"] [data-shot-progress]').dataset.workType`), "commit", "Commit uses the blue progress style");
            assert.equal(await js(`getComputedStyle(document.querySelector('[data-shot-status="processing"] [data-shot-preview]')).filter`), 'grayscale(1)', 'A transfer keeps its locked treatment while reporting progress');
            assert.ok(await js(`(() => {
                const preview = document.querySelector('[data-shot-status="queued"] [data-shot-preview]');
                const style = getComputedStyle(preview);
                const lock = preview.parentElement.querySelector('svg[aria-label="Editing locked"]');
                const icon = lock.getBoundingClientRect(), image = preview.getBoundingClientRect();
                return style.opacity === '0.3' && style.filter === 'grayscale(1)' && getComputedStyle(lock).opacity === '0.6'
                    && icon.width === 48 && icon.height === 48
                    && Math.abs(icon.left + icon.width / 2 - image.left - image.width / 2) < 1
                    && Math.abs(icon.top + icon.height / 2 - image.top - image.height / 2) < 1;
            })()`), 'Locked shots have a dark grayscale thumbnail and a large centered lock');
            assert.equal(await js(`document.querySelector('[data-shot-progress]').getBoundingClientRect().height`), 6, "Thumbnail progress bar is easier to see");
            assert.equal(
                await js(`getComputedStyle(document.querySelector('[data-shot-progress]')).height`),
                "6px",
                "Card progress uses the larger height",
            );
            const pausedExport = await js("window.desktop.controlQueue('sync', true)");
            assert.equal(pausedExport.pausedQueues.sync, true, 'Queue pause crosses the real preload and backend');
            const currentStatus = await js("window.desktop.controlQueue('sync', false)");
            assert.equal(currentStatus.pausedQueues.sync, false, 'Queue resume crosses the real preload and backend');
            statusOverride = { ...currentStatus, revision: currentStatus.revision + 999,
                work: { ...currentStatus.work, workerEnabled: false, paused: false, encoding: false, current: undefined,
                    queued: 0, libraryProcessingCount: 5 } };
            backend.emit('message', { type: 'ingestion:changed', status: statusOverride });
            await until(() => js(`(() => {
                const lane = document.querySelector('[data-work-kind="proxy"]');
                return lane?.textContent === 'Processing5' && !!lane.querySelector('[aria-label="Refresh Processing"]:enabled')
                    && !lane.querySelector('[aria-label="Stop Processing"]');
            })()`), 'Five queued Library shots show an idle Processing control when this Worker is off');
            statusOverride = {
                revision: currentStatus.revision + 1000,
                completed: 1,
                active: true,
                stopping: false,
                position: 1,
                total: 3,
                tasks: { completed: 2, total: 5, percent: 48, proxiesRemaining: 1, transfersRemaining: 2 },
                work: {workerEnabled:true,paused:false,busy:true,encoding:true,queued:1,scratchPath:null,current:{id:ingested.id,kind:'proxy',percent:62}},
                errors: [],
                libraryPath: join(root, "library"),
                current: { id: ingested.id, filename: ingested.filename, phase: "transferring", percent: 42, kind:'commit' },
            };
            backend.emit("message", { type: "ingestion:changed", status: statusOverride });
            await until(
                () =>
                    js(
                        `document.querySelector('[data-ingest-progress]')?.getAttribute('aria-label')==='1 processing job, 0 exports, 2 commits'`,
                    ),
                "Active footer summary missing",
            );
            assert.equal(
                await js(`document.querySelector('footer progress')`),
                null,
                "Footer uses task counts without an aggregate progress bar",
            );
            assert.equal(await js(`document.querySelector('[aria-label="Processing progress"]').getAttribute('aria-valuenow')`),'31','Processing shows half the active Proxy percentage');
            assert.equal(await js(`document.querySelector('[aria-label="Commit progress"]').getAttribute('aria-valuenow')`),'42','Commit bar shows the active clip');
            const commitOnlyStatus = statusOverride;
            for (const [kind, percent] of [['proxy', 100], ['analysis', 0]]) {
                statusOverride = { ...statusOverride, revision: statusOverride.revision + 1,
                    work: { ...statusOverride.work, current: { id: ingested.id, kind, percent } } };
                backend.emit('message', { type: 'ingestion:changed', status: statusOverride });
                await until(() => js(`!!document.querySelector('[aria-label="Processing progress"][aria-valuenow="50"]')`),
                    'The handoff from Proxy to Insights is halfway through the shot');
            }
            statusOverride = { ...statusOverride, revision: statusOverride.revision + 1,
                tasks: { ...statusOverride.tasks, proxiesRemaining: 3 },
                work: { ...statusOverride.work, current: { id: ingested.id, kind: 'analysis', stage: 'Analyzing frames', percent: 40 } } };
            backend.emit('message', { type: 'ingestion:changed', status: statusOverride });
            await until(() => js(`!!document.querySelector('[aria-label="Processing progress"][aria-valuenow="70"]')`),
                'Insights at 40% puts the shot at 70%');
            assert.deepEqual(await js(`Array.from(document.querySelectorAll('[data-work-kind="proxy"] div > span'), s => s.textContent)`),
                ['Processing', '3'], 'The queue heading shows its name and total during Analysis');
            statusOverride = { ...commitOnlyStatus, revision: statusOverride.revision + 1, exportCurrent:{...statusOverride.current,id:'e'.repeat(64),kind:'sync',percent:73}, tasks: { ...commitOnlyStatus.tasks, syncsRemaining: 2, sync: { completed: 1, total: 3, percent: 47 } } };
            backend.emit('message', { type: 'ingestion:changed', status: statusOverride });
            await until(()=>js(`document.querySelector('[data-work-progress]')?.getAttribute('aria-label')==='1 processing job, 2 exports, 2 commits' && document.querySelector('[aria-label="Export progress"]')?.getAttribute('aria-valuenow')==='73'`),'Export progress coexists with proxy/Commit counts');
            assert.deepEqual(await js(`Array.from(document.querySelectorAll('[data-work-kind] [role="progressbar"]'), bar => bar.getAttribute('aria-label'))`),
                ['Processing progress', 'Export progress', 'Commit progress'], 'Footer queue order');
            assert.equal(await js(`document.querySelector('[aria-label="Commit progress"]').getAttribute('aria-valuenow')`),'42','Commit and Export report separate simultaneous percentages');
            assert.equal(await js(`document.querySelector('[aria-label="Processing progress"]').getAttribute('aria-valuenow')`),'31','Encoding remains independent of both transfers');
            statusOverride = { ...statusOverride, revision: statusOverride.revision + 1, tasks: { ...statusOverride.tasks, proxiesRemaining: 0, transfersRemaining: 0 } };
            backend.emit('message', { type: 'ingestion:changed', status: statusOverride });
            await until(()=>js(`document.querySelector('[data-work-progress]')?.getAttribute('aria-label')==='0 processing jobs, 2 exports, 0 commits'`),'Export-only work stays visible');
            statusOverride = { ...commitOnlyStatus, revision: statusOverride.revision + 1 };
            backend.emit('message', { type: 'ingestion:changed', status: statusOverride });
            await until(()=>js(`document.querySelector('[data-work-kind="commit"]')?.getAttribute('data-active')==='true' && document.querySelector('[aria-label="Commit progress"]')?.getAttribute('aria-valuenow')==='42' && document.querySelector('[data-work-progress]')?.getAttribute('aria-label')==='1 processing job, 0 exports, 2 commits'`),'Commit progress stays independent after Export work finishes');
            const sharedQueueReads=ingestReads;
            await click('Library');
            await until(()=>js(`document.querySelector('[data-work-progress]')?.getAttribute('aria-label')==='1 processing job, 0 exports, 2 commits' && document.querySelector('[aria-label="Processing progress"]')?.getAttribute('aria-valuenow')==='31'`),'Library keeps shared queue progress');
            await click('Import');
            await until(()=>js(`document.querySelector('[aria-label="Commit progress"]')?.getAttribute('aria-valuenow')==='42'`),'Import keeps shared transfer progress');
            assert.equal(ingestReads,sharedQueueReads,'Switching tabs never reloads queue status');
            const originalQueuedShots = shotsOverride.shots;
            shotsOverride = { ...shotsOverride, revision: shotsOverride.revision + 1, shots: [...originalQueuedShots, {
                ...cardCollection.shots[0], id: 'f'.repeat(64), filename: 'Append candidate.mp4',
                editable: true, available: true, hasThumbnail: true, thumbnailStatus: 'ready', ingestState: undefined,
                organization: { ...cardCollection.shots[0].organization },
            }] };
            backend.emit("message", { type: "shots:changed", change: { revision: shotsOverride.revision, vocabularyRevision: shotsOverride.revision } });
            await until(() => js(`Array.from(document.querySelectorAll('footer button')).some(button=>button.textContent==='Commit'&&!button.disabled)`), 'Commit stays enabled for new candidates during an active transfer');
            shotsOverride = { ...shotsOverride, revision: shotsOverride.revision + 1, shots: originalQueuedShots };
            backend.emit("message", { type: "shots:changed", change: { revision: shotsOverride.revision, vocabularyRevision: shotsOverride.revision } });
            await until(() => js(`Array.from(document.querySelectorAll('footer button')).some(button=>button.textContent==='Commit'&&button.disabled)`), 'Commit disables when only queued clips remain');
            const activeReads = ingestReads;
            backend.emit("message", {
                type: "ingestion:changed",
                status: {
                    ...statusOverride,
                    revision: currentStatus.revision,
                    current: { ...statusOverride.current, percent: 1 },
                },
            });
            await new Promise((resolve) => setTimeout(resolve, 1200));
            assert.equal(ingestReads, activeReads, "Progress notifications do not poll ingestion status");
            assert.equal(
                await js(`document.querySelector('[data-ingest-progress]').getAttribute('aria-label')`),
                "1 processing job, 0 exports, 2 commits",
                "Stale snapshots cannot regress the sync summary",
            );
            const checkProgressLayout = async (label) => {
                const metrics = await js(`(() => {
                    const footer = document.querySelector('footer').getBoundingClientRect();
                    const panel = document.querySelector('[data-ingest-progress]').getBoundingClientRect();
                    const actions = Array.from(document.querySelectorAll('footer button')).find(button=>button.textContent==='Commit').getBoundingClientRect();
                    return { offset: Math.abs((panel.left + panel.right) / 2 - (footer.left + footer.right) / 2), height: footer.height, panelRight: panel.right, actionsLeft: actions.left };
                })()`);
                assert.ok(metrics.offset < 2, `${label}: progress is centered in the window`);
                assert.ok(metrics.height <= 56, `${label}: summary keeps the footer compact`);
                assert.ok(metrics.panelRight < metrics.actionsLeft, `${label}: progress does not overlap controls`);
            };
            await checkProgressLayout("wide");
            await screenshot("ingest-progress-wide");
            window.setSize(1100, 800);
            await until(() => js("window.innerWidth === 1100"), "Narrow layout did not settle");
            await checkProgressLayout("narrow");
            await screenshot("ingest-progress-narrow");
            assert.ok(await js(`!!document.querySelector('header [aria-label="Refresh Library"]:enabled') && !document.querySelector('header').querySelector('[aria-label^="Stop"]')`),
                'Toolbar offers only Library refresh during queue work');
            await click('Stop Commits');
            await until(()=>js(`!!document.querySelector('[data-work-kind="commit"] [aria-label="Resume Commits"]:enabled')
                && !!document.querySelector('[data-work-kind="proxy"] [aria-label="Stop Processing"]')
                && !document.querySelector('dialog[open]')`),'Commit Stop acts on its own queue without a confirmation');
            assert.equal(await js(`document.querySelector('[data-work-progress]').getAttribute('aria-label')`),
                '1 processing job, 0 exports, 2 commits','Pausing retains the pending count');
            const beforeManualRefresh = catalogueRefreshes;
            await click('Refresh Library');
            await until(()=>catalogueRefreshes > beforeManualRefresh,'Toolbar refresh checks the catalogue from Import');
            await until(()=>js(`document.querySelector('header [aria-label="Refresh Library"]')?.disabled===false`),'Refresh did not finish');
            assert.ok(await js(`!!document.querySelector('[aria-label="Resume Commits"]')`),'Library refresh preserves the paused lane');
            await click('Resume Commits');
            await until(()=>js(`!!document.querySelector('[aria-label="Stop Commits"]')`),'Resume reactivates the Commit lane');
            shotsOverride = undefined;
            statusOverride = undefined;
            // Clear Cache keeps the configured Library and never touches its assets or sources.
            const libraryBeforeClear = fs.readdirSync(join(root, "library"));
            const proxyDirectory = join(root, "profile", "Shot Manager Cache", "proxies");
            const retainedProxy = join(proxyDirectory, "f".repeat(64) + ".proxy.mov");
            fs.writeFileSync(retainedProxy, "synthetic cached proxy");
            assert.ok(
                fs.existsSync(join(root, "profile", "Shot Manager Cache", "metadata.json")),
                "Local metadata is in the managed Cache",
            );
            assert.ok(
                !fs.existsSync(join(root, "profile", "organization.json")),
                "No new draft metadata is hidden in app data",
            );
            await openConfiguration();
            await click("Clear Cache");
            await until(
                () => js(`!!document.querySelector('[aria-label="Confirm clear cache"]')`),
                "Clear Cache confirmation missing",
            );
            await js(`document.querySelector('[aria-label="Delete proxies"]').click()`);
            await js(`document.querySelector('[aria-label="Delete library catalogue"]').click()`);
            const beforeSelectiveClear = rendererLoads;
            const beforeStartupRefresh = catalogueRefreshes;
            holdCatalogueRefresh = true;
            await js(`document.querySelector('[aria-label="Confirm clear cache"]').click()`);
            await until(() => js(`!!document.querySelector('#configuration-title') && !document.querySelector('#clear-cache-title') && document.querySelector('[aria-label="Save configuration"]')?.disabled===false`), 'Clear Cache keeps Configuration open');
            await click('Cancel');
            await until(() => rendererLoads > beforeSelectiveClear, "Selective Clear Cache did not reload the renderer");
            await until(
                () =>
                    js(
                        `!document.querySelector('dialog[open]') && window.desktop.getConfiguration().then(value=>value.libraryPath===${JSON.stringify(join(root, "library"))})`,
                    ),
                "Clear Cache did not restore workspace",
            );
            await until(() => releaseCatalogueRefresh, "Startup did not refresh the Library from Import");
            const cachedLibrary = await js('window.desktop.getLibrary()');
            assert.ok(cachedLibrary.shots.some(shot => shot.proxyState === 'ready' && ['none','filled'].includes(shot.mediaReadiness.state)));
            await click('Library');
            await until(() => js(`document.querySelector('section[aria-label="Shot cards"] h2')?.textContent==='Refreshing Library…' && !document.querySelector('[data-shot-card]')`), 'Startup should hide unchecked cached cards');
            releaseCatalogueRefresh();
            await until(() => js(`!!document.querySelector('[data-media-readiness="filled"][data-proxy-location="library"]')`), 'Startup Library scan should show verified readiness');
            await click('Import');
            await click('Library');
            await until(() => js(`!!document.querySelector('[data-media-readiness="filled"][data-proxy-location="library"]')`), 'Tab switch should reuse the verified catalogue');
            assert.equal(catalogueRefreshes, beforeStartupRefresh + 1, 'Tab switches should not request another catalogue refresh');
            await click('Import');
            assert.equal(
                fs.readFileSync(retainedProxy, "utf8"),
                "synthetic cached proxy",
                "Unchecking proxies preserves cached proxies",
            );
            assert.deepEqual(
                fs.readdirSync(join(root, "library")),
                libraryBeforeClear,
                "Clear Cache preserves Library assets",
            );
            assert.equal(fs.readdirSync(join(root, "source")).length, 2, "Clear Cache preserves original clips");
            await openConfiguration();
            await click("Clear Cache");
            await until(
                () => js(`!!document.querySelector('[aria-label="Confirm clear cache"]')`),
                "Second Clear Cache confirmation missing",
            );
            const beforeFullClear = rendererLoads;
            await js(`document.querySelector('[aria-label="Confirm clear cache"]').click()`);
            await until(() => js(`!!document.querySelector('#configuration-title') && !document.querySelector('#clear-cache-title') && document.querySelector('[aria-label="Save configuration"]')?.disabled===false`), 'Clear Cache keeps Configuration open');
            await click('Cancel');
            await until(() => rendererLoads > beforeFullClear, "Full Clear Cache did not reload the renderer");
            await until(() => js(`!document.querySelector('dialog[open]')`), "Second Clear Cache did not finish");
            assert.ok(!fs.existsSync(retainedProxy), "Default Clear Cache deletes proxies");
            assert.deepEqual(fs.readdirSync(join(root, "library")), libraryBeforeClear);
            await until(
                () => js(`window.desktop.getShots().then(value=>value.scans.every(scan=>scan.state==='complete'))`),
                "Restored sources did not finish scanning after Clear Cache",
            );
            await js(`window.desktop.getShots().then(value=>window.desktop.ejectClips(value.shots.map(shot=>shot.id)))`);
            await openConfiguration();
            await click("Clear Cache");
            await until(() => js(`!!document.querySelector('[aria-label="Confirm clear cache"]')`), "Empty-workspace Clear Cache confirmation missing");
            await screenshot("ux-cache");
            const beforeEmptyClear = rendererLoads;
            await js(`document.querySelector('[aria-label="Confirm clear cache"]').click()`);
            await until(() => js(`!!document.querySelector('#configuration-title') && !document.querySelector('#clear-cache-title') && document.querySelector('[aria-label="Save configuration"]')?.disabled===false`), 'Clear Cache keeps Configuration open');
            await click('Cancel');
            await until(() => rendererLoads > beforeEmptyClear, "Empty-workspace Clear Cache did not reload the renderer");
            await until(() => js(`!document.querySelector('dialog[open]') && !!document.querySelector('[data-application-level="ready"]')`), "Empty-workspace Clear Cache did not finish");
            await js("window.desktop.chooseClips()");
            await until(
                () => js(`document.querySelectorAll('[data-shot-status]').length===2 && window.desktop.getShots().then(value=>value.scans.every(scan=>scan.state==='complete'))`),
                "Re-added source stayed Queued after removing sources and clearing Cache",
            );
            const ejectShot = await js(`window.desktop.getShots().then(value=>value.shots[0])`);
            assert.equal(await js(`document.querySelectorAll('[data-shot-card] button[aria-label^="Eject "], [data-shot-card] button[aria-label^="Stop "]').length`),0,'Thumbnail actions are inspection only');
            await js(`document.getElementById('shot-${ejectShot.id}').click()`);
            await until(()=>js(`!!document.querySelector('#clip-inspector button[aria-label="Eject selected shot"]:not(:disabled)')`),'Inspector Eject is ready');
            await js(`document.querySelector('#clip-inspector button[aria-label="Eject selected shot"]').click()`);
            await until(()=>js(`!!document.querySelector('#eject-title')`),'Inspector Eject confirmation missing');
            assert.equal(await js(`document.querySelectorAll('[data-shot-card]').length`),2,'Card remains before Eject confirmation');
            await js(`document.querySelector('button[aria-label="Confirm eject shots"]').click()`);
            await until(() => js(`document.querySelectorAll('[data-shot-card]').length===1`), 'Inspector Eject did not remove one clip');
            assert.equal(fs.readdirSync(join(root,'source')).length,2,'Eject preserves original media');
            assert.deepEqual(fs.readdirSync(join(root,'library')),libraryBeforeClear,'Eject preserves Library assets');
            const draftsAfterEject=JSON.parse(fs.readFileSync(join(root,'profile','Shot Manager Cache','metadata.json'),'utf8'));
            assert.ok(Object.values(draftsAfterEject.drafts).some(record=>record.clip?.path===ejectShot.filePath),'Eject preserves cached metadata');
            // Cache clearing must restore exact workspace membership, not rescan ejected siblings.
            const loadsBeforeEjectedClear=rendererLoads;
            await openConfiguration(); await click("Clear Cache");
            await until(()=>js(`!!document.querySelector('[aria-label="Confirm clear cache"]')`),'Eject Cache confirmation missing');
            await js(`document.querySelector('[aria-label="Delete metadata"]').click()`);
            await js(`document.querySelector('[aria-label="Confirm clear cache"]').click()`);
            await until(() => js(`!!document.querySelector('#configuration-title') && !document.querySelector('#clear-cache-title') && document.querySelector('[aria-label="Save configuration"]')?.disabled===false`), 'Clear Cache keeps Configuration open after Eject');
            await click('Save configuration');
            await until(()=>rendererLoads>loadsBeforeEjectedClear,'Cache clear after Eject did not reload');
            await until(()=>js(`document.querySelectorAll('[data-shot-card]').length===1`),'Cache clear reintroduced an ejected clip');
            await js(`window.desktop.chooseClips()`);
            await until(()=>js(`document.querySelectorAll('[data-shot-card]').length===2`),'Explicit re-add did not restore the ejected clip');
            const selectedButtons = await js(`Array.from(document.querySelectorAll('[data-shot-card] > button[aria-label^="Inspect "]')).map(button=>button.id)`);
            await js(`document.getElementById(${JSON.stringify(selectedButtons[0])}).click()`);
            await js(`document.getElementById(${JSON.stringify(selectedButtons[1])}).dispatchEvent(new MouseEvent('click',{bubbles:true,metaKey:true}))`);
            await until(()=>js(`!!document.querySelector('button[aria-label="Eject selected shots"]:not(:disabled)')`),'Bulk Eject action missing');
            await js(`document.querySelector('button[aria-label="Eject selected shots"]').click()`);
            await until(()=>js(`!!document.querySelector('#eject-title')`),'Bulk Eject confirmation missing');
            await js(`document.querySelector('button[aria-label="Confirm eject shots"]').click()`);
            await until(()=>js(`document.querySelectorAll('[data-shot-card]').length===0`),'Bulk Eject did not clear selected cards');
            // Delete uses real IPC/backend operations against this temporary Library only.
            // Repair the deliberately malformed second JSON used earlier, giving
            // the deletion check two valid, independently selected Library rows.
            const deleteFixture=JSON.parse(fs.readFileSync(join(root,'library',`${publishedId}.metadata.json`),'utf8'));
            fs.writeFileSync(join(root,'library',`${unprocessed.id}.metadata.json`),JSON.stringify({...deleteFixture,
                id:unprocessed.id,fingerprint:unprocessed.fingerprint,originalFilename:unprocessed.filename,bytes:unprocessed.bytes,metadata:unprocessed.metadata}));
            fs.copyFileSync(join(root,'library',`${publishedId}.proxy.mov`),join(root,'library',`${unprocessed.id}.proxy.mov`));
            await click('Library');
            await js('window.desktop.refreshCatalogue()');
            await until(()=>js(`document.querySelectorAll('[data-shot-card]').length===2`),'Library clips available for Delete');
            const deleteIds=await js(`window.desktop.getLibrary().then(value=>value.shots.map(shot=>shot.id))`);
            const originalCount=fs.readdirSync(join(root,'source')).length;
            await js(`document.getElementById('shot-${deleteIds[0]}').click()`);
            await until(()=>js(`!!document.querySelector('#clip-inspector button[aria-label="Delete"]:not(:disabled)')`),'Delete action is ready');
            await click('Delete');
            await until(()=>js(`!!document.querySelector('#delete-title') && !!document.querySelector('[aria-label="Confirm delete shots"]:not(:disabled)')`),'Delete confirmation reviews selected clip');
            assert.equal(await js(`document.querySelector('[aria-label="Affected shots"]').children.length`),1,'Delete lists the selected clip');
            await click('Cancel');
            assert.ok(fs.existsSync(join(root,'library',`${deleteIds[0]}.metadata.json`)),'Cancelling Delete keeps Library files');
            await js(`document.getElementById('shot-${deleteIds[1]}').dispatchEvent(new MouseEvent('click',{bubbles:true,metaKey:true}))`);
            await until(()=>js(`!!document.querySelector('.multi-clip-inspector button[aria-label="Delete"]:not(:disabled)')`),'Multi-selection Delete is ready');
            await click('Delete');
            await until(()=>js(`!!document.querySelector('[aria-label="Confirm delete shots"]:not(:disabled)')`),'Bulk Delete confirmation ready');
            assert.equal(await js(`document.querySelector('[aria-label="Affected shots"]').children.length`),deleteIds.length,'Delete lists every selected clip');
            assert.equal(await js(`Array.from(document.querySelectorAll('[data-delete-included] span')).every(tag=>tag.textContent==='Delete'&&tag.classList.contains('text-red-300'))`),true,'Delete rows have red action tags');
            await js(`Array.from(document.querySelectorAll('[data-delete-included] button')).forEach(button=>button.click())`);
            assert.equal(await js(`document.querySelector('[aria-label="Confirm delete shots"]').disabled`),true,'Excluding every row disables Delete');
            assert.equal(await js(`document.querySelectorAll('[data-delete-included="false"]').length`),2,'Excluded rows stay visible');
            await js(`document.querySelector('[aria-label="Affected shots"] button').click()`);
            assert.equal(await js(`document.querySelector('[aria-label="Confirm delete shots"]').disabled`),false,'Restoring a row enables Delete');
            const deletedFirst=await js(`document.querySelector('[data-delete-included="true"] p').textContent`);
            await js(`document.querySelector('[aria-label="Confirm delete shots"]').click()`);
            await until(()=>js(`document.querySelectorAll('dialog[open]').length===2 && !!document.querySelector('#delete-final-title')`),'Final confirmation opens over Delete review');
            assert.ok(deleteIds.every(id=>fs.existsSync(join(root,'library',`${id}.metadata.json`))),'First confirmation leaves files intact');
            await js(`document.querySelector('#delete-final-title').closest('dialog').querySelector('button').click()`);
            await until(()=>js(`document.querySelectorAll('dialog[open]').length===1 && document.querySelector('[data-delete-included="true"] p')?.textContent===${JSON.stringify(deletedFirst)}`),'Final Cancel preserves reviewed exclusions');
            await js(`document.querySelector('[aria-label="Confirm delete shots"]').click()`);
            const confirmFinalDelete = async () => {
                await until(()=>js(`!!document.querySelector('dialog[open] #delete-final-title')`),'Final Delete confirmation is ready');
                await js(`[...document.querySelector('#delete-final-title').closest('dialog').querySelectorAll('button')].find(button=>button.textContent.trim()==='Yes, I Understand').click()`);
            };
            await confirmFinalDelete();
            await until(()=>js(`!document.querySelector('dialog[open]') && document.querySelectorAll('[data-shot-card]').length===1`),'Delete submits only included clips');
            const kept=await js(`window.desktop.getLibrary().then(value=>value.shots[0])`);
            assert.notEqual(kept.filename,deletedFirst);
            assert.ok(fs.existsSync(join(root,'library',kept.relativePath)),'Excluded clip retains Library files');
            assert.ok(Object.keys(JSON.parse(fs.readFileSync(join(root,'profile','Shot Manager Cache','metadata.json'),'utf8')).drafts).some(key=>key.endsWith(kept.id)),'Excluded clip retains local metadata');
            await click('Delete');
            await until(()=>js(`!!document.querySelector('[aria-label="Confirm delete shots"]:not(:disabled)')`),'Remaining clip can be reviewed again');
            await js(`document.querySelector('[aria-label="Confirm delete shots"]').click()`);
            await confirmFinalDelete();
            await until(()=>js(`!document.querySelector('dialog[open]') && document.querySelectorAll('[data-shot-card]').length===0`),'Confirmed Delete removes Library cards');
            for(const id of deleteIds) assert.ok(!fs.readdirSync(join(root,'library')).some(name=>name.startsWith(id+'.')),'Delete removes associated Library assets');
            const remainingDrafts=JSON.parse(fs.readFileSync(join(root,'profile','Shot Manager Cache','metadata.json'),'utf8')).drafts;
            assert.ok(deleteIds.every(id=>Object.keys(remainingDrafts).some(key=>key.endsWith(id))),'Delete preserves selected local records');
            assert.ok(deleteIds.every(id=>{
                const key=Object.keys(remainingDrafts).find(value=>value.endsWith(id));
                const record=remainingDrafts[key];
                return record.libraryBaseline===undefined && record.ingestion===undefined;
            }),'Delete clears selected remote references');
            assert.equal(fs.readdirSync(join(root,'source')).length,originalCount,'Delete preserves original source files');
            await openConfiguration();
            await click('Clear Cache');
            await click('Confirm clear cache');
            await until(() => js(`!!document.querySelector('#configuration-title') && !document.querySelector('#clear-cache-title') && document.querySelector('[aria-label="Save configuration"]')?.disabled===false`), 'Cache cleared before location change');
            assert.equal((await js('window.desktop.refreshCatalogue()')).libraryPath, null, 'Library polling is suspended while Configuration remains open');
            await click('Clear Library location');
            await click('Save configuration');
            await until(() => js(`!document.querySelector('dialog[open]') && document.querySelector('[aria-label="Library location"]')?.textContent.trim()==='Library Not Configured'`), 'Save applies cleared Library');
            assert.equal((await js('window.desktop.getLibrary()')).libraryPath, null);
            backend.emit('message', { type: 'diagnostic', operation: 'Processing', message: 'Synthetic diagnostic', shot: 'example.mov' });
            backend.emit('message', { type: 'diagnostic', operation: 'Processing', message: 'Synthetic diagnostic', shot: 'example.mov' });
            for (let attempt = 0; attempt < 2; attempt++) {
                await click('Session diagnostics');
                await until(() => window.getChildWindows().length === 1, 'Diagnostics opened');
                const viewer = window.getChildWindows()[0];
                await until(() => viewer?.webContents.executeJavaScript(`document.querySelector('main')?.innerText.includes('Synthetic diagnostic')`), 'Floating log retains session errors');
                const entry = await viewer.webContents.executeJavaScript(`window.desktop.getDiagnostics().then(entries => entries.find(entry => entry.message === 'Synthetic diagnostic'))`);
                assert.equal(await viewer.webContents.executeJavaScript(`getComputedStyle(document.querySelector('li p')).userSelect`), 'text');
                assert.equal(entry.count, 2);
                assert.equal(entry.shot, 'example.mov');
                if (attempt === 1) {
                    const evaluate = code => viewer.webContents.executeJavaScript(code);
                    await evaluate(`Object.defineProperty(navigator, 'clipboard', {value:{writeText:async text=>{window.testClipboard=text}}});
                        Array.from(document.querySelectorAll('button')).find(button=>button.textContent==='Copy to clipboard').click()`);
                    await until(() => evaluate(`window.testClipboard?.includes('Processing · example.mov ×2') && window.testClipboard.includes('Synthetic diagnostic')`), 'Copies complete session diagnostics');
                    await evaluate(`Array.from(document.querySelectorAll('button')).find(button=>button.textContent==='Clear').click()`);
                    await until(() => evaluate(`document.querySelector('main')?.innerText.includes('No errors this session.') && Array.from(document.querySelectorAll('header button')).every(button=>button.disabled)`), 'Clear empties the session log');
                    await until(() => js(`document.querySelector('[aria-label="Session diagnostics"]')?.classList.contains('text-zinc-400')`), 'Clear resets the footer indicator');
                    backend.emit('message', { type: 'diagnostic', operation: 'Processing', message: 'New diagnostic after clear' });
                    await until(() => evaluate(`document.querySelector('main')?.innerText.includes('New diagnostic after clear') && !document.querySelector('main').innerText.includes('Synthetic diagnostic')`), 'Log continues after clearing');
                }
                viewer.close();
                await until(() => window.getChildWindows().length === 0, 'Diagnostics closed independently');
            }
            await fs.promises.writeFile(join(root, "validated"), "passed");
            clearTimeout(timer);
            console.log(
                "PASS: Resolve export, Library editing and deletion, independent filters, startup catalogue refresh, Import retirement, Cache, notifications, and independent queue controls.",
            );
            app.quit();
        } catch (error) {
            releaseLibraryThumbnail?.();
            releaseCatalogueRefresh?.();
            console.error(error);
            clearTimeout(timer);
            backend?.kill();
            app.exit(1);
        }
    });
}
