// Run shipped code/assets with an isolated profile and dummy footage only.
const fs = require('node:fs');
const { join, resolve } = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const version = require('../package.json').version;
const testSpeech = process.env.SHOT_MANAGER_TEST_WHISPER === '1';
// Full-model coverage runs Analysis twice, including a cold Worker restart between passes.
const checkTimeout = testSpeech ? 20 * 60_000 : 55_000;
if (!process.versions.electron) {
    const root = fs.realpathSync(fs.mkdtempSync(join(require('node:os').tmpdir(), 'shot-manager-package-check-')));
    const bundle = resolve(process.argv[2] || `release/${process.arch === 'arm64' ? 'mac-arm64' : 'mac'}/Shot Manager.app`);
    try {
        for (const name of ['existing-profile','library','source','export']) fs.mkdirSync(join(root,name));
        // An existing installation can reuse its profile through a directory symlink.
        fs.symlinkSync('existing-profile', join(root, 'profile'));
        if (!testSpeech) fs.writeFileSync(join(root,'profile','configuration.json'),
            JSON.stringify({version:1,libraryPath:null,workerMode:true}));
        const audio = join(root,'speech.aiff');
        if (testSpeech) {
            execFileSync('/usr/bin/say',['-v','Samantha','-o',audio,'The blue camera records a clear picture.']);
            fs.symlinkSync(process.env.SHOT_MANAGER_WHISPER_MODEL,join(root,'fixture-model.bin'));
        }
        // The left channel has speech and an early chime. Only the discarded safety channel rings at six seconds.
        const stereo = '[1:a]aresample=44100,adelay=2000:all=1,apad,atrim=duration=8[speech];' +
            '[2:a]aresample=44100,pan=mono|c0=c0,asplit=2[bell][safety];' +
            '[bell]adelay=200:all=1[first];[speech][first]amix=inputs=2:normalize=0[left];' +
            '[safety]adelay=6000:all=1,apad,atrim=duration=8[right];[left][right]join=inputs=2:channel_layout=stereo[audio]';
        execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c=blue:s=160x90:r=24',
            ...(testSpeech ? ['-i',audio,'-i','/System/Library/Sounds/Glass.aiff','-filter_complex',stereo,
                '-map','0:v:0','-map','[audio]','-c:a','alac','-vf',"select='lt(t,1)+gte(t,1)*mod(n,2)'",'-fps_mode','passthrough','-bf','0'] : []),
            '-t',testSpeech ? '8' : '0.3','-c:v','libx264','-pix_fmt','yuv420p',join(root,'source','sample.mp4')]);
        const env={...process.env,SHOT_MANAGER_PACKAGE_CHECK_ROOT:root,SHOT_MANAGER_PACKAGE_CHECK_BUNDLE:bundle,...require('./worker-fixture.cjs').workerEnv(root, '/usr/bin:/bin:/usr/sbin:/sbin')};
        delete env.SHOT_MANAGER_WHISPER_MODEL;
        delete env.ELECTRON_RUN_AS_NODE; env.ELECTRON_RENDERER_URL='about:blank';
        const result=spawnSync(require('electron'),[__filename],{env,stdio:'inherit',timeout:checkTimeout + 5000});
        if(result.error)console.error(result.error);
        if(result.status!==0 || !fs.existsSync(join(root,'validated')))process.exitCode=1;
    } finally { fs.rmSync(root,{recursive:true,force:true}); }
} else {
    const assert=require('node:assert/strict');
    const electron=require('electron'),{app}=electron;
    const root=process.env.SHOT_MANAGER_PACKAGE_CHECK_ROOT;
    if(!root)throw new Error('Missing isolated test profile');
    const resources=join(process.env.SHOT_MANAGER_PACKAGE_CHECK_BUNDLE,'Contents','Resources');
    const archive=join(resources,'app.asar');
    app.setPath('userData',join(root,'profile'));
    app.getAppPath=()=>archive;
    Object.defineProperty(app,'isPackaged',{value:true});
    Object.defineProperty(process,'resourcesPath',{value:resources});
    const userResources = join(root, 'profile', 'Resources');
    let window, backend, openedFolder, openedUrl;
    const originalLoad=require('node:module')._load;
    const fork=electron.utilityProcess.fork.bind(electron.utilityProcess);
    const wrapped={...electron,
        BrowserWindow:class extends electron.BrowserWindow {
            constructor(options){super({...options,show:false,webPreferences:{...options.webPreferences,backgroundThrottling:false}});window=this;}
        },
        utilityProcess:{...electron.utilityProcess,fork(path,args,options){
            assert.ok(options.env.PATH.split(':').includes('/opt/homebrew/bin'));
            assert.equal(options.env.SHOT_MANAGER_LUT_DIRECTORY,join(userResources,'LUT'));
            assert.equal(options.env.SHOT_MANAGER_WHISPER_MODEL,join(userResources,'Whisper','ggml-small.en.bin'));
            assert.equal(options.env.SHOT_MANAGER_OLLAMA_MODELS,join(userResources,'Ollama'));
            backend=fork(path,args,options);return backend;
        }},
        shell:{...electron.shell,openExternal:async url=>{openedUrl=url;},openPath:async folder=>{openedFolder=folder;return '';}},
        dialog:{...electron.dialog,showOpenDialog:async(_window,options)=>({canceled:false,filePaths:[join(root,options.title==='Set Library Location'?'library':options.title==='Choose Export Destination'?'export':'source')]})},
    };
    require('node:module')._load=function(request,parent,isMain){return request==='electron'?wrapped:originalLoad.call(this,request,parent,isMain);};
    const timer=setTimeout(()=>{console.error('Packaged launch timed out');backend?.kill();app.exit(1);},checkTimeout);
    require(join(archive,'out/main/index.cjs'));
    app.whenReady().then(async()=>{
        const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
        const until = async (test, label) => {
            const deadline = Date.now() + (testSpeech ? 10 * 60_000 : 20_000);
            while (Date.now() < deadline) {
                if (await test()) return;
                await sleep(testSpeech ? 100 : 20);
            }
            throw new Error(label);
        };
        const js=code=>window.webContents.executeJavaScript(code,true).catch(error=>{console.error('Failed renderer check:',code);throw error;});
        try {
            const plist = join(resources, '..', 'Info.plist');
            const iconName = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIconFile', plist], { encoding: 'utf8' }).trim();
            assert.deepEqual(fs.readFileSync(join(resources, iconName)), fs.readFileSync(join(__dirname, '../resources/icon/AppIcon.icns')),
                'The packaged app uses the Film application icon');
            const manifest = JSON.parse(fs.readFileSync(join(archive, 'package.json'), 'utf8'));
            const workerTest = manifest.productName === 'Shot Manager Worker Test';
            const bundleName = workerTest ? manifest.productName : 'Shot Manager';
            assert.equal(execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', plist], { encoding: 'utf8' }).trim(), workerTest ? 'org.shotmanager.worker-test' : 'org.shotmanager.desktop');
            for (const key of ['CFBundleName', 'CFBundleDisplayName']) {
                assert.equal(execFileSync('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, plist], { encoding: 'utf8' }).trim(), bundleName);
            }
            assert.equal(app.getName(), 'Shot Manager');
            assert.equal(app.getPath('userData'), join(root, 'profile'));
            assert.equal(JSON.parse(fs.readFileSync(join(archive,'package.json'),'utf8')).version,version);
            assert.equal(JSON.parse(fs.readFileSync(join(archive,'package.json'),'utf8')).name,'shot-manager','Packaged manifest uses the Shot Manager package name');
            assert.equal(fs.readFileSync(join(archive, 'LICENSE'), 'utf8'), fs.readFileSync(join(__dirname, '..', 'LICENSE'), 'utf8'));
            await until(()=>window&&!window.webContents.isLoadingMainFrame(),'Renderer did not load');
            assert.equal(require('node:url').fileURLToPath(window.webContents.getURL()), join(archive,'out/renderer/index.html'), 'Packaged app uses its own renderer');
            await until(()=>js(`!!window.desktop && window.desktop.getBackendStatus().then(s=>s.state==='connected')`),'Bundled backend did not start');
            if (!testSpeech) await until(() => js('window.desktop.getConfiguration().then(c => c.workerMode === false)'),
                'A failed startup check persists Worker Mode off');
            assert.equal(app.commandLine.hasSwitch('disable-audio-input'), true);
            assert.equal(await js(`navigator.permissions.query({name:'microphone'}).then(permission => permission.state)`), 'denied');
            const appMenu = electron.Menu.getApplicationMenu().getMenuItemById('advanced').submenu;
            assert.equal(appMenu.getMenuItemById('reprocess-shots').label, 'Rebuild Shot Outputs');
            appMenu.items.find(item => item.label === 'Open Resources Folder').click();
            await until(() => openedFolder === userResources, 'Resources menu did not open the profile Resources folder');
            assert.deepEqual(fs.readdirSync(join(userResources, 'LUT')), []);
            assert.equal(fs.existsSync(join(userResources,'install-small-en.command')),false);
            assert.equal(fs.existsSync(join(archive,'resources','install-small-en.command')),false);
            assert.equal(fs.existsSync(join(archive,'resources','Whisper','ggml-small.en.bin')),false);
            assert.equal(fs.existsSync(join(archive,'resources','Ollama')),false);
            assert.equal((await js('window.desktop.getConfiguration()')).libraryPath,null,'Never load real configuration');
            await until(()=>js(`document.querySelector('section[aria-label="Shot cards"] h2')?.textContent==='Library Not Configured'`),'Import must use the unconfigured Library wording');
            await js(`Array.from(document.querySelectorAll('header button')).find(button=>button.textContent==='Library').click()`);
            await until(()=>js(`document.querySelector('section[aria-label="Shot cards"] h2')?.textContent==='Library Not Configured'`),'Library must show its unconfigured placeholder');
            assert.equal(await js(`!!document.querySelector('section[aria-label="Shot cards"] [aria-label="Add shots"]')`),false,'Library placeholder has no add button');
            await js(`(async()=>{const choice=await window.desktop.chooseLibrary();await window.desktop.saveConfigurationLocations({library:choice.token});})()`);
            await until(()=>js(`!!document.querySelector('[data-application-level="ready"]')`),'Ready status missing');
            assert.equal(await js(`document.title==='Shot Manager' && document.querySelector('header h1')?.textContent==='Shot Manager'`), true);
            await js('window.desktop.refreshCatalogue()');
            await until(()=>js(`document.querySelector('section[aria-label="Shot cards"] h2')?.textContent==='Library Empty'`),'Configured empty Library must show its empty placeholder');
            assert.equal(await js(`!!document.querySelector('section[aria-label="Shot cards"] [aria-label="Add shots"]')`),false,'Empty Library has no add button');
            await js(`Array.from(document.querySelectorAll('header button')).find(button=>button.textContent==='Import').click()`);
            await js(`document.querySelector('[aria-label="Configuration"]').click()`);
            await until(()=>js(`!!document.querySelector('dialog[open] #configuration-title')`),'Configuration did not open');
            assert.equal(await js(`document.querySelector('#configuration-title + [aria-label="Application version"]')?.textContent`), version);
            await until(()=>js(`document.querySelector('[aria-label="Clear Library location"]')?.textContent.trim()==='Clear'`), 'Configured Library location did not load');
            await js(`document.querySelector('[aria-label="Clear Library location"]').click()`);
            assert.equal(await js(`document.querySelector('[aria-label="Configured Library location"]')?.textContent.trim()`), 'Clears on Save');
            assert.equal((await js('window.desktop.getConfiguration()')).libraryPath, join(root, 'library'));
            assert.equal(await js(`Array.from(document.querySelectorAll('dialog[open] h2, dialog[open] p, dialog[open] span')).every(el=>getComputedStyle(el).userSelect==='none')`),true,'Dialog labels and paths cannot be selected');
            const heading=await js(`(()=>{window.getSelection().removeAllRanges();const r=document.getElementById('configuration-title').getBoundingClientRect();return {x:Math.round(r.left+2),end:Math.round(r.right-2),y:Math.round(r.top+r.height/2)};})()`);
            window.webContents.sendInputEvent({type:'mouseDown',x:heading.x,y:heading.y,button:'left',clickCount:1});
            window.webContents.sendInputEvent({type:'mouseMove',x:heading.end,y:heading.y,modifiers:['leftButtonDown']});
            window.webContents.sendInputEvent({type:'mouseUp',x:heading.end,y:heading.y,button:'left',clickCount:1});
            await sleep(50);
            assert.equal(await js(`window.getSelection().toString()`),'','Dragging Configuration text must not highlight it');
            await js(`document.querySelector('dialog[open]').dispatchEvent(new Event('cancel',{cancelable:true}))`);
            await js(`document.querySelector('[aria-label="Configuration"]').click()`);
            const startupCheckbox = `Array.from(document.querySelectorAll('label')).find(label => label.textContent.trim() === 'Start with main window hidden')?.querySelector('input')`;
            await until(() => js(`!!(${startupCheckbox}) && !(${startupCheckbox}).disabled`), 'Startup preference missing');
            assert.equal(await js(`(${startupCheckbox}).checked`), false);
            await js(`(${startupCheckbox}).click();document.querySelector('[aria-label="Close configuration"]').click()`);
            assert.ok(!(await js('window.desktop.getConfiguration()')).startHidden, 'Cancel discards the startup preference');
            await js(`document.querySelector('[aria-label="Configuration"]').click()`);
            await until(() => js(`!!(${startupCheckbox}) && !(${startupCheckbox}).disabled`), 'Startup preference did not reopen');
            await js(`(${startupCheckbox}).click()`);
            await js(`document.querySelector('[aria-label="Save configuration"]').click()`);
            await until(() => js('window.desktop.getConfiguration().then(c => c.startHidden === true)'), 'Startup preference did not save');
            await js('window.desktop.chooseClips()');
            await until(()=>js(`window.desktop.getShots().then(s=>s.shots.length===1&&s.shots[0].thumbnailStatus==='ready')`),'Finder PATH must support inspection and thumbnails');
            fs.chmodSync(join(root, 'source', 'sample.mp4'), 0o400);
            await until(()=>js(`!!document.querySelector('[data-shot-card] > button')`),'Import card did not render');
            await js(`document.querySelector('[data-shot-card] > button').click()`);
            await until(()=>js(`!!document.querySelector('input[aria-label="Scene"]:not(:disabled)')`),'Editable Scene field missing');
            await until(()=>js(`document.querySelector('video')?.readyState >= 2`), 'Import preview unavailable after source metadata changed');
            assert.equal(await js(`!!document.querySelector('.preview-player [aria-label="Toggle viewing LUT"], .preview-player [role="status"]')`), false,
                'Preview without a matching LUT has no LUT button or warning');
            assert.equal(await js(`getComputedStyle(document.querySelector('input[aria-label="Scene"]')).userSelect`),'text','Editable text fields still allow selection');
            assert.equal(fs.existsSync(join(archive,'out/resources/luts')),false,'Development LUT output must never leak into the archive');
            assert.equal(fs.existsSync(join(resources,'luts')),false,'Packages must exclude camera LUTs');
            // Exercise Commit, Export, and the Rebuild Shot Outputs confirmation with isolated media.
            const id = await js('window.desktop.getShots().then(s => s.shots[0].id)');
            await js(`window.desktop.reviewIngest(['${id}']).then(r => window.desktop.startIngest(r.token, ['${id}']))`);
            await until(() => js('window.desktop.getLibrary().then(s => s.shots.length === 1)'), 'Import Commit did not publish');
            await js(`Array.from(document.querySelectorAll('header button')).find(b => b.textContent === 'Library').click()`);
            await until(() => js(`!!document.querySelector('[data-shot-card] > button')`), 'Library card missing');
            const setWorker = async enabled => {
                const selector = '[aria-label="Worker Mode"]:enabled';
                await until(() => js(`!!document.querySelector('${selector}')`), 'Worker switch is available');
                const checked = () => js(`document.querySelector('${selector}')?.getAttribute('aria-checked')`);
                if (await checked() !== String(enabled)) await js(`document.querySelector('${selector}').click()`);
                await until(async () => await checked() === String(enabled), 'Worker switch reflects the saved setting');
            };
            const target = join(root, 'library', id + '.proxy.mov');
            assert.equal(fs.existsSync(target), false, 'Offline Worker Mode must leave the card free to eject');
            await js(`(async () => {
                const destination = await window.desktop.chooseSyncDestination();
                const review = await window.desktop.reviewLibrarySync(['${id}'], destination.token);
                await window.desktop.startLibrarySync(review.token, ['${id}']);
            })()`);
            assert.ok(!fs.existsSync(join(root, 'export', 'Media', 'Metadata', 'resolve-import.csv')), 'Export waits for the missing proxy');
            await until(() => js(`document.querySelector('[aria-label="Worker Mode"]:enabled')?.getAttribute('aria-checked') === 'false' &&
                !!document.querySelector('[aria-label="Refresh Processing"]:enabled') &&
                !!document.querySelector('[aria-label="Stop Exports"]:enabled')`),
                'A waiting Export can be stopped and Worker Mode can be enabled');
            const workerSwitch = '[aria-label="Worker Mode"]';
            await js(`document.querySelector('${workerSwitch}').click()`);
            assert.ok(await js(`(() => { const w = document.querySelector('${workerSwitch}'); return w.getAttribute('aria-checked') === 'true' &&
                w.getAttribute('aria-busy') === 'true' && getComputedStyle(w).opacity === '1'; })()`), 'Switch is visibly on during validation');
            const setupDialog = 'dialog[aria-labelledby="worker-setup-title"]';
            await until(() => js(`!!document.querySelector('${setupDialog}[open]')`), 'Missing requirements show the Worker setup dialog');
            const commands = await js(`Array.from(document.querySelectorAll('${setupDialog} pre code'), node => node.textContent)`);
            assert.equal(commands.length, 2);
            assert.equal(commands[0], 'brew install ffmpeg whisper.cpp ollama libtensorflow');
            assert.ok(!await js(`document.querySelector('${setupDialog}').textContent.includes('ggml-small.en.bin')`));
            // Capture writes inside the isolated renderer so the test preserves the user's clipboard.
            await js(`Object.defineProperty(navigator, 'clipboard', {configurable:true, value:{writeText:async text=>{window.copiedCommand=text}}})`);
            for (const [index, command] of commands.entries()) {
                await js(`document.querySelector('[aria-label="Copy command ${index + 1}"]').click()`);
                await until(() => js(`document.querySelector('${setupDialog} [role=status]').textContent.includes('Command ${index + 1} copied.')`), 'Copy confirmation');
                assert.equal(await js('window.copiedCommand'), command);
            }
            await js(`navigator.clipboard.writeText=async()=>{throw Error('Clipboard unavailable')};
                document.querySelector('[aria-label="Copy command 1"]').click()`);
            await until(() => js(`document.querySelector('${setupDialog} [role=status]').textContent.includes('Could not copy')`), 'Clipboard failure keeps the commands available');
            await js('delete navigator.clipboard');
            const setupCommand = commands[1];
            assert.ok(setupCommand.includes(join(resources, 'setup-resources.py')));
            assert.ok(setupCommand.includes('worker --destination') && setupCommand.includes(userResources));
            assert.ok(setupCommand.startsWith('python3 '));
            const shellBin = join(root, 'user-selected-python');
            execFileSync('/usr/bin/python3', ['-m','venv','--without-pip', shellBin]);
            const setupEnvironment = {...process.env, PATH:join(shellBin,'bin') + ':' + process.env.PATH};
            const setupHelp = execFileSync('/bin/zsh', ['-c', setupCommand + ' --help'], {cwd:root, encoding:'utf8', env:setupEnvironment});
            assert.match(setupHelp, /full Worker model set/);
            // A bad fixture stops setup before downloads or a change of Worker interpreter.
            fs.mkdirSync(join(userResources,'Whisper'), {recursive:true});
            const stagedWhisper = join(userResources,'Whisper','ggml-small.en.bin');
            fs.writeFileSync(stagedWhisper,'invalid fixture');
            const setupRun = spawnSync('/bin/zsh', ['-c', setupCommand], {cwd:root, encoding:'utf8', env:setupEnvironment});
            assert.match(setupRun.stderr, /Unexpected file/);
            fs.unlinkSync(stagedWhisper);
            const settings = join(userResources,'worker-python.json');
            assert.equal(fs.existsSync(settings), false, 'Failed setup must not publish a new interpreter');
            // Exercise the bundled setup in the selected interpreter without downloading models.
            execFileSync('python3', ['-c', [
                'import runpy, sys',
                'from pathlib import Path',
                'from unittest.mock import patch',
                'setup = runpy.run_path(sys.argv[1])["setup_worker"]',
                'with patch.dict(setup.__globals__, install_resource=lambda *args: None, prune_worker_models=lambda *args: None):',
                '    setup(Path(sys.argv[2]))',
            ].join('\n'), join(resources,'setup-resources.py'), userResources], {env:setupEnvironment});
            const selectedPython = JSON.parse(fs.readFileSync(settings)).executable;
            assert.equal(selectedPython, join(shellBin,'bin/python3'));
            assert.equal(await js(`document.querySelector('${workerSwitch}').getAttribute('aria-checked')`),'false');
            assert.equal(JSON.parse(fs.readFileSync(join(root,'profile','configuration.json'))).workerMode,false);
            await js(`Array.from(document.querySelectorAll('${setupDialog} button')).find(button=>button.textContent==='Dismiss').click()`);
            await js('window.desktop.refreshCatalogue()');
            assert.deepEqual(await js(`window.desktop.getDiagnostics().then(entries =>
                entries.filter(entry => entry.operation === 'Worker setup' && entry.message.includes('ggml-small.en.bin') && entry.message.includes('worker --destination')).map(entry => entry.count))`), [testSpeech ? 1 : 2]);
            assert.equal(fs.existsSync(target),false,'An incomplete Worker leaves the proxy queued');
            assert.equal(await js('window.desktop.getIngestStatus().then(s => s.work.libraryProcessingCount)'),1);
            await until(() => js(`!!document.querySelector('[aria-label="Refresh Processing"]:enabled') &&
                !document.querySelector('[aria-label="Stop Processing"]')`), 'A queued shot keeps the Processing control idle after Worker Mode turns off');
            // Finder's working python3 must not silently replace a removed user-selected interpreter.
            fs.renameSync(selectedPython, selectedPython+'.moved');
            await js(`document.querySelector('${workerSwitch}').click()`);
            await until(() => js(`!!document.querySelector('${setupDialog}[open]')`), 'Removed interpreter shows setup instructions');
            const alternatives = await js(`Array.from(document.querySelectorAll('${setupDialog} code'), node => node.textContent)`);
            assert.deepEqual(alternatives.slice(0,2), commands);
            assert.deepEqual(alternatives.slice(2), ['brew install python', setupCommand.replace(/^python3/, '"$(brew --prefix python)/bin/python3"')]);
            assert.equal(await js(`document.querySelector('${workerSwitch}').getAttribute('aria-checked')`),'false');
            fs.renameSync(selectedPython+'.moved', selectedPython);
            await js(`Array.from(document.querySelectorAll('${setupDialog} button')).find(button=>button.textContent==='Dismiss').click()`);
            const peerProxy = () => require('./insights-fixture.cjs').publishPeerProxy(join(root,'library'),id);
            if (testSpeech) {
                fs.symlinkSync(process.env.SHOT_MANAGER_OLLAMA_MODELS,join(userResources,'Ollama'));
                if (!process.env.SHOT_MANAGER_YAMNET_MODEL) throw new Error('Set SHOT_MANAGER_YAMNET_MODEL to the installed SavedModel');
                fs.mkdirSync(join(userResources,'Whisper'), {recursive:true});
                fs.renameSync(join(root,'fixture-model.bin'),join(userResources,'Whisper','ggml-small.en.bin'));
                await setWorker(true);
            } else peerProxy();
            window.close();
            assert.ok(!window.isVisible() && !window.isDestroyed(), 'Close preserves the running workspace');
            await js("window.desktop.refreshCatalogue()");
            await until(() => fs.existsSync(target), 'Packaged worker did not generate a Library proxy');

            const remote = () => require('./insights-fixture.cjs').completeAnalysis(join(root,'library'),id,{
                version:1,fingerprint:id,recipe:'small.en-dtw-v1',durationMs:300,stream:'0:a:0',outcome:'empty',
                model:'c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d'});
            if (!testSpeech) remote();
            await until(() => fs.existsSync(join(root, 'export', 'Media', 'Metadata', 'resolve-import.csv')), 'Hidden worker did not finish the waiting Export');
            await until(() => js('window.desktop.getIngestStatus().then(s => !s.active)'), 'Hidden Export did not settle');
            assert.ok(!window.isVisible());
            const digest = JSON.parse(fs.readFileSync(join(root,'export','Context','digest.json')));
            const exported = digest.clips[id], take = digest.takes[exported.take];
            const angle = Object.keys(take.angles).find(label => take.angles[label].clip === id);
            for (const path of Object.values(exported.paths).filter(Boolean)) assert.ok(fs.existsSync(join(root,'export',path)));
            const result = JSON.parse(fs.readFileSync(join(root, 'library', id + '.transcript.json')));
            assert.equal(result.outcome, testSpeech ? 'speech' : 'empty');
            if (testSpeech) {
                assert.match(result.recognizerVersion, /^\d+\.\d+\.\d+/);
                assert.equal(result.durationMs,8000);
                const insights = JSON.parse(fs.readFileSync(join(root,'library',id+'.insights.json')));
                assert.deepEqual(take.visual[angle].map(span => span.frameMs), [3958],
                    'The static run uses its middle sample and the actual VFR presentation time');
                const observed = take.visual[angle][0];
                assert.ok(observed.frame && fs.existsSync(join(root,'export',observed.frame)), 'The span links its exported frame image');
                assert.ok(typeof observed.description === 'string' && observed.description.trim());
                for (const field of ['framing','angle']) {
                    assert.ok(observed[field] === null || (typeof observed[field] === 'string' && observed[field].trim()),
                        'Exported frame includes ' + field + ' as prose or null');
                }
                assert.ok(!Object.hasOwn(observed, 'movement') && !Object.hasOwn(observed, 'motion'));
                assert.equal(exported.analysis.dialogue, 'speech');
                assert.ok(take.dialogue[angle].some(sentence => /camera/i.test(sentence.text)));
                assert.deepEqual(exported.audio.analysed, {stream: '0:a:0', channel: 'left'});
                const windows = insights.sounds.result.windows;
                assert.ok(windows.some(w => w.startMs <= 1000 && w.endMs > 200 &&
                    w.labels.some(item => item.label === 'Ding' && item.score >= 0.35)), 'The exported sound evidence locates the left-channel chime');
                assert.ok(windows.every(w => w.startMs < 6000), 'The right-only safety chime contributes no sound evidence');
                assert.equal(insights.audio.sampleRateHz, Number(execFileSync('ffprobe', ['-v','error','-select_streams','a:0',
                    '-show_entries','stream=sample_rate','-of','csv=p=0',target], {env:{...process.env,PATH:'/opt/homebrew/bin:/usr/local/bin:/usr/bin'}})));
                const judge = insights.synthesis.result.tagJudge;
                assert.equal(judge.version,1);
                assert.ok(judge.candidates.length && judge.candidates.every(c => c.findingIndexes.length &&
                    c.findingIndexes.every(i => insights.synthesis.result.findings[i].suggestions.includes(c.entry))));
                assert.ok(judge.selectedEntries.length <= 10);
                assert.ok(insights.synthesis.result.tags.every(tag => exported.attributes.tags.includes(tag)));
                const srt = fs.readFileSync(join(root,'export','Media','Subtitles',id+'.srt'),'utf8');
                assert.match(srt, /camera/i);
                assert.match(srt, /00:00:0[2-4],\d{3} --> /);
            }
            assert.ok(fs.readFileSync(join(root, 'export', 'Media', `${id}.mp4`)).equals(fs.readFileSync(join(root, 'source', 'sample.mp4'))));
            assert.ok(fs.readFileSync(join(root, 'export', 'Media', 'Proxy', `${id}.mov`)).equals(fs.readFileSync(target)));
            await setWorker(false);
            await until(() => js('window.desktop.getIngestStatus().then(s => !s.work.workerEnabled)'), 'Worker did not turn off');
            fs.writeFileSync(target, 'old proxy');
            const original = join(root, 'library', id + '.source.mp4'), before = fs.statSync(original);
            const menu = appMenu.getMenuItemById('reprocess-shots');
            await js(`document.querySelector('[data-shot-card] > button').click()`);
            await until(() => menu.enabled, 'Explicit selection did not enable Rebuild Shot Outputs');
            const button = label => `Array.from(document.querySelectorAll('dialog[open] button')).find(b => b.textContent.trim() === '${label}')`;
            const reader = require('node:child_process').spawn('/usr/bin/perl', ['-MFcntl=:DEFAULT,O_SHLOCK', '-e',
                'sysopen(my $f,$ARGV[0],O_RDONLY|O_SHLOCK) or die $!; $|=1; print "ready"; <STDIN>;', original]);
            const released = require('node:events').once(reader, 'close');
            try {
                await require('node:events').once(reader.stdout, 'data');
                menu.click(menu, window);
                await until(() => js(`document.querySelector('dialog [role="alert"]')?.textContent.includes('Library source is busy')`), 'Active transfer must block review');
                assert.ok(!await js(`document.querySelector('dialog').textContent.includes('outcome is unknown')`));
                assert.ok(!await js(`window.desktop.getDiagnostics().then(entries=>entries.some(e=>e.operation==='library:reprocess-review'))`));
                await js(`(${button('Close')}).click()`);
            } finally { reader.stdin.end(); await released; }
            await until(() => menu.enabled, 'Reprocess menu did not recover after a busy review');
            menu.click(menu, window);
            await until(() => js(`!!(${button('Rebuild Shot Outputs')})`), 'Reprocess review missing');
            assert.ok(await js(`!document.querySelector('#clip-inspector video') && !!document.querySelector('[aria-label="Preview paused for Rebuild Shot Outputs"]')`));
            const outputs = 'document.querySelectorAll("dialog fieldset input[type=checkbox]")';
            assert.deepEqual(await js(`Array.from(${outputs}, input => [input.parentElement.textContent.trim(), input.checked])`),
                [['Proxy', true], ['Analysis', true]]);
            await js(`${outputs}[0].click()`);
            assert.equal(await js(`(${button('Rebuild Shot Outputs')}).disabled`), false);
            await js(`${outputs}[1].click()`);
            assert.equal(await js(`(${button('Rebuild Shot Outputs')}).disabled`), true);
            await js(`(${button('Cancel')}).click()`);
            await until(() => js(`!!document.querySelector('#clip-inspector video[src]')`), 'Preview did not reopen after Cancel');
            assert.equal(fs.readFileSync(target, 'utf8'), 'old proxy');
            // Submit each selective choice through the shipped menu and IPC bridge.
            const insightsFile = join(root, 'library', id + '.insights.json');
            const transcriptFile = join(root, 'library', id + '.transcript.json');
            const priorInsights = fs.readFileSync(insightsFile);
            const priorTranscript = fs.readFileSync(transcriptFile);
            const rebuildOnly = async unchecked => {
                await until(() => menu.enabled, 'Rebuild menu did not reopen');
                menu.click(menu, window);
                await until(() => js(`!!(${button('Rebuild Shot Outputs')})`), 'Rebuild choices missing');
                await js(`Array.from(${outputs}).find(input => input.parentElement.textContent.trim() === '${unchecked}').click()`);
                await js(`(${button('Rebuild Shot Outputs')}).click()`);
                await until(() => js(`!document.querySelector('dialog[open]')`), 'Selective rebuild did not finish');
            };
            await rebuildOnly('Analysis');
            assert.equal(fs.existsSync(target), false);
            peerProxy();
            await js('window.desktop.refreshCatalogue()');
            assert.equal(await js('window.desktop.getLibrary().then(s => s.shots[0]?.mediaReadiness.state)'), 'filled');
            assert.deepEqual(fs.readFileSync(insightsFile), priorInsights);
            assert.deepEqual(fs.readFileSync(transcriptFile), priorTranscript);
            const priorProxy = fs.statSync(target, {bigint:true});
            await rebuildOnly('Proxy');
            assert.equal(fs.existsSync(insightsFile), false);
            assert.equal(fs.existsSync(transcriptFile), false);
            assert.equal(fs.statSync(target, {bigint:true}).mtimeNs, priorProxy.mtimeNs);
            await until(() => menu.enabled, 'Reprocess menu did not reopen');
            menu.click(menu, window);
            await until(() => js(`!!(${button('Rebuild Shot Outputs')})`), 'Reprocess confirmation missing');
            await js(`(${button('×')}).click()`);
            assert.equal(await js(`(${button('Rebuild Shot Outputs')}).disabled`), true, 'Cannot confirm an empty review');
            assert.equal(await js(`document.querySelector('dialog [data-review-included="false"] button').getAttribute('aria-pressed')`), 'true');
            assert.equal(await js(`document.querySelector('dialog p').textContent`), '0 shots');
            await js(`(${button('−')}).click()`);
            assert.equal(await js(`document.querySelector('dialog p').textContent`), '1 shot');
            assert.equal(await js(`(${button('Rebuild Shot Outputs')}).disabled`), false);
            // Hold the completion reply so even a one-shot local reset has visible progress.
            const fetchBackend = global.fetch;
            let releaseCompletion;
            const completion = new Promise(resolve => { releaseCompletion = resolve; });
            global.fetch = async (url, options) => {
                const response = await fetchBackend(url, options);
                if (String(url).endsWith('/api/library/reprocess')) await completion;
                return response;
            };
            try {
                await js(`(${button('Rebuild Shot Outputs')}).click()`);
                await until(() => js(`document.querySelector('dialog[open] progress[aria-label="Shots cleared"]')?.value === 1 &&
                    document.querySelector('dialog[open]').textContent.includes('1 of 1 shot cleared')`), 'Missing completed shot count');
            } finally { global.fetch = fetchBackend; releaseCompletion(); }
            await until(() => js(`!document.querySelector('dialog[open]')`), 'Completed reprocess dialog did not close');
            await until(() => js('window.desktop.getLibrary().then(s => s.shots[0]?.proxyState === "missing" && s.shots[0]?.transcriptState === "missing")'), 'Reprocess clears both jobs');
            assert.ok(!fs.existsSync(join(root,'library',id+'.insights.json')));
            if (testSpeech) await setWorker(true);
            else peerProxy();
            await until(()=>fs.existsSync(target),'Worker rebuilds the proxy');
            if(!testSpeech) remote();
            await js('window.desktop.refreshCatalogue()');
            await until(() => js('window.desktop.getLibrary().then(s => s.shots[0]?.mediaReadiness.state === "filled")'), 'Reprocessed shot is ready');
            assert.equal(execFileSync('ffprobe', ['-v','error','-select_streams','v:0','-show_entries','stream=codec_name','-of','csv=p=0',target],
                { encoding: 'utf8', env: { ...process.env, PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin' } }).trim(), 'prores');
            assert.equal(fs.statSync(original).ino, before.ino);
            assert.equal(fs.statSync(original).mtimeMs, before.mtimeMs);
            fs.writeFileSync(join(root,'validated'),'passed');
            console.log('PASS: shipped Shot Manager bundle and title, Configuration version and Clear action, optional local LUT support, Finder PATH, and isolated media processing.');
            clearTimeout(timer);app.quit();
        }catch(error){console.error(error);clearTimeout(timer);backend?.kill();app.exit(1);}
    });
}
