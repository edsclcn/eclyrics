const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const bridgeSource = fs.readFileSync(
    path.resolve(__dirname, '../public/js/core/tauri-bridge.js'),
    'utf8',
);
const repoRoot = path.resolve(__dirname, '..');

function createEventBus() {
    const listeners = new Map();
    const emissions = [];
    return {
        emissions,
        listen(name, callback) {
            if (!listeners.has(name)) listeners.set(name, new Set());
            listeners.get(name).add(callback);
            return () => listeners.get(name)?.delete(callback);
        },
        emit(name, payload) {
            for (const callback of listeners.get(name) || []) callback({ payload });
        },
    };
}

function loadBridge(label, { eventBus = createEventBus(), exporter = null, invokeResults = {} } = {}) {
    const invocations = [];
    const windowListeners = new Map();
    const tauri = {
        core: {
            invoke(...args) {
                invocations.push(args);
                return Promise.resolve(Object.hasOwn(invokeResults, args[0]) ? invokeResults[args[0]] : 'sent');
            },
        },
        event: {
            listen: async (name, callback) => eventBus.listen(name, callback),
            emitTo: async (target, name, payload) => {
                eventBus.emissions.push({ target, name, payload });
                eventBus.emit(name, payload);
            },
        },
        webviewWindow: {
            getCurrentWebviewWindow: () => ({ label }),
            WebviewWindow: class { once() {} setFocus() {} },
        },
    };
    const navigator = {
        userAgent: 'Windows',
        locks: { request: async () => {} },
    };
    const window = {
        __TAURI__: tauri,
        __TAURI_INTERNALS__: {},
        navigator,
        eclyricsNdiFrameExporter: exporter,
        addEventListener(name, callback) {
            if (!windowListeners.has(name)) windowListeners.set(name, new Set());
            windowListeners.get(name).add(callback);
        },
        removeEventListener(name, callback) { windowListeners.get(name)?.delete(callback); },
        dispatchEvent(event) {
            for (const callback of windowListeners.get(event.type) || []) callback(event);
        },
    };

    vm.runInNewContext(bridgeSource, {
        window,
        navigator,
        document: { baseURI: 'https://example.test/' },
        URL,
        CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
        setTimeout,
        clearTimeout,
        console: { warn() {}, error() {} },
        BroadcastChannel: undefined,
    }, { filename: 'tauri-bridge.js' });

    return { bridge: window.eclyricsTauriBridge, invocations };
}

function loadBrowserBridge() {
    const window = {};
    vm.runInNewContext(bridgeSource, {
        window,
        navigator: {},
        console: { warn() {}, error() {} },
    }, { filename: 'tauri-bridge.js' });
    return window.eclyricsTauriBridge;
}

test('NDI frame bridge sends raw bytes with metadata headers', async () => {
    const { bridge, invocations } = loadBridge('text-prompter');
    const backing = new Uint8Array(24);
    const pixels = new Uint8Array(backing.buffer, 4, 16);

    const result = await bridge.pushNdiFrame('video', 'session-42', pixels, {
        width: 1920,
        height: 1080,
    });

    assert.equal(result, 'sent');
    assert.equal(invocations.length, 1);
    assert.equal(invocations[0][0], 'ndi_push_frame');
    assert.equal(invocations[0][1], pixels, 'the Uint8Array is passed as the raw invoke body');
    assert.deepEqual(JSON.parse(JSON.stringify(invocations[0][2])), {
        headers: {
            'x-eclyrics-ndi-kind': 'video',
            'x-eclyrics-ndi-session': 'session-42',
            'x-eclyrics-ndi-width': '1920',
            'x-eclyrics-ndi-height': '1080',
            'x-eclyrics-ndi-format': 'rgba',
        },
    });
});

test('NDI frame bridge defaults to 1080p when dimensions are omitted', async () => {
    const { bridge, invocations } = loadBridge('text-prompter');

    await bridge.pushNdiFrame('text', 'session-42', new Uint8Array(4));

    assert.equal(invocations[0][2].headers['x-eclyrics-ndi-width'], '1920');
    assert.equal(invocations[0][2].headers['x-eclyrics-ndi-height'], '1080');
});

test('NDI frame bridge preserves UYVY raw bytes and sends UYVY format metadata', async () => {
    const { bridge, invocations } = loadBridge('video-prompter');
    const pixels = new Uint8Array([0x10, 0x81, 0x82, 0x20]);

    assert.equal(await bridge.pushNdiFrame('video', 'session-uyvy', pixels, { format: 'uyvy' }), 'sent');
    assert.equal(invocations[0][0], 'ndi_push_frame');
    assert.equal(invocations[0][1], pixels, 'UYVY is sent as the existing raw IPC body');
    assert.equal(invocations[0][2].headers['x-eclyrics-ndi-format'], 'uyvy');
    assert.equal(invocations[0][2].headers['x-eclyrics-ndi-width'], '1920');
    assert.equal(invocations[0][2].headers['x-eclyrics-ndi-height'], '1080');
    assert.throws(
        () => bridge.pushNdiFrame('video', 'session-uyvy', pixels, { format: 'yuv' }),
        /frame format is invalid/i,
    );
    assert.equal(invocations.length, 1, 'unsupported formats do not reach native IPC');
});

test('browser bridge keeps the non-Tauri API and does not expose desktop NDI diagnostics', () => {
    const bridge = loadBrowserBridge();

    assert.equal(bridge.isTauri, false);
    for (const method of ['pushNdiFrame', 'getNdiDiagnostics', 'startNdiProfiling', 'stopNdiProfiling', 'reportNdiDiagnostics']) {
        assert.equal(bridge[method], undefined, `${method} stays unavailable to browser callers`);
    }
});

test('performance capture is unavailable in lyric controls and the desktop bridge', () => {
    const { bridge } = loadBridge('main');
    for (const method of ['getNdiDiagnostics', 'startNdiProfiling', 'stopNdiProfiling', 'reportNdiDiagnostics', 'mountNdiDiagnosticsControls']) {
        assert.equal(bridge[method], undefined);
    }
    for (const file of [
        'public/js/features/prompt-sharing/session.js',
        'public/js/features/image-lyrics/index.js',
        'public/js/features/video-lyrics/output.js',
    ]) {
        const source = fs.readFileSync(path.join(repoRoot, file), 'utf8');
        assert.doesNotMatch(source, /mountNdiDiagnosticsControls|Performance capture/i);
    }
});

test('NDI frame bridge rejects calls from the control window', () => {
    const { bridge, invocations } = loadBridge('main');
    const pixels = new Uint8Array(4);

    assert.throws(
        () => bridge.pushNdiFrame('text', 'session-42', pixels),
        /only be sent by a prompt output/i,
    );
    assert.equal(invocations.length, 0);
});
