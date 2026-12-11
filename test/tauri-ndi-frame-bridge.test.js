const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const bridgeSource = fs.readFileSync(
    path.resolve(__dirname, '../public/js/core/tauri-bridge.js'),
    'utf8',
);

function loadBridge(label) {
    const invocations = [];
    const tauri = {
        core: {
            invoke(...args) {
                invocations.push(args);
                return Promise.resolve('sent');
            },
        },
        event: {
            listen: async () => () => {},
            emitTo: async () => {},
        },
        webviewWindow: {
            getCurrentWebviewWindow: () => ({ label }),
            WebviewWindow: class {},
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
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() {},
    };

    vm.runInNewContext(bridgeSource, {
        window,
        navigator,
        console: { warn() {}, error() {} },
        BroadcastChannel: undefined,
    }, { filename: 'tauri-bridge.js' });

    return { bridge: window.eclyricsTauriBridge, invocations };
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

test('NDI frame bridge rejects calls from the control window', () => {
    const { bridge, invocations } = loadBridge('main');
    const pixels = new Uint8Array(4);

    assert.throws(
        () => bridge.pushNdiFrame('text', 'session-42', pixels),
        /only be sent by a prompt output/i,
    );
    assert.equal(invocations.length, 0);
});
