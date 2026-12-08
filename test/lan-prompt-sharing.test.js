const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const repoRoot = path.resolve(__dirname, '..');
const viewerSource = fs.readFileSync(
    path.join(repoRoot, 'public/js/features/prompt-sharing/viewer.js'),
    'utf8',
);
const controllerSource = fs.readFileSync(
    path.join(repoRoot, 'public/js/features/prompt-sharing/session.js'),
    'utf8',
);

function read(relativePath) {
    return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

function makeElement() {
    const listeners = new Map();
    const toggledClasses = new Map();
    return {
        hidden: false,
        disabled: false,
        value: '',
        textContent: '',
        innerHTML: '',
        listeners,
        style: { removeProperty(name) { delete this[name]; } },
        classList: {
            toggle(name, value) { toggledClasses.set(name, value); },
            remove(...names) { for (const name of names) toggledClasses.set(name, false); },
        },
        addEventListener(name, listener) { listeners.set(name, listener); },
        setAttribute() {},
        focus() {},
        select() {},
        append(child) { this.innerHTML += child.textContent || child.innerHTML || ''; },
        replaceChildren(...children) {
            this.innerHTML = children.map(child => child.textContent || child.innerHTML || '').join('');
            this.textContent = '';
        },
        click() { listeners.get('click')?.({}); },
    };
}

function makeControllerHarness({ diagnostics } = {}) {
    const ids = [
        'share-text-prompt-btn',
        'share-text-prompt-dialog',
        'share-text-prompt-close',
        'share-text-prompt-backdrop',
        'share-text-prompt-address',
        'share-text-prompt-credential',
        'share-text-prompt-connect',
        'share-text-prompt-create',
        'share-text-prompt-copy',
        'share-text-prompt-revoke',
        'share-text-prompt-link',
        'share-text-prompt-status',
    ];
    const elements = new Map(ids.map((id) => [id, makeElement()]));
    const documentListeners = new Map();
    const windowListeners = new Map();
    const sockets = [];
    const timers = new Map();
    const timerHistory = new Map();
    let nextTimerId = 1;

    class MockWebSocket {
        static OPEN = 1;
        static CLOSING = 2;

        constructor(url) {
            this.url = url;
            this.readyState = 0;
            this.closed = false;
            this.listeners = new Map();
            this.sent = [];
            sockets.push(this);
        }

        addEventListener(name, listener) {
            const listeners = this.listeners.get(name) || [];
            listeners.push(listener);
            this.listeners.set(name, listeners);
        }

        emit(name, event = {}) {
            for (const listener of this.listeners.get(name) || []) listener(event);
        }

        open() {
            this.readyState = MockWebSocket.OPEN;
            this.emit('open');
        }

        send(value) { this.sent.push(JSON.parse(value)); }
        close() { this.closed = true; this.readyState = 3; }
        receive(message) { this.emit('message', { data: JSON.stringify(message) }); }
    }

    const window = {
        location: { origin: 'https://app.example' },
        addEventListener(name, listener) { windowListeners.set(name, listener); },
        setTimeout(callback, delay = 0) {
            const id = nextTimerId++;
            const timer = { callback, delay };
            timers.set(id, timer);
            timerHistory.set(id, timer);
            return id;
        },
        clearTimeout(id) { timers.delete(id); },
    };
    if (diagnostics) window.eclyricsLocalNetworkAccess = diagnostics;
    const document = {
        getElementById(id) { return elements.get(id) || null; },
        addEventListener(name, listener) { documentListeners.set(name, listener); },
    };
    const context = {
        window,
        document,
        WebSocket: MockWebSocket,
        URL,
        URLSearchParams,
        navigator: { clipboard: { writeText: async () => {} } },
    };
    vm.runInNewContext(controllerSource, context, { filename: 'session.js' });

    return {
        elements,
        documentListeners,
        sockets,
        window,
        timers,
        timerHistory,
        windowListeners,
        publish: window.eclyricsPromptSharing.publishPrompterSync,
        publishState: window.eclyricsPromptSharing.publishState,
        getShareState: window.eclyricsPromptSharing.getShareState,
        flushTimers() {
            const pending = [...timers.values()];
            timers.clear();
            for (const timer of pending) timer.callback();
        },
        fireTimeout(id) {
            const timer = timerHistory.get(id);
            assert.ok(timer, `timeout ${id} exists in timer history`);
            timers.delete(id);
            timer.callback();
        },
    };
}

function makeViewerHarness(hash, { diagnostics } = {}) {
    const token = 'a'.repeat(64);
    const credential = 'b'.repeat(64);
    const elements = new Map([
        ['share-prompt-status', makeElement()],
        ['share-prompt-status-message', makeElement()],
        ['share-prompt-connect', makeElement()],
        ['bgPrompter', makeElement()],
        ['prompter-content', makeElement()],
    ]);
    const windowListeners = new Map();
    const sockets = [];
    const timers = new Map();
    const timerHistory = new Map();
    let nextTimerId = 1;
    const storageAccesses = [];
    const firebaseAccesses = [];

    class MockWebSocket {
        static OPEN = 1;
        static CLOSING = 2;

        constructor(url) {
            this.url = url;
            this.readyState = 0;
            this.closed = false;
            this.listeners = new Map();
            sockets.push(this);
        }

        addEventListener(name, listener) {
            const listeners = this.listeners.get(name) || [];
            listeners.push(listener);
            this.listeners.set(name, listeners);
        }

        emit(name, event = {}) {
            for (const listener of this.listeners.get(name) || []) listener(event);
        }

        open() {
            this.readyState = MockWebSocket.OPEN;
            this.emit('open');
        }

        close() {
            this.closed = true;
            this.readyState = 3;
            this.emit('close');
        }

        receive(message) { this.emit('message', { data: JSON.stringify(message) }); }
    }

    const initialHash = hash ?? `#lan=${token}&endpoint=${encodeURIComponent('ws://192.168.1.50:8765')}`;
    const windowTarget = {
        location: {
            hash: initialHash,
        },
        addEventListener(name, listener) { windowListeners.set(name, listener); },
        setTimeout(callback, delay = 0) {
            const id = nextTimerId++;
            const timer = { callback, delay };
            timers.set(id, timer);
            timerHistory.set(id, timer);
            return id;
        },
        clearTimeout(id) { timers.delete(id); },
    };
    if (diagnostics) windowTarget.eclyricsLocalNetworkAccess = diagnostics;
    const window = new Proxy(windowTarget, {
        get(target, key) {
            if (['localStorage', 'sessionStorage', 'indexedDB'].includes(key)) {
                storageAccesses.push(String(key));
                return { getItem() {}, setItem() {}, put() {} };
            }
            return target[key];
        },
    });
    const document = {
        title: '',
        getElementById(id) { return elements.get(id) || null; },
        createElement() { return makeElement(); },
        createTextNode(textContent) { return { textContent }; },
    };
    class MockDOMParser {
        parseFromString(markup) {
            const textContent = String(markup).replace(/<[^>]*>/g, '');
            return { body: { childNodes: [{ nodeType: 3, textContent }] } };
        }
    }
    const firebase = new Proxy({}, {
        get(_target, key) {
            firebaseAccesses.push(String(key));
            return () => {};
        },
    });
    vm.runInNewContext(viewerSource, {
        window,
        document,
        WebSocket: MockWebSocket,
        DOMParser: MockDOMParser,
        Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
        URL,
        URLSearchParams,
        performance: { now: () => 1 },
        firebase,
        localStorage: { setItem() { storageAccesses.push('global localStorage'); } },
        sessionStorage: { setItem() { storageAccesses.push('global sessionStorage'); } },
    }, { filename: 'viewer.js' });

    return {
        token,
        credential,
        elements,
        sockets,
        timers,
        timerHistory,
        windowListeners,
        storageAccesses,
        firebaseAccesses,
        changeHash(nextHash) {
            window.location.hash = nextHash;
            windowListeners.get('hashchange')?.({});
        },
        fireTimeout(id) {
            const timer = timerHistory.get(id);
            assert.ok(timer, `timeout ${id} exists in timer history`);
            timers.delete(id);
            timer.callback();
        },
        pagehide() { windowListeners.get('pagehide')?.({}); },
    };
}

function textPrompt(html) {
    return {
        type: 'prompt',
        current: {
            html,
            currentIndex: 0,
            top: 0,
            fs: 48,
            cw: 1_920,
            ls: 'normal',
            lh: '1.2em',
            speed: 0.5,
            playing: false,
            theme: 'lyrics',
        },
    };
}

function makeDiagnosticRecorder() {
    const calls = [];
    return {
        calls,
        diagnostics: {
            queryPermissionState() { return Promise.resolve('granted'); },
            describeConnectionFailure(options) {
                calls.push(options);
                return Promise.resolve(`diagnosed ${options.reason}:${options.phase}`);
            },
        },
    };
}

test('LAN viewer has no Firebase or persistent-storage path and connects only after a button gesture', () => {
    const html = fs.readFileSync(path.join(repoRoot, 'public/share-prompter.html'), 'utf8');
    const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/gi)].map((match) => match[1]);
    assert.deepEqual(scripts, [
        'js/features/prompt-sharing/local-network-access.js?v=20261208-lna-connection-watchdog',
        'js/features/prompt-sharing/viewer.js?v=20261208-lna-connection-watchdog',
    ]);
    assert.doesNotMatch(viewerSource, /\b(?:firebase|localStorage|sessionStorage|indexedDB|fetch)\b/i);

    const viewer = makeViewerHarness();
    assert.equal(viewer.sockets.length, 0, 'loading the page must not open a local-network socket');
    assert.deepEqual(viewer.storageAccesses, []);
    assert.deepEqual(viewer.firebaseAccesses, []);

    viewer.elements.get('share-prompt-connect').click();
    assert.equal(viewer.sockets.length, 1, 'the explicit connect button starts the WebSocket');
    assert.equal(
        viewer.sockets[0].url,
        `ws://192.168.1.50:8765/viewer/${viewer.token}/ws`,
    );
    assert.equal(viewer.sockets[0].url.includes(viewer.credential), false);
    assert.deepEqual(viewer.storageAccesses, []);
    assert.deepEqual(viewer.firebaseAccesses, []);
});

test('Text viewer opens its WebSocket synchronously while the permission query is pending', () => {
    let queryCount = 0;
    const viewer = makeViewerHarness(undefined, {
        diagnostics: {
            queryPermissionState() {
                queryCount += 1;
                return new Promise(() => {});
            },
        },
    });

    viewer.elements.get('share-prompt-connect').click();

    assert.equal(queryCount, 1, 'the permission query starts from the explicit Connect handler');
    assert.equal(viewer.sockets.length, 1, 'the WebSocket is constructed before the permission query settles');
});

test('Text viewer times out before open, closes the socket, and allows retry', async () => {
    const recorder = makeDiagnosticRecorder();
    const viewer = makeViewerHarness(undefined, { diagnostics: recorder.diagnostics });
    const connect = viewer.elements.get('share-prompt-connect');

    connect.click();
    const [watchdogId] = viewer.timers.keys();
    assert.equal(viewer.timers.get(watchdogId).delay, 15_000);
    viewer.fireTimeout(watchdogId);
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(viewer.sockets[0].closed, true);
    assert.equal(viewer.elements.get('share-prompt-status-message').textContent, 'diagnosed timeout:connecting');
    assert.equal(connect.hidden, false);
    assert.equal(connect.disabled, false);
    assert.equal(connect.textContent, 'Retry connection');
    assert.deepEqual(recorder.calls.map(({ phase, context, reason }) => ({ phase, context, reason })), [
        { phase: 'connecting', context: 'viewer', reason: 'timeout' },
    ]);

    connect.click();
    assert.equal(viewer.sockets.length, 2, 'Retry starts a new socket attempt');
});

test('Text viewer times out after open without a prompt, closes, and allows retry', async () => {
    const recorder = makeDiagnosticRecorder();
    const viewer = makeViewerHarness(undefined, { diagnostics: recorder.diagnostics });
    const connect = viewer.elements.get('share-prompt-connect');
    connect.click();
    const beforeOpenWatchdog = [...viewer.timers.keys()][0];
    viewer.sockets[0].open();
    assert.equal(viewer.timers.has(beforeOpenWatchdog), false);
    const promptWatchdog = [...viewer.timers.keys()][0];
    viewer.fireTimeout(promptWatchdog);
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(viewer.sockets[0].closed, true);
    assert.equal(viewer.elements.get('share-prompt-status-message').textContent, 'diagnosed timeout:opened');
    assert.equal(connect.hidden, false);
    assert.equal(connect.disabled, false);
    assert.equal(connect.textContent, 'Retry connection');
    assert.deepEqual(recorder.calls.map(({ phase, context, reason }) => ({ phase, context, reason })), [
        { phase: 'opened', context: 'viewer', reason: 'timeout' },
    ]);

    connect.click();
    assert.equal(viewer.sockets.length, 2);
});

test('Text prompt receipt clears the watchdog and prevents stale timeout work', async () => {
    const recorder = makeDiagnosticRecorder();
    const viewer = makeViewerHarness(undefined, { diagnostics: recorder.diagnostics });
    const connect = viewer.elements.get('share-prompt-connect');
    connect.click();
    const socket = viewer.sockets[0];
    socket.open();
    const watchdogId = [...viewer.timers.keys()][0];
    socket.receive(textPrompt('<p>Active prompt</p>'));

    assert.equal(viewer.timers.size, 0, 'the first prompt clears the watchdog');
    viewer.fireTimeout(watchdogId);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(socket.closed, false);
    assert.match(viewer.elements.get('prompter-content').innerHTML, /Active prompt/);
    assert.deepEqual(recorder.calls, []);
});

test('Text viewer hashchange and pagehide make old watchdog callbacks harmless', async () => {
    for (const lifecycle of ['hashchange', 'pagehide']) {
        const recorder = makeDiagnosticRecorder();
        const viewer = makeViewerHarness(undefined, { diagnostics: recorder.diagnostics });
        const connect = viewer.elements.get('share-prompt-connect');
        connect.click();
        const staleWatchdog = [...viewer.timers.keys()][0];
        const oldSocket = viewer.sockets[0];

        if (lifecycle === 'hashchange') {
            viewer.changeHash(`#lan=${'e'.repeat(64)}&endpoint=${encodeURIComponent('ws://192.168.1.53:8765')}`);
            connect.click();
            assert.equal(viewer.sockets.length, 2);
        } else {
            viewer.pagehide();
        }

        viewer.fireTimeout(staleWatchdog);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(oldSocket.closed, true);
        if (lifecycle === 'hashchange') assert.equal(viewer.sockets[1].closed, false);
        assert.equal(recorder.calls.some(({ reason }) => reason === 'timeout'), false,
            `Text viewer ignores the stale ${lifecycle} timeout`);
    }
});

test('Text viewer connects to a valid hashchange after loading without a fragment', () => {
    const viewer = makeViewerHarness('');
    const connect = viewer.elements.get('share-prompt-connect');
    const content = viewer.elements.get('prompter-content');
    const nextToken = 'e'.repeat(64);
    const nextEndpoint = 'ws://192.168.1.53:8765';

    assert.equal(viewer.sockets.length, 0, 'an empty-fragment page does not connect automatically');
    viewer.changeHash(`#lan=${nextToken}&endpoint=${encodeURIComponent(nextEndpoint)}`);
    assert.equal(connect.hidden, false, 'Connect is available for the valid fragment');
    assert.equal(connect.disabled, false);
    assert.equal(connect.textContent, 'Connect to prompt');
    assert.match(viewer.elements.get('share-prompt-status-message').textContent, /link changed/i);

    connect.click();
    connect.click();
    assert.equal(viewer.sockets.length, 1, 'the valid hashchange opens only one socket');
    const socket = viewer.sockets[0];
    assert.equal(socket.url, `${nextEndpoint}/viewer/${nextToken}/ws`);
    socket.open();
    socket.receive(textPrompt('<p>Prompt from the new link</p>'));
    assert.match(content.innerHTML, /Prompt from the new link/);
});

test('Text viewer switches LAN links on hashchange and reconnects once after a button gesture', () => {
    const viewer = makeViewerHarness();
    const content = viewer.elements.get('prompter-content');
    const connect = viewer.elements.get('share-prompt-connect');
    const firstSocketUrl = `ws://192.168.1.50:8765/viewer/${viewer.token}/ws`;
    const nextToken = 'c'.repeat(64);
    const nextEndpoint = 'ws://192.168.1.52:9876';

    assert.equal(viewer.sockets.length, 0, 'fresh-page valid link does not auto-connect');
    connect.click();
    assert.equal(viewer.sockets.length, 1);
    const firstSocket = viewer.sockets[0];
    assert.equal(firstSocket.url, firstSocketUrl);
    firstSocket.open();
    firstSocket.receive(textPrompt('<p>First share lyrics</p>'));
    assert.match(content.innerHTML, /First share lyrics/);

    viewer.changeHash(`#lan=${nextToken}&endpoint=${encodeURIComponent(nextEndpoint)}`);
    assert.equal(firstSocket.closed, true, 'switching links closes the previous socket');
    assert.equal(content.innerHTML, '', 'switching links clears the previous lyric rendering');
    assert.equal(connect.hidden, false, 'a valid new link restores Connect');
    assert.equal(connect.disabled, false);
    assert.equal(connect.textContent, 'Connect to prompt');

    firstSocket.receive(textPrompt('<p>Late old-share lyrics</p>'));
    assert.equal(content.innerHTML, '', 'late messages from the old socket are ignored');

    connect.click();
    connect.click();
    assert.equal(viewer.sockets.length, 2, 'repeated clicks while connecting do not duplicate sockets');
    const nextSocket = viewer.sockets[1];
    assert.equal(nextSocket.url, `${nextEndpoint}/viewer/${nextToken}/ws`);
    nextSocket.open();
    nextSocket.receive(textPrompt('<p>Second share lyrics</p>'));
    assert.match(content.innerHTML, /Second share lyrics/);
});

test('Text viewer clears the active share and hides Connect when the fragment is removed or invalid', () => {
    const viewer = makeViewerHarness();
    const content = viewer.elements.get('prompter-content');
    const connect = viewer.elements.get('share-prompt-connect');
    connect.click();
    const socket = viewer.sockets[0];
    socket.open();
    socket.receive(textPrompt('<p>Visible lyrics</p>'));
    assert.match(content.innerHTML, /Visible lyrics/);

    viewer.changeHash('');
    assert.equal(socket.closed, true);
    assert.equal(content.innerHTML, '');
    assert.equal(connect.hidden, true);
    assert.equal(viewer.elements.get('share-prompt-status-message').textContent, 'This prompt link is invalid.');
    socket.receive(textPrompt('<p>Stale lyrics</p>'));
    assert.equal(content.innerHTML, '', 'removing the fragment prevents stale rendering');

    viewer.changeHash('#lan=invalid&endpoint=ws%3A%2F%2F192.168.1.50%3A8765');
    assert.equal(connect.hidden, true);
    assert.equal(viewer.elements.get('share-prompt-status-message').textContent, 'This prompt link is invalid.');
    assert.equal(viewer.sockets.length, 1, 'invalid fragment does not open another socket');
});

test('controller shares only token and private endpoint, publishes semantic state, and omits scroll frames while playing', () => {
    const harness = makeControllerHarness();
    const { elements, documentListeners, sockets, publish } = harness;
    const credential = 'c'.repeat(64);
    const token = 'd'.repeat(64);

    documentListeners.get('eclyrics-auth-changed')({
        detail: { user: { uid: 'signed-in-controller', isAnonymous: false } },
    });
    elements.get('share-text-prompt-address').value = '192.168.1.50:8765';
    elements.get('share-text-prompt-credential').value = credential;

    const prompt = {
        currentIndex: 3,
        top: 0,
        fs: 102,
        cw: 1444,
        ls: 'normal',
        lh: '1.2em',
        speed: 0.5,
        playing: false,
        theme: 'lyrics',
    };
    const html = '<p><span class="r">First lyric</span></p>';
    publish(prompt, html);

    elements.get('share-text-prompt-connect').click();
    assert.equal(sockets.length, 1);
    const controllerSocket = sockets[0];
    assert.equal(controllerSocket.url, 'ws://192.168.1.50:8765/controller');
    controllerSocket.open();
    assert.deepEqual(controllerSocket.sent[0], { type: 'authenticate', credential });

    controllerSocket.receive({ type: 'authenticated', active: false });
    elements.get('share-text-prompt-create').click();
    assert.deepEqual(controllerSocket.sent.at(-1), { type: 'create' });
    controllerSocket.receive({ type: 'created', token });

    const shareUrl = new URL(elements.get('share-text-prompt-link').value);
    const linkParams = new URLSearchParams(shareUrl.hash.slice(1));
    assert.equal(shareUrl.pathname, '/share-prompter.html');
    assert.deepEqual([...linkParams.keys()].sort(), ['endpoint', 'lan']);
    assert.equal(linkParams.get('lan'), token);
    assert.equal(linkParams.get('endpoint'), 'ws://192.168.1.50:8765');
    assert.equal(elements.get('share-text-prompt-link').value.includes(credential), false);

    harness.flushTimers();
    const semanticState = {
        html,
        currentIndex: 3,
        top: 0,
        fs: 102,
        cw: 1444,
        ls: 'normal',
        lh: '1.2em',
        speed: 0.5,
        playing: false,
        theme: 'lyrics',
    };
    assert.deepEqual(controllerSocket.sent.at(-1), { type: 'update', current: semanticState });
    const updatesBeforeScrollFrames = controllerSocket.sent.filter((message) => message.type === 'update').length;

    publish({ ...prompt, playing: true }, html);
    harness.flushTimers();
    const updatesAfterPlayStarts = controllerSocket.sent.filter((message) => message.type === 'update').length;
    assert.equal(updatesAfterPlayStarts, updatesBeforeScrollFrames + 1, 'play state is sent once');

    publish({ ...prompt, playing: true, top: -0.25 }, html);
    publish({ ...prompt, playing: true, top: -0.5 }, html);
    publish({ ...prompt, playing: true, top: -0.75 }, html);
    harness.flushTimers();
    assert.equal(
        controllerSocket.sent.filter((message) => message.type === 'update').length,
        updatesAfterPlayStarts,
        'frame-by-frame top changes while playing are rendered locally rather than broadcast',
    );

    publish({ ...prompt, playing: false, currentIndex: 4, top: -0.75 }, html);
    harness.flushTimers();
    assert.deepEqual(controllerSocket.sent.at(-1), {
        type: 'update',
        current: { ...semanticState, currentIndex: 4, top: -0.75 },
    }, 'the controller publishes the current semantic position when paused');
});

test('Text controller opens then closes before authentication with a credential-specific diagnosis', async () => {
    const diagnosticMessage = 'The helper connection opened but closed before the controller credential was accepted. Check the 64-character helper credential and the helper output, then reconnect.';
    let queryCount = 0;
    const harness = makeControllerHarness({
        diagnostics: {
            queryPermissionState() {
                queryCount += 1;
                return Promise.resolve('granted');
            },
            describeConnectionFailure({ phase, context }) {
                assert.equal(phase, 'opened');
                assert.equal(context, 'controller');
                return Promise.resolve(diagnosticMessage);
            },
        },
    });
    const { elements, documentListeners, sockets } = harness;
    documentListeners.get('eclyrics-auth-changed')({
        detail: { user: { uid: 'signed-in-controller', isAnonymous: false } },
    });
    elements.get('share-text-prompt-address').value = '192.168.1.50:8765';
    elements.get('share-text-prompt-credential').value = 'f'.repeat(64);

    elements.get('share-text-prompt-connect').click();
    assert.equal(sockets.length, 1, 'Connect constructs the WebSocket without waiting for permission diagnostics');
    assert.equal(queryCount, 1);
    sockets[0].open();
    sockets[0].emit('close');
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(elements.get('share-text-prompt-status').textContent, diagnosticMessage);
});

test('Text controller watchdog diagnoses a connection that never opens', async () => {
    const recorder = makeDiagnosticRecorder();
    const harness = makeControllerHarness({ diagnostics: recorder.diagnostics });
    harness.documentListeners.get('eclyrics-auth-changed')({
        detail: { user: { uid: 'signed-in-controller', isAnonymous: false } },
    });
    harness.elements.get('share-text-prompt-address').value = '192.168.1.50:8765';
    harness.elements.get('share-text-prompt-credential').value = 'a'.repeat(64);

    harness.elements.get('share-text-prompt-connect').click();
    const [watchdogId] = harness.timers.keys();
    assert.equal(harness.timers.get(watchdogId).delay, 15_000);
    harness.fireTimeout(watchdogId);
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(harness.sockets[0].closed, true);
    assert.deepEqual(recorder.calls.map(({ phase, context, reason }) => ({ phase, context, reason })), [
        { phase: 'connecting', context: 'controller', reason: 'timeout' },
    ]);
    assert.equal(harness.elements.get('share-text-prompt-status').textContent, 'diagnosed timeout:connecting');
});

test('Text controller watchdog diagnoses an opened socket that never authenticates', async () => {
    const recorder = makeDiagnosticRecorder();
    const harness = makeControllerHarness({ diagnostics: recorder.diagnostics });
    harness.documentListeners.get('eclyrics-auth-changed')({
        detail: { user: { uid: 'signed-in-controller', isAnonymous: false } },
    });
    harness.elements.get('share-text-prompt-address').value = '192.168.1.50:8765';
    harness.elements.get('share-text-prompt-credential').value = 'b'.repeat(64);

    harness.elements.get('share-text-prompt-connect').click();
    const initialWatchdog = [...harness.timers.keys()][0];
    harness.sockets[0].open();
    assert.equal(harness.timers.has(initialWatchdog), false, 'opening the socket replaces the no-open watchdog');
    const authenticationWatchdog = [...harness.timers.keys()][0];
    assert.equal(harness.timers.get(authenticationWatchdog).delay, 15_000);
    harness.fireTimeout(authenticationWatchdog);
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(harness.sockets[0].closed, true);
    assert.deepEqual(recorder.calls.map(({ phase, context, reason }) => ({ phase, context, reason })), [
        { phase: 'opened', context: 'controller', reason: 'timeout' },
    ]);
    assert.equal(harness.elements.get('share-text-prompt-status').textContent, 'diagnosed timeout:opened');
});

test('Text controller clears its watchdog after authentication and helper errors', () => {
    for (const response of [
        { type: 'authenticated', active: false },
        { type: 'error', message: 'The helper rejected the credential.' },
    ]) {
        const recorder = makeDiagnosticRecorder();
        const harness = makeControllerHarness({ diagnostics: recorder.diagnostics });
        harness.documentListeners.get('eclyrics-auth-changed')({
            detail: { user: { uid: 'signed-in-controller', isAnonymous: false } },
        });
        harness.elements.get('share-text-prompt-address').value = '192.168.1.50:8765';
        harness.elements.get('share-text-prompt-credential').value = 'c'.repeat(64);
        harness.elements.get('share-text-prompt-connect').click();
        harness.sockets[0].open();
        harness.sockets[0].receive(response);

        assert.equal(harness.timers.size, 0, `${response.type} clears the authentication watchdog`);
        assert.deepEqual(recorder.calls, [], `${response.type} is not diagnosed as a timeout`);
    }
});

test('replacing the Text helper connection makes the previous watchdog harmless', async () => {
    const recorder = makeDiagnosticRecorder();
    const harness = makeControllerHarness({ diagnostics: recorder.diagnostics });
    harness.documentListeners.get('eclyrics-auth-changed')({
        detail: { user: { uid: 'signed-in-controller', isAnonymous: false } },
    });
    const credential = 'd'.repeat(64);
    harness.elements.get('share-text-prompt-address').value = '192.168.1.50:8765';
    harness.elements.get('share-text-prompt-credential').value = credential;
    harness.elements.get('share-text-prompt-connect').click();
    const staleWatchdog = [...harness.timers.keys()][0];
    const firstSocket = harness.sockets[0];

    harness.window.eclyricsPromptSharing.connect('192.168.1.51:8765', credential);
    const currentWatchdog = [...harness.timers.keys()][0];
    const currentSocket = harness.sockets[1];
    assert.equal(firstSocket.closed, true);
    assert.notEqual(staleWatchdog, currentWatchdog);

    harness.fireTimeout(staleWatchdog);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(currentSocket.closed, false);
    assert.deepEqual(recorder.calls, [], 'the cleared connection cannot publish a stale timeout diagnosis');

    harness.fireTimeout(currentWatchdog);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(recorder.calls.map(({ phase, context, reason }) => ({ phase, context, reason })), [
        { phase: 'connecting', context: 'controller', reason: 'timeout' },
    ]);
});

test('Text prompt updates cannot overwrite an active Image share', () => {
    const harness = makeControllerHarness();
    const { elements, documentListeners, sockets, publish, publishState, getShareState } = harness;
    const credential = 'c'.repeat(64);
    const token = 'd'.repeat(64);
    const html = '<p>Text prompt</p>';

    documentListeners.get('eclyrics-auth-changed')({
        detail: { user: { uid: 'signed-in-controller', isAnonymous: false } },
    });
    elements.get('share-text-prompt-address').value = '192.168.1.50:8765';
    elements.get('share-text-prompt-credential').value = credential;
    publish({ currentIndex: 0, theme: 'lyrics' }, html);
    elements.get('share-text-prompt-connect').click();
    sockets[0].open();
    sockets[0].receive({ type: 'authenticated', active: false });
    elements.get('share-text-prompt-create').click();
    sockets[0].receive({ type: 'created', token });
    harness.flushTimers();

    const imageState = {
        kind: 'image',
        mediaAssetId: 'e'.repeat(64),
        blank: false,
        currentIndex: 2,
        scrollTop: 64,
        speed: 1.5,
        playing: true,
        revision: 1,
    };
    publishState(imageState);
    const updatesBeforeText = sockets[0].sent.filter(message => message.type === 'update').length;

    publish({ currentIndex: 1, theme: 'bw' }, '<p>New Text prompt</p>');
    harness.flushTimers();

    assert.equal(getShareState().activeKind, 'image');
    assert.equal(sockets[0].sent.filter(message => message.type === 'update').length, updatesBeforeText);
    assert.deepEqual(sockets[0].sent.at(-1), { type: 'update', current: imageState });
});

test('Text sharing dialog explains the Windows helper and same-subnet setup', () => {
    const textLyrics = read('public/modules/text-lyrics.html');
    const download = /<a\b(?=[^>]*\bid="share-text-prompt-download-helper")(?=[^>]*\bhref="([^"]+)")[^>]*>([\s\S]*?)<\/a>/i.exec(textLyrics);

    assert.ok(download, 'the Text share dialog has a helper download link');
    assert.equal(
        download[1],
        'https://github.com/edsclcn/eclyrics/actions/workflows/desktop-review.yml',
    );
    assert.match(download[2], /Open Windows review workflow artifacts/);
    assert.match(textLyrics, /the helper is not attached to a public release yet/i);
    assert.match(textLyrics, /Share the Text prompt with devices on the same local subnet/i);
    assert.match(textLyrics, /Run the Windows helper on this PC first/i);
    assert.match(textLyrics, /If Windows Firewall asks, allow it on the Private network/i);
    assert.match(textLyrics, /Choose the interface on the same subnet as the viewers/i);
    assert.match(textLyrics, /per-process credential/i);
    assert.match(textLyrics, /Viewers do not need Google sign-in; up to two can connect at once/i);
    assert.match(textLyrics, /Revoke the link or stop the helper to end sharing/i);
});

test('Windows review and release workflows build and publish the helper at the linked artifact path', () => {
    const reviewWorkflow = read('.github/workflows/desktop-review.yml');
    const releaseWorkflow = read('.github/workflows/desktop-release.yml');
    const helperReadme = read('desktop/lan-host/README.md');
    const cargoManifest = read('desktop/lan-host/Cargo.toml');
    const helperArtifact = 'desktop/lan-host/target/x86_64-pc-windows-msvc/release/eclyrics-lan-share-host.exe';

    assert.ok(fs.existsSync(path.join(repoRoot, 'desktop/lan-host/Cargo.lock')),
        'locked helper builds have a committed lockfile');
    assert.match(cargoManifest, /if-addrs = "0\.15"/,
        'the helper uses the interface-detection dependency needed for subnet selection');
    assert.match(reviewWorkflow, /runs-on: windows-latest/);
    assert.match(reviewWorkflow,
        /cargo build --locked --release --target x86_64-pc-windows-msvc --manifest-path desktop\/lan-host\/Cargo\.toml/);
    assert.ok(reviewWorkflow.includes(`name: Upload LAN sharing helper artifact`));
    assert.ok(reviewWorkflow.includes(`path: ${helperArtifact}`));
    assert.match(reviewWorkflow, /if-no-files-found: error/);
    assert.match(reviewWorkflow, /name: ec-lyrics-windows-lan-helper-\$\{\{ github\.run_number \}\}/);
    assert.match(releaseWorkflow,
        /cargo build --locked --release --target x86_64-pc-windows-msvc --manifest-path desktop\/lan-host\/Cargo\.toml/);
    assert.match(releaseWorkflow,
        /gh release upload \$env:RELEASE_TAG 'desktop\/lan-host\/target\/x86_64-pc-windows-msvc\/release\/eclyrics-lan-share-host\.exe' --clobber/);
    assert.match(helperReadme, /releases\/latest\/download\/eclyrics-lan-share-host\.exe/);
    assert.ok(helperReadme.includes(helperArtifact));
});

test('helper source retains partial-bind continuation and all-bind-failed error policy', () => {
    const helperSource = read('desktop/lan-host/src/main.rs');
    const bindLoopStart = helperSource.indexOf('let mut started_listeners = 0;');
    const bindLoopEnd = helperSource.indexOf('if started_listeners == 0 {', bindLoopStart);
    assert.ok(bindLoopStart >= 0 && bindLoopEnd > bindLoopStart,
        'startup exposes a listener loop and a no-listener guard');

    const bindLoop = helperSource.slice(bindLoopStart, bindLoopEnd);
    assert.match(bindLoop,
        /Err\(error\) => \{[\s\S]*?if explicit_bind \{\s*return Err\(message\);\s*\}\s*eprintln!\("Skipped interface: \{message\}"\);\s*continue;/,
        'a failed default interface bind is skipped while an explicit bind fails immediately');
    assert.match(helperSource,
        /if started_listeners == 0 \{\s*return Err\("Could not listen on any detected RFC1918 IPv4 interface\."\.to_string\(\)\);\s*\}/,
        'startup returns an error only when no detected private interface listener started');
});
