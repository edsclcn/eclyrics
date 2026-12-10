const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const repoRoot = path.resolve(__dirname, '..');
const bridgeSource = fs.readFileSync(path.join(repoRoot, 'public/js/core/tauri-bridge.js'), 'utf8');

function loadBridge({ tauri = true, label = 'main', locks, webviewWindows = [], broadcastChannel = false } = {}) {
    const warnings = [];
    const window = { navigator: { userAgent: 'Windows NT 10.0' } };

    class TestWebviewWindow {
        constructor(windowLabel, options) {
            webviewWindows.push({ label: windowLabel, options });
        }

        once() {}

        setFocus() {}
    }

    class TestBroadcastChannel {
        addEventListener() {}
        postMessage() {}
    }

    if (tauri) {
        window.__TAURI_INTERNALS__ = {};
        window.__TAURI__ = {
            event: {
                listen: async () => () => {},
            },
            webviewWindow: {
                getCurrentWebviewWindow: () => ({ label }),
                WebviewWindow: TestWebviewWindow,
            },
        };
    }

    const navigator = { locks };
    const console = {
        warn: (...args) => warnings.push(args),
        error() {},
        log() {},
    };

    vm.runInNewContext(bridgeSource, {
        window,
        navigator,
        document: { baseURI: 'https://eclyrics.test/index.html' },
        URL,
        console,
        BroadcastChannel: broadcastChannel ? TestBroadcastChannel : undefined,
    });

    return { window, warnings };
}

test('website and native controller do not request a Web Lock', () => {
    let browserRequests = 0;
    const browserLocks = { request() { browserRequests += 1; return Promise.resolve(); } };
    const browser = loadBridge({ tauri: false, locks: browserLocks });
    assert.equal(browser.window.eclyricsTauriBridge.isTauri, false);
    assert.equal(browserRequests, 0);

    let controllerRequests = 0;
    const controllerLocks = { request() { controllerRequests += 1; return Promise.resolve(); } };
    const controller = loadBridge({ label: 'main', locks: controllerLocks });
    assert.equal(controller.window.eclyricsTauriBridge.isTauri, true);
    assert.equal(controllerRequests, 0);
});

test('each native output requests one distinct exclusive lock without blocking bridge startup', async () => {
    const labels = ['text-prompter', 'image-prompter', 'video-prompter'];
    const requests = [];
    const pendingAcquisitions = [];
    const openedWindows = [];
    const controller = loadBridge({ webviewWindows: openedWindows, broadcastChannel: true });

    controller.window.eclyricsTauriBridge.openTextOutput('/text-prompter.html');
    controller.window.eclyricsTauriBridge.openImageOutput('/image-prompter.html');
    controller.window.eclyricsTauriBridge.openVideoOutput('/video-prompter.html');

    assert.deepEqual(openedWindows.map(({ label, options }) => ({
        label,
        backgroundThrottling: options.backgroundThrottling,
    })), labels.map((label) => ({ label, backgroundThrottling: 'disabled' })));

    for (const label of labels) {
        const locks = {
            request(name, options, onAcquired) {
                requests.push({ label, name, options });
                const acquisition = onAcquired();
                let settled = false;
                void acquisition.then(() => { settled = true; });
                pendingAcquisitions.push(() => settled);
                return new Promise(() => {});
            },
        };
        const output = loadBridge({ label, locks });

        assert.equal(output.window.eclyricsTauriBridge.isTauri, true,
            `${label} bridge initialization should finish while lock acquisition is pending`);
        assert.equal(output.warnings.length, 0);
    }

    assert.equal(requests.length, labels.length);
    assert.deepEqual(requests.map(({ label }) => label), labels);
    assert.ok(requests.every(({ label, name }) => name.startsWith(`eclyrics-output-${label}-`)),
        'lock names retain the output label prefix and an instance suffix');
    assert.ok(requests.every(({ options }) => options.mode === 'exclusive'));
    await Promise.resolve();
    assert.ok(pendingAcquisitions.every((isSettled) => !isSettled()),
        'each output retains its lock until the WebView document is destroyed');
});

test('two WebViews with the same output label receive distinct exclusive lock names', () => {
    const requests = [];
    const locks = {
        request(name, options) {
            requests.push({ name, options });
            return new Promise(() => {});
        },
    };

    const firstOutput = loadBridge({ label: 'text-prompter', locks });
    const secondOutput = loadBridge({ label: 'text-prompter', locks });

    assert.equal(firstOutput.window.eclyricsTauriBridge.isTauri, true);
    assert.equal(secondOutput.window.eclyricsTauriBridge.isTauri, true);
    assert.equal(requests.length, 2);
    assert.ok(requests.every(({ name }) => name.startsWith('eclyrics-output-text-prompter-')),
        'both names retain the text output label prefix');
    assert.notEqual(requests[0].name, requests[1].name,
        'separate WebViews with one label must not contend for the same Web Lock');
    assert.ok(requests.every(({ options }) => options.mode === 'exclusive'));
});

test('missing Web Locks logs a warning and keeps the native output bridge available', () => {
    const output = loadBridge({ label: 'image-prompter' });

    assert.equal(output.window.eclyricsTauriBridge.isTauri, true);
    assert.equal(output.warnings.length, 1);
    assert.match(output.warnings[0][0], /output Web Lock unavailable/);
});

test('a rejected Web Lock request logs a warning without interrupting output startup', async () => {
    const locks = {
        request() {
            return Promise.reject(new Error('Web Lock request rejected'));
        },
    };
    const output = loadBridge({ label: 'video-prompter', locks });

    assert.equal(output.window.eclyricsTauriBridge.isTauri, true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(output.warnings.length, 1);
    assert.match(output.warnings[0][0], /output Web Lock unavailable/);
});
