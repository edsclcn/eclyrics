const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const repoRoot = path.resolve(__dirname, '..');
const readRepoFile = (relativePath) => fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');

async function runUpdaterLoader({ tauri = false, label = 'main', updaterEnabled = true, rejectInvoke = false } = {}) {
    const appendedScripts = [];
    let invokeCalls = 0;
    const window = {};

    if (tauri) {
        window.__TAURI_INTERNALS__ = {};
        window.__TAURI__ = {
            core: {
                invoke: async (command) => {
                    invokeCalls += 1;
                    assert.equal(command, 'desktop_updater_enabled');
                    if (rejectInvoke) throw new Error('command unavailable');
                    return updaterEnabled;
                },
            },
            webviewWindow: {
                getCurrentWebviewWindow: () => ({ label }),
            },
        };
    }

    const document = {
        baseURI: 'tauri://localhost/',
        createElement: (tagName) => ({ tagName, async: false, src: '' }),
        head: { append: (script) => appendedScripts.push(script) },
    };

    vm.runInNewContext(readRepoFile('public/js/core/desktop-updater-loader.js'), {
        window,
        document,
        URL,
        console,
    });
    await new Promise((resolve) => setImmediate(resolve));

    return { appendedScripts, invokeCalls };
}

test('desktop updater loader leaves the browser site untouched', async () => {
    const result = await runUpdaterLoader();

    assert.equal(result.invokeCalls, 0);
    assert.deepEqual(result.appendedScripts, []);
});

test('prompt output windows never load the updater bundle', async () => {
    for (const label of ['text-prompter', 'image-prompter', 'video-prompter']) {
        const result = await runUpdaterLoader({ tauri: true, label });
        assert.equal(result.invokeCalls, 0, `${label} should not invoke updater setup`);
        assert.deepEqual(result.appendedScripts, [], `${label} should not load updater code`);
    }
});

test('main controller loads updater code only when the signed updater is enabled', async () => {
    const enabled = await runUpdaterLoader({ tauri: true, label: 'main', updaterEnabled: true });
    assert.equal(enabled.invokeCalls, 1);
    assert.equal(enabled.appendedScripts.length, 1);
    assert.match(enabled.appendedScripts[0].src, /js\/core\/desktop-updater\.bundle\.js$/);

    const disabled = await runUpdaterLoader({ tauri: true, label: 'main', updaterEnabled: false });
    assert.equal(disabled.invokeCalls, 1);
    assert.deepEqual(disabled.appendedScripts, []);

    const unavailable = await runUpdaterLoader({ tauri: true, label: 'main', rejectInvoke: true });
    assert.deepEqual(unavailable.appendedScripts, []);
});

test('desktop updater checks and downloads only from the main Tauri window', () => {
    const source = readRepoFile('desktop/frontend/desktop-updater.mjs');
    const loader = readRepoFile('public/js/core/desktop-updater-loader.js');
    const capability = JSON.parse(readRepoFile('desktop/capabilities/updater.json'));

    assert.match(source, /function isDesktopController\(\)/);
    assert.match(source, /getCurrentWebviewWindow\(\)\.label === 'main'/);
    assert.match(source, /if \(!isDesktopController\(\)\) return;/);
    assert.match(source, /await check\(\{ timeout: CHECK_TIMEOUT_MS \}\)/);
    assert.match(source, /await update\.download\(\)/);
    assert.match(loader, /getCurrentWebviewWindow\(\)\.label !== 'main'/);
    assert.deepEqual(capability.windows, ['main']);
    assert.ok(capability.permissions.includes('updater:allow-check'));
    assert.ok(capability.permissions.includes('updater:allow-download'));
    assert.ok(capability.permissions.includes('updater:allow-install'));
});

test('update installation waits for the user to press Install and restart', () => {
    const source = readRepoFile('desktop/frontend/desktop-updater.mjs');
    const readyNotice = source.slice(source.indexOf('function showUpdateReady'), source.indexOf('async function checkForDesktopUpdate'));
    const checkFlow = source.slice(source.indexOf('async function checkForDesktopUpdate'));

    assert.match(readyNotice, /laterButton\.textContent = 'Later'/);
    assert.match(readyNotice, /installButton\.textContent = 'Install and restart'/);
    assert.match(readyNotice, /installButton\.addEventListener\('click'/);
    assert.match(readyNotice, /await update\.install\(/);
    assert.match(readyNotice, /if \(!\/\^win\/i\.test\(platform\)\) await relaunch\(\)/);
    assert.doesNotMatch(checkFlow, /\.install\(/);
    assert.match(source, /STARTUP_DELAY_MS = 4000/);
});

test('desktop packaging config and release workflow are Windows-first and draft-only', () => {
    const config = JSON.parse(readRepoFile('desktop/tauri.conf.json'));
    const workflow = readRepoFile('.github/workflows/desktop-release.yml');
    const packageJson = JSON.parse(readRepoFile('desktop/package.json'));
    const packageLock = JSON.parse(readRepoFile('desktop/package-lock.json'));

    assert.deepEqual(config.bundle.targets, ['nsis']);
    assert.equal(config.bundle.createUpdaterArtifacts, true);
    assert.equal(config.bundle.windows.webviewInstallMode.type, 'downloadBootstrapper');
    assert.equal(config.plugins.updater.requireSignedVersion, true);
    assert.match(config.plugins.updater.endpoints[0], /releases\/latest\/download\/latest\.json$/);
    assert.match(config.build.beforeBuildCommand, /build:desktop-assets/);
    assert.match(packageJson.scripts['build:desktop-assets'], /frontend\/desktop-updater\.mjs/);
    assert.ok(packageLock.packages['node_modules/@tauri-apps/plugin-updater']);
    assert.ok(packageLock.packages['node_modules/@tauri-apps/plugin-process']);

    assert.match(workflow, /workflow_dispatch:/);
    assert.match(workflow, /runs-on: windows-latest/);
    assert.match(workflow, /uses: actions\/checkout@v4\s+with:\s+ref: main/);
    assert.match(workflow, /DISPATCH_REF:\s*\$\{\{\s*github\.ref\s*\}\}/);
    assert.match(workflow, /DISPATCH_REF -ne 'refs\/heads\/main'/);
    assert.match(workflow, /permissions:\s+contents: write/);
    assert.match(workflow, /releaseDraft: true/);
    assert.match(workflow, /uploadUpdaterJson: true/);
    assert.match(workflow, /TAURI_SIGNING_PRIVATE_KEY/);
    assert.match(workflow, /EC_LYRICS_TAURI_UPDATER_PUBKEY/);
    assert.match(workflow, /EC_LYRICS_GOOGLE_DESKTOP_CLIENT_ID/);
    assert.match(workflow, /tagVersion -ne \$config\.version/);
    assert.doesNotMatch(workflow, /^\s*(push|pull_request):/m);
    assert.doesNotMatch(workflow, /releasePublish:\s*true/);
});

test('release updater public key is a nonempty base64 value and is checked against the GitHub variable', () => {
    const config = JSON.parse(readRepoFile('desktop/tauri.conf.json'));
    const workflow = readRepoFile('.github/workflows/desktop-release.yml');
    const publicKey = config.plugins.updater.pubkey;

    assert.equal(typeof publicKey, 'string');
    assert.ok(publicKey.trim().length > 0, 'Tauri release config must include its updater verification key');
    assert.match(publicKey, /^[A-Za-z0-9+/]+={0,2}$/, 'updater public key must be base64');
    const decodedKey = Buffer.from(publicKey, 'base64').toString('utf8');
    assert.match(decodedKey, /^untrusted comment: minisign public key:/m);
    assert.ok(decodedKey.split(/\r?\n/).some(line => /^[A-Za-z0-9+/]{56}$/.test(line)),
        'decoded minisign public key must contain a 56-character base64 key line');
    assert.match(workflow,
        /if \(\$env:EC_LYRICS_TAURI_UPDATER_PUBKEY -cne \$config\.plugins\.updater\.pubkey\) \{/,
        'release preflight rejects a GitHub variable that differs from the packaged updater key');
});

test('review and release workflows pass the GitHub OAuth variable into the desktop build', () => {
    const review = readRepoFile('.github/workflows/desktop-review.yml');
    const release = readRepoFile('.github/workflows/desktop-release.yml');
    const desktopEntry = readRepoFile('desktop/src/main.rs');
    const setting = 'EC_LYRICS_GOOGLE_DESKTOP_CLIENT_ID';

    assert.match(review, new RegExp(`env:\\s*\\n\\s+${setting}: \\\$\\{\\{ vars\\.${setting} \\}\\}\\s*\\n\\s+run: npm run tauri -- build`));
    assert.match(release, new RegExp(`env:\\s*\\n\\s+${setting}: \\\$\\{\\{ vars\\.${setting} \\}\\}`));
    assert.match(release, new RegExp(`Name = '${setting}'; Value = \\$env:${setting}`));
    assert.match(desktopEntry, new RegExp(`option_env!\\("${setting}"\\)`));
});

test('desktop release versions stay in sync and rebuild the approved Windows icon', () => {
    const config = JSON.parse(readRepoFile('desktop/tauri.conf.json'));
    const cargoManifest = readRepoFile('desktop/Cargo.toml');
    const cargoLock = readRepoFile('desktop/Cargo.lock');
    const packageJson = JSON.parse(readRepoFile('desktop/package.json'));
    const packageLock = JSON.parse(readRepoFile('desktop/package-lock.json'));
    const release = readRepoFile('.github/workflows/desktop-release.yml');

    const cargoVersion = cargoManifest.match(/^version = "([^"]+)"$/m)?.[1];
    const cargoLockVersion = cargoLock.match(/name = "eclyrics-desktop"\nversion = "([^"]+)"/)?.[1];
    assert.equal(config.version, '0.1.1');
    assert.equal(cargoVersion, config.version);
    assert.equal(cargoLockVersion, config.version);
    assert.equal(packageJson.version, config.version);
    assert.equal(packageLock.version, config.version);
    assert.equal(packageLock.packages[''].version, config.version);

    assert.match(packageJson.scripts['build:desktop-assets'], /tauri icon \.\.\/public\/assets\/images\/logo\.png --output icons/);
    assert.ok(config.bundle.icon.includes('icons/icon.ico'));
    assert.match(release, /name: Verify generated Windows app icon[\s\S]*public\/assets\/images\/logo\.png[\s\S]*desktop\/icons\/icon\.ico[\s\S]*Get-FileHash/);
    assert.match(release, /\$iconHash -ne \$regeneratedIconHash/);
    assert.match(release, /ExtractAssociatedIcon\(\(Resolve-Path \$applicationExecutable\)\.Path\)/);
    assert.match(release, /\$embeddedIconHash -ne \$generatedIconFrameHash/);
});
