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
    assert.match(native, /pub\(crate\) async fn ndi_start_output[\s\S]*?Result<NdiFrameSize, String>/);
});

test('Tauri opens the NDI Runtime link through the system browser command', async () => {
    const bridge = read('public/js/core/tauri-bridge.js');
    const native = read('desktop/src/main.rs');

    assert.match(bridge, /openNdiRuntimePage\(\)\s*\{\s*return tauri\.core\.invoke\('open_ndi_runtime_page'\);/);
    assert.match(native, /tauri_plugin_opener::open_url\("https:\/\/ndi\.video\/tools\/", None::<&str>\)/);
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
