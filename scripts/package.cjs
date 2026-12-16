const { execFileSync } = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync, rmSync } = require('node:fs');
const { join, dirname, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { build, Platform, Arch } = require('electron-builder');

(async () => {
    const root = resolve(__dirname, '..');
    const workerTest = process.argv.includes('--worker-test');
    const productName = workerTest ? 'Shot Manager Worker Test' : 'Shot Manager';
    const outputDirectory = workerTest ? 'release/worker-test' : 'release';
    const iconPath = join(root, 'resources/icon/AppIcon.icns');
    if (!existsSync(iconPath)) {
        const temporary = mkdtempSync(join(tmpdir(), 'shot-manager-icon-'));
        try {
            const iconset = join(temporary, 'AppIcon.iconset'); mkdirSync(iconset);
            for (const size of [16, 32, 128, 256, 512]) for (const scale of [1, 2]) {
                execFileSync('/usr/bin/sips', ['-z', String(size * scale), String(size * scale), join(root, 'resources/icon/logo.png'),
                    '--out', join(iconset, `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`)], { stdio: 'ignore' });
            }
            execFileSync('/usr/bin/iconutil', ['-c', 'icns', iconset, '-o', iconPath]);
        } finally { rmSync(temporary, { recursive: true, force: true }); }
    }
    const output = await build({
        targets: Platform.MAC.createTarget('dmg', Arch[process.arch]), publish: 'never',
        config: {
            appId: workerTest ? 'org.shotmanager.worker-test' : 'org.shotmanager.desktop', productName, extends: null,
            ...(workerTest ? { extraMetadata: { productName } } : {}),
            directories: { output: outputDirectory, buildResources: 'resources/icon' },
            electronDist: join(dirname(require.resolve('electron')), 'dist'),
            files: ['out/main/**/*', 'out/preload/**/*', 'out/renderer/**/*', 'resources/icon/menuBarTemplate*.png', 'package.json', 'LICENSE'],
            extraResources: [{ from: 'scripts/setup-resources.py', to: 'setup-resources.py' },
                { from: 'scripts/whisperx-transcribe.py', to: 'whisperx-transcribe.py' },
                { from: 'scripts/whisperx-requirements.txt', to: 'whisperx-requirements.txt' },
                { from: 'scripts/migrate-shot-metadata.py', to: 'migrate-shot-metadata.py' }],
            dmg: { contents: [{ x: 140, y: 155, type: 'file' }, { x: 420, y: 155, type: 'link', path: '/Applications' }] },
            afterPack: async ({ appOutDir }) => {
                const plist = join(appOutDir, productName + '.app', 'Contents', 'Info.plist');
                for (const key of ['NSMicrophoneUsageDescription', 'NSAudioCaptureUsageDescription']) {
                    execFileSync('/usr/bin/plutil', ['-remove', key, plist]);
                }
            },
            npmRebuild: false,
            mac: { category: 'public.app-category.video', icon: 'resources/icon/AppIcon.icns', identity: '-', hardenedRuntime: false, notarize: false },
        },
    });
    console.log(`Application: ${join(root, outputDirectory, process.arch === 'arm64' ? 'mac-arm64' : 'mac', productName + '.app')}`);
    for (const path of output) console.log(path);
})().catch(error => { console.error(error); process.exitCode = 1; });
