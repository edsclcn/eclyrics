const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const repoRoot = path.resolve(__dirname, '..');
const configureScript = path.join(repoRoot, 'scripts/configure-prompt-sharing.js');

function runConfigure(args, endpoint, cwd) {
    const env = { ...process.env };
    if (endpoint === undefined) delete env.EC_LYRICS_SHARE_ENDPOINT;
    else env.EC_LYRICS_SHARE_ENDPOINT = endpoint;
    return spawnSync(process.execPath, [configureScript, ...args], { cwd, env, encoding: 'utf8' });
}

function read(relativePath) {
    return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

test('desktop prompt-sharing config can skip an unset endpoint without overwriting the staged default', t => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'eclyrics-broadcast-config-'));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    const output = path.join(temp, 'rtc-config.js');
    const fallback = "window.eclyricsPromptShareEndpoint = '';\n";
    fs.writeFileSync(output, fallback);

    const result = runConfigure(['--optional', '--output', output], undefined, temp);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /keeping the default prompt-sharing endpoint/i);
    assert.equal(fs.readFileSync(output, 'utf8'), fallback);
});

test('prompt-sharing config rejects an unset endpoint unless optional mode is requested', t => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'eclyrics-broadcast-config-'));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));

    const result = runConfigure(['--output', 'rtc-config.js'], undefined, temp);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Set EC_LYRICS_SHARE_ENDPOINT/);
    assert.equal(fs.existsSync(path.join(temp, 'rtc-config.js')), false);
});

test('prompt-sharing config writes a validated HTTPS origin to the requested output path', t => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'eclyrics-broadcast-config-'));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    const output = path.join(temp, 'nested', 'rtc-config.js');

    const result = runConfigure(['--output', output], 'https://worker.example/', temp);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(output, 'utf8'), 'window.eclyricsPromptShareEndpoint = "https://worker.example";\n');
});

test('prompt-sharing config rejects non-HTTPS and non-origin endpoint values', t => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'eclyrics-broadcast-config-'));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));

    for (const endpoint of ['http://worker.example', 'https://worker.example/rooms', 'https://worker.example/?x=1']) {
        const result = runConfigure(['--optional', '--output', 'rtc-config.js'], endpoint, temp);
        assert.notEqual(result.status, 0, `endpoint should be rejected: ${endpoint}`);
        assert.match(result.stderr, /must be an HTTPS origin/);
    }
});

test('all three NDI success messages show the frame size returned by the native command', () => {
    const sources = [
        ['public/js/features/prompt-sharing/session.js', 'liveNdiStatus'],
        ['public/js/features/image-lyrics/index.js', 'liveImageNdiStatus'],
        ['public/js/features/video-lyrics/output.js', 'liveNdiStatus'],
    ];

    for (const [file, name] of sources) {
        const source = read(file);
        const match = new RegExp('function ' + name
            + '\\(output\\)\\s*\\{[\\s\\S]*?return `NDI feed is live\\$\\{resolution\\}\\. Select it in vMix or another NDI receiver\\.`;?\\s*\\}')
            .exec(source);
        assert.ok(match, `${file} defines the NDI size status formatter`);
        const format = vm.runInNewContext(`(${match[0]})`);
        assert.equal(format({ width: 1920, height: 1080 }),
            'NDI feed is live at 1920 × 1080. Select it in vMix or another NDI receiver.');
        assert.equal(format({ width: 0, height: 1080 }),
            'NDI feed is live. Select it in vMix or another NDI receiver.');
    }

    const native = read('desktop/src/ndi_capture.rs');
    assert.match(native, /pub\(crate\) struct NdiFrameSize[\s\S]*?pub\(crate\) width: u32,[\s\S]*?pub\(crate\) height: u32/);
    assert.match(native, /pub\(crate\) fn ndi_start_output[\s\S]*?Result<NdiFrameSize, String>/);
    assert.match(native, /pub\(crate\) session_id: String/);
    assert.match(native, /const FRAME_WIDTH: u32 = 1920/);
    assert.match(native, /const FRAME_HEIGHT: u32 = 1080/);
    assert.match(native, /const FRAME_RATE: i32 = 30/);
    assert.match(native, /frame_rate_n: super::FRAME_RATE,[\s\S]*?frame_rate_d: 1/);

    const exporter = read('public/js/core/ndi-frame-exporter.js');
    assert.match(exporter, /const WIDTH = 1920/);
    assert.match(exporter, /const HEIGHT = 1080/);
    assert.match(exporter, /const MAX_FPS = 30/);
    assert.match(exporter, /Math\.min\(MAX_FPS, options\.fps\)/);
});

test('Windows Tauri overlay maps the NDI 6 runtime DLL and its license notices', () => {
    const config = JSON.parse(read('desktop/tauri.windows.conf.json'));

    assert.equal(config.bundle.resources['resources/ndi/Processing.NDI.Lib.x64.dll'], 'ndi/Processing.NDI.Lib.x64.dll');
    assert.equal(config.bundle.resources['resources/ndi/Processing.NDI.Lib.Licenses.txt'], 'ndi/Processing.NDI.Lib.Licenses.txt');
    assert.equal(config.bundle.licenseFile, 'NDI-SDK-Terms.txt');
});

test('Windows staging downloads official NDI 6 and requires a version 6 DLL plus nonempty notices', () => {
    const script = read('desktop/scripts/prepare-ndi-runtime.ps1');

    assert.match(script, /\$runtimeUrl\s*=\s*'https:\/\/ndi\.link\/NDIRedistV6'/);
    assert.match(script, /FileMajorPart\s+-eq\s+6/);
    assert.match(script, /NDI 6 x64 library was not found/);
    assert.match(script, /Processing\.NDI\.Lib\.Licenses\.txt/);
    assert.match(script, /\(Get-Item\s+-LiteralPath\s+\$runtimeLicenses\)\.Length\s+-eq\s+0/);
    assert.match(script, /Copy-Item\s+-LiteralPath\s+\$runtimeLibrary\.FullName\s+-Destination\s+\$stagedLibrary/);
    assert.match(script, /Copy-Item\s+-LiteralPath\s+\$runtimeLicenses\s+-Destination\s+\$resourceDirectory/);
});

test('Windows staging verifies the exact Vizrt AG Authenticode publisher before installing', () => {
    const script = read('desktop/scripts/prepare-ndi-runtime.ps1');
    const signatureLookup = script.indexOf('Get-AuthenticodeSignature -FilePath $installerPath');
    const validSignatureCheck = script.indexOf("$signature.Status -ne 'Valid'");
    const signerName = script.indexOf('$signerName = $signature.SignerCertificate.GetNameInfo(');
    const approvedSigners = script.indexOf("$recognizedSigners = @('Vizrt AG')");
    const approvedSignerCheck = script.indexOf('$recognizedSigners -cnotcontains $signerName');
    const install = script.indexOf('Start-Process -FilePath $installerPath');

    assert.ok(signatureLookup >= 0, 'staging reads the installer Authenticode signature');
    assert.ok(validSignatureCheck > signatureLookup, 'staging rejects a non-valid signature');
    assert.ok(signerName > validSignatureCheck, 'staging reads the Authenticode publisher name');
    assert.ok(approvedSigners > signerName, 'staging declares its publisher allowlist after reading the name');
    assert.ok(approvedSignerCheck > approvedSigners, 'staging checks the publisher against the exact allowlist');
    assert.ok(install > approvedSignerCheck, 'the installer runs only after both signature checks');
});

test('bundled NDI DLL lookup precedes environment and installed-runtime fallbacks', () => {
    const native = read('desktop/src/ndi_capture.rs');
    const lookup = native.slice(native.indexOf('fn resolve_ndi_library_path('), native.indexOf('\n    fn add_library_candidates('));
    const bundled = lookup.indexOf('app.path().resource_dir()');
    const environment = lookup.indexOf('for key in [\n            "NDI_RUNTIME_DIR_V6"');
    const installed = lookup.indexOf('for key in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"]');

    assert.ok(bundled >= 0, 'lookup checks the application resource directory');
    assert.ok(environment > bundled, 'environment fallback runs after bundled lookup');
    assert.ok(installed > environment, 'installed-runtime fallback runs after environment lookup');
    assert.match(lookup.slice(bundled, environment), /resource_dir\.join\("ndi"\)/);
});

test('Text, Image, and Video handlers display string native errors directly', () => {
    const handlers = [
        ['public/js/features/prompt-sharing/session.js', /setStatus\(typeof error === 'string' \? error : error\?\.message \|\| 'Could not start the selected outputs/],
        ['public/js/features/image-lyrics/index.js', /ndiStatus\.textContent=typeof error==='string'\?error:error\?\.message\|\|'Could not start the NDI feed\.'/],
        ['public/js/features/video-lyrics/output.js', /const message = typeof error === 'string' \? error : error\?\.message \|\| 'Could not start the NDI feed\.'[\s\S]*?ndiStatus\.textContent = message/],
    ];

    for (const [file, pattern] of handlers) {
        assert.match(read(file), pattern, `${file} should surface a string error returned by Tauri`);
    }
});

test('release signing secrets are scoped to the release action, with boolean-only presence validation', () => {
    const release = read('.github/workflows/desktop-release.yml');
    const jobScope = release.match(/  windows_release:\s*\n([\s\S]*?)\n    steps:/)?.[1];
    const validationStep = release.match(/- name: Validate release configuration[\s\S]*?(?=\n      - name: Set up Node\.js)/)?.[0];
    const releaseBuildStep = release.match(/- name: Build Windows installer and draft release[\s\S]*?(?=\n      - name: Set up Python)/)?.[0];

    assert.ok(jobScope, 'Windows release job scope is present');
    assert.doesNotMatch(jobScope, /TAURI_SIGNING_PRIVATE_KEY(?:_PASSWORD)?\s*:/,
        'signing values are not exposed through job-wide environment variables');
    assert.ok(validationStep, 'release configuration validation step is present');
    assert.match(validationStep,
        /TAURI_SIGNING_PRIVATE_KEY_PRESENT:\s*\$\{\{\s*secrets\.TAURI_SIGNING_PRIVATE_KEY\s*!=\s*''\s*\}\}/,
        'validation receives only a boolean that says whether the signing key exists');
    assert.doesNotMatch(validationStep,
        /(?:^|\n)\s+TAURI_SIGNING_PRIVATE_KEY:\s*\$\{\{\s*secrets\.TAURI_SIGNING_PRIVATE_KEY\s*\}\}/,
        'validation does not receive the signing key value');
    assert.ok(releaseBuildStep, 'release build action step is present');
    assert.match(releaseBuildStep,
        /TAURI_SIGNING_PRIVATE_KEY:\s*\$\{\{\s*secrets\.TAURI_SIGNING_PRIVATE_KEY\s*\}\}/,
        'the private key is supplied to the release build action');
    assert.match(releaseBuildStep,
        /TAURI_SIGNING_PRIVATE_KEY_PASSWORD:\s*\$\{\{\s*secrets\.TAURI_SIGNING_PRIVATE_KEY_PASSWORD\s*\}\}/,
        'the private-key password is supplied to the release build action');
});

test('Tauri opens the NDI Runtime link through the system browser command', async () => {
    const bridge = read('public/js/core/tauri-bridge.js');
    const native = read('desktop/src/main.rs');

    assert.match(bridge, /openNdiRuntimePage\(\)\s*\{\s*return tauri\.core\.invoke\('open_ndi_runtime_page'\);/);
    assert.match(native, /tauri_plugin_opener::open_url\("https:\/\/ndi\.video\/", None::<&str>\)/);
    assert.match(native, /tauri::generate_handler!\[[\s\S]*?open_ndi_runtime_page/);

    for (const [file, nativeFlag] of [
        ['public/js/features/prompt-sharing/session.js', 'tauriBridge\\?\\.isTauri'],
        ['public/js/features/image-lyrics/index.js', 'nativeOutput'],
        ['public/js/features/video-lyrics/output.js', 'useNativeOutput'],
    ]) {
        const source = read(file);
        assert.match(source, new RegExp(`ndiRuntimeLink\\?\\.addEventListener\\('click',[\\s\\S]*?if\\s*\\(!${nativeFlag}\\)\\s*return;[\\s\\S]*?event\\.preventDefault\\(\\);[\\s\\S]*?tauriBridge\\.openNdiRuntimePage\\(\\)`),
            `${file} keeps regular browser navigation and uses the native system-browser command in Tauri`);
    }

    const calls = [];
    const window = {
        navigator: { userAgent: 'Windows NT 10.0' },
        __TAURI_INTERNALS__: {},
        __TAURI__: {
            core: { invoke: async (...args) => { calls.push(args); } },
            event: { listen: async () => () => {} },
            webviewWindow: { getCurrentWebviewWindow: () => ({ label: 'main' }) },
        },
    };
    vm.runInNewContext(bridge, { window, URL, document: { baseURI: 'https://eclyrics.test/' }, console });
    await window.eclyricsTauriBridge.openNdiRuntimePage();
    assert.deepEqual(calls, [['open_ndi_runtime_page']]);
});
