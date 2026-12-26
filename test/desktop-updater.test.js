const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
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

test('review and release workflows pass the Google OAuth client ID and Actions secret into desktop builds', () => {
    const review = readRepoFile('.github/workflows/desktop-review.yml');
    const release = readRepoFile('.github/workflows/desktop-release.yml');
    const desktopEntry = readRepoFile('desktop/src/main.rs');
    const clientId = 'EC_LYRICS_GOOGLE_DESKTOP_CLIENT_ID';
    const clientSecret = 'EC_LYRICS_GOOGLE_DESKTOP_CLIENT_SECRET';

    assert.match(review, new RegExp(`${clientId}: \\\$\\{\\{ vars\\.${clientId} \\}\\}`));
    assert.match(review, new RegExp(`${clientSecret}: \\\$\\{\\{ secrets\\.${clientSecret} \\}\\}`));
    assert.match(review, /name: Build unsigned Windows installer[\s\S]*?run: npm run tauri -- build(?:\s|$)/);
    assert.match(release, new RegExp(`env:\\s*\\n\\s+${clientId}: \\\$\\{\\{ vars\\.${clientId} \\}\\}`));
    assert.match(release, new RegExp(`${clientSecret}: \\\$\\{\\{ secrets\\.${clientSecret} \\}\\}`));
    assert.match(release, new RegExp(`Name = '${clientSecret}'; Value = \\$env:${clientSecret}`));
    assert.match(desktopEntry, new RegExp(`option_env!\\("${clientId}"\\)`));
    assert.match(desktopEntry, new RegExp(`option_env!\\("${clientSecret}"\\)`));

    const validation = release.match(/- name: Validate release configuration[\s\S]*?(?=\n      - name: Set up Node.js)/)?.[0];
    assert.ok(validation, 'release workflow must retain its configuration preflight');
    assert.match(validation, /IsNullOrWhiteSpace\(\$setting\.Value\)/);
    assert.match(validation, /Missing required GitHub variable\/secret: \$\(\$setting\.Name\)/);
    assert.doesNotMatch(validation, /Write-(?:Host|Output)[^\n]*(?:setting\.Value|GOOGLE_DESKTOP_CLIENT_SECRET)/i);
    assert.doesNotMatch(validation, /throw[^\n]*\$setting\.Value/);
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
    assert.equal(config.version, '0.1.10');
    assert.equal(cargoVersion, config.version);
    assert.equal(cargoLockVersion, config.version);
    assert.equal(packageJson.version, config.version);
    assert.equal(packageLock.version, config.version);
    assert.equal(packageLock.packages[''].version, config.version);

    assert.match(packageJson.scripts['build:desktop-assets'], /tauri icon \.\.\/public\/assets\/images\/logo\.png --output icons/);
    assert.ok(config.bundle.icon.includes('icons/icon.ico'));
    assert.match(release, /name: Verify generated Windows app icon[\s\S]*public\/assets\/images\/logo\.png[\s\S]*desktop\/icons\/icon\.ico[\s\S]*Get-FileHash/);
    assert.match(release, /\$iconHash -ne \$regeneratedIconHash/);
    assert.match(release, /name: Install PE icon verifier[\s\S]*pefile==2024\.8\.26/);
    assert.match(release, /python scripts\/verify-windows-icon\.py --exe \$applicationExecutable --ico \$icon/);
    assert.doesNotMatch(release, /System\.Drawing|ExtractAssociatedIcon/);
});

test('Windows PE verifier matches the complete ICO frame set and rejects missing or mismatched frames', () => {
    const verifier = readRepoFile('scripts/verify-windows-icon.py');
    const release = readRepoFile('.github/workflows/desktop-release.yml');
    assert.match(verifier, /RT_GROUP_ICON = 14/);
    assert.match(verifier, /TAURI_APP_ICON_GROUP_ID = 32512/);
    assert.match(verifier, /_resource_payloads\(pe, RT_GROUP_ICON\)/);
    assert.match(verifier, /frames == expected_frames/);
    assert.match(release, /python scripts\/verify-windows-icon\.py --exe \$applicationExecutable --ico \$icon/);

    const pythonHarness = String.raw`
import importlib.util, struct, sys, tempfile, types
from pathlib import Path
from types import SimpleNamespace as NS

pefile = types.ModuleType('pefile')
class PEFormatError(Exception): pass
pefile.PEFormatError = PEFormatError
pefile.PE = None
sys.modules['pefile'] = pefile
spec = importlib.util.spec_from_file_location('verifier', sys.argv[1])
verifier = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verifier)

frames = [(16, 16, 32, b'frame-16-payload'), (256, 256, 32, b'frame-256-payload')]
def ico_bytes():
    entries, data, offset = [], [], 6 + 16 * len(frames)
    for width, height, bits, payload in frames:
        entries.append(struct.pack('<BBBBHHII', width % 256, height % 256, 0, 0, 1, bits, len(payload), offset))
        data.append(payload)
        offset += len(payload)
    return struct.pack('<HHH', 0, 1, len(frames)) + b''.join(entries) + b''.join(data)

def group_bytes(selected, missing_id=None):
    entries = []
    for index, (width, height, bits, payload) in enumerate(selected, start=1):
        icon_id = missing_id if index == 2 and missing_id is not None else index
        entries.append(struct.pack('<BBBBHHIH', width % 256, height % 256, 0, 0, 1, bits, len(payload), icon_id))
    return struct.pack('<HHH', 0, 1, len(entries)) + b''.join(entries)

state = {'group': group_bytes(frames)}
class FakePE:
    def __init__(self, _filename, fast_load=False):
        self.payloads = {1001: frames[0][3], 1002: frames[1][3], 2000: state['group']}
        def leaf(offset, payload):
            return NS(data=NS(struct=NS(OffsetToData=offset, Size=len(payload))))
        icon_entries = [NS(id=i, directory=NS(entries=[leaf(1000 + i, frame[3])])) for i, frame in enumerate(frames, start=1)]
        group_entry = NS(id=verifier.TAURI_APP_ICON_GROUP_ID, directory=NS(entries=[leaf(2000, state['group'])]))
        self.DIRECTORY_ENTRY_RESOURCE = NS(entries=[
            NS(id=verifier.RT_ICON, directory=NS(entries=icon_entries)),
            NS(id=verifier.RT_GROUP_ICON, directory=NS(entries=[group_entry])),
        ])
    def get_data(self, offset, size): return self.payloads.get(offset, b'')[:size]
    def close(self): pass
pefile.PE = FakePE

with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    ico, exe = root / 'fixture.ico', root / 'fixture.exe'
    ico.write_bytes(ico_bytes())
    exe.write_bytes(b'synthetic PE resource fixture')
    assert verifier.verify_icon(exe, ico) == 2

    state['group'] = group_bytes(frames[:1])
    try:
        verifier.verify_icon(exe, ico)
    except verifier.IconVerificationError:
        pass
    else:
        raise AssertionError('incomplete frame groups must fail')

    state['group'] = group_bytes(frames, missing_id=99)
    try:
        verifier.verify_icon(exe, ico)
    except verifier.IconVerificationError:
        pass
    else:
        raise AssertionError('groups referencing missing icon resources must fail')

print('valid, incomplete, and missing-resource cases passed')
`;
    const python = process.platform === 'win32' ? 'python' : 'python3';
    const output = execFileSync(python, ['-c', pythonHarness, path.join(repoRoot, 'scripts/verify-windows-icon.py')], {
        cwd: repoRoot,
        encoding: 'utf8',
    });
    assert.match(output, /valid, incomplete, and missing-resource cases passed/);
});
