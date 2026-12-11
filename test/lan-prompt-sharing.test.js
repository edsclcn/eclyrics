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
        checked: false,
        nextElementSibling: { textContent: '' },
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

function makeControllerHarness(createHost, { tauri = false, openNdiRuntimePage = async () => {} } = {}) {
    const elements = new Map();
    const documentListeners = new Map();
    const windowListeners = new Map();
    const window = {
        location: { origin: 'https://app.example' },
        eclyricsTauriBridge: { isTauri: tauri, listOutputMonitors: async () => [], openNdiRuntimePage },
        eclyricsPromptShareEndpoint: 'https://signaling.example',
        eclyricsPromptRTC: { createHost },
        setTimeout, clearTimeout,
        setInterval: () => 1, clearInterval: () => {},
        addEventListener(name, listener) { windowListeners.set(name, listener); },
    };
    const document = {
        getElementById(id) {
            if (!elements.has(id)) elements.set(id, makeElement());
            return elements.get(id);
        },
        createElement() { return {value:'',textContent:''}; },
        addEventListener(name, listener) { documentListeners.set(name, listener); },
        dispatchEvent() {},
    };
    vm.runInNewContext(controllerSource, {window, document, URL, URLSearchParams, CustomEvent: class {}});
    return {elements, documentListeners, windowListeners, window, publish: window.eclyricsPromptSharing.publishPrompterSync};
}

function makeViewerHarness(hash, { diagnostics, rtcCalls, startTime = 10_000 } = {}) {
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
    let clock = startTime;
    let parseCount = 0;
    const animationFrames = new Map();
    let nextAnimationFrame = 1;
    elements.get('prompter-content').scrollHeight = 1080;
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
            const timer = { callback, delay, dueAt: clock + delay };
            timers.set(id, timer);
            timerHistory.set(id, timer);
            return id;
        },
        clearTimeout(id) { timers.delete(id); },
    };
    if (diagnostics) windowTarget.eclyricsLocalNetworkAccess = diagnostics;
    if (rtcCalls) {
        windowTarget.eclyricsPromptShareEndpoint = 'https://signaling.example';
        windowTarget.eclyricsPromptRTC = {
            connectViewer(options) {
                rtcCalls.push(options);
                return new MockWebSocket('rtc-facade');
            },
        };
    }
    class TestDate extends Date {
        static now() { return clock; }
    }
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
            ++parseCount;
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
        Date: TestDate,
        performance: { now: () => clock },
        requestAnimationFrame(callback) {
            const id = nextAnimationFrame++;
            animationFrames.set(id, callback);
            return id;
        },
        cancelAnimationFrame(id) { animationFrames.delete(id); },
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
            clock = Math.max(clock, timer.dueAt);
            timer.callback();
        },
        advanceTime(amount) { clock += amount; },
        runAnimationFrame(amount) {
            clock += amount;
            const [id, callback] = animationFrames.entries().next().value || [];
            assert.ok(callback, 'an animation frame is scheduled');
            animationFrames.delete(id);
            callback(clock);
        },
        get parsedPrompts() { return parseCount; },
        now() { return clock; },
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
    const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/gi)].map((match) => match[1].split('?')[0]);
    assert.deepEqual(scripts, [
        'js/features/prompt-sharing/local-network-access.js',
        'js/features/prompt-sharing/rtc-config.js',
        'js/features/prompt-sharing/rtc-transport.js',
        'js/features/prompt-sharing/viewer.js',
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

test('Browser viewer connects automatically using the configured service and closes on revoke', () => {
    const rtcCalls = [];
    const room = 'a'.repeat(64);
    const viewerKey = 'b'.repeat(64);
    const viewer = makeViewerHarness(`#room=${room}&key=${viewerKey}`, { rtcCalls });
    assert.equal(rtcCalls.length, 1);
    assert.equal(rtcCalls[0].endpoint, 'https://signaling.example');
    assert.equal(rtcCalls[0].room, room);
    assert.equal(rtcCalls[0].viewerKey, viewerKey);
    viewer.sockets[0].receive({ type: 'revoked' });
    assert.equal(viewer.sockets[0].closed, true);
    assert.deepEqual(viewer.storageAccesses, []);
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
    assert.equal(viewer.timers.get(watchdogId).delay, 12_000);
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
    viewer.advanceTime(45_000);
    viewer.fireTimeout(watchdogId);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(socket.closed, false);
    assert.match(viewer.elements.get('prompter-content').innerHTML, /Active prompt/);
    assert.deepEqual(recorder.calls, []);
});

test('Text viewer limits endpoint fallback to one 45-second connection deadline', async () => {
    const endpoints = Array.from({ length: 16 }, (_, index) => `ws://192.168.1.${50 + index}:8765`);
    const hash = `#lan=${'a'.repeat(64)}&${endpoints.map(endpoint => `endpoint=${encodeURIComponent(endpoint)}`).join('&')}`;
    const viewer = makeViewerHarness(hash);

    viewer.elements.get('share-prompt-connect').click();
    for (let attempt = 0; attempt < 16; attempt += 1) {
        const timerId = [...viewer.timers.keys()][0];
        assert.ok(timerId, `attempt ${attempt + 1} has a connection deadline timer`);
        viewer.fireTimeout(timerId);
        await new Promise(resolve => setImmediate(resolve));
    }

    assert.equal(viewer.now(), 52_000, 'the deadline ends within 45 seconds of the first attempt');
    assert.equal(viewer.sockets.length, 16, 'fallback stops instead of starting another socket after the deadline');
    assert.equal(viewer.sockets[15].closed, true, 'the last timed-out socket is closed');
    assert.equal(viewer.elements.get('share-prompt-connect').disabled, false, 'the viewer can retry after timing out');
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

async function flushAsync(turns = 6) {
    for (let index = 0; index < turns; index += 1) await new Promise(resolve => setImmediate(resolve));
}

function signInAndOpenShare(harness) {
    harness.documentListeners.get('eclyrics-auth-changed')({
        detail: { user: { uid: 'signed-in-controller', isAnonymous: false, getIdToken: async () => 'firebase-token' } },
    });
    harness.elements.get('send-prompter-btn').click();
    harness.elements.get('text-broadcast-select-link').checked = true;
}

test('Text creates an RTC link only after Start selected outputs and closes it on sign-out', async () => {
    const calls = [];
    const input = [];
    let closed = false;
    const harness = makeControllerHarness(async options => {
        calls.push(options);
        return {room:'a'.repeat(64),viewerKey:'b'.repeat(64),publish(value) {input.push(value);},close() {closed = true;}};
    });
    harness.publish({currentIndex:3,top:0,fs:102,cw:1444,ls:'normal',lh:'1.2em',speed:0.5,playing:false,theme:'lyrics'}, '<p>First lyric</p>');
    signInAndOpenShare(harness);
    assert.equal(calls.length, 0);
    harness.elements.get('text-broadcast-apply').click();
    await flushAsync();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].idToken, 'firebase-token');
    assert.equal(input[0].html, '<p>First lyric</p>');
    const link = new URL(harness.elements.get('share-text-prompt-link').value);
    assert.equal(new URLSearchParams(link.hash.slice(1)).get('key'), 'b'.repeat(64));
    assert.doesNotMatch(link.href, /firebase-token|signaling.example/);
    harness.elements.get('send-prompter-btn').click();
    const linkChoice = harness.elements.get('text-broadcast-select-link');
    assert.equal(linkChoice.checked, true, 'the active Text link appears selected when reopening the chooser');
    assert.equal(linkChoice.disabled, true, 'the active Text link is protected from accidental toggles');
    assert.equal(linkChoice.nextElementSibling.textContent, 'On', 'Text uses the same Add/On label as other modes');
    harness.documentListeners.get('eclyrics-auth-changed')({detail: {user: null}});
    assert.equal(closed, true);
});
test('Text publishes pause and explicit seek immediately', async () => {
    const sent = [];
    const harness = makeControllerHarness(async () => ({
        room: 'a'.repeat(64), viewerKey: 'b'.repeat(64), publish(state) { sent.push(state); }, close() {},
    }));
    const { current } = textPrompt('<p>Lyric</p>');
    harness.publish(current, current.html);
    signInAndOpenShare(harness);
    harness.elements.get('text-broadcast-apply').click();
    await flushAsync();

    harness.publish({ ...current, playing: true, sampledAt: 200 }, current.html);
    assert.equal(sent.length, 2, 'play publishes in the same turn');
    harness.publish({ ...current, top: -3, playing: true, sampledAt: 230, seekVersion: 1 }, current.html);
    assert.equal(sent.length, 3, 'a seek while playing publishes in the same turn');
    harness.publish({ ...current, top: -4, playing: false, sampledAt: 240, seekVersion: 1 }, current.html);
    assert.equal(sent.length, 4, 'pause publishes in the same turn');
    assert.equal(sent.at(-1).sampledAt, 240);
    assert.equal(sent.at(-1).playing, false);
});

test('Text viewer freezes a slightly late pause and honors an explicit seek without parsing lyrics again', () => {
    const room = 'a'.repeat(64);
    const key = 'b'.repeat(64);
    const h = makeViewerHarness(`#room=${room}&key=${key}`, { rtcCalls: [] });
    const socket = h.sockets[0];
    socket.open();
    const message = textPrompt('<p>Lyric</p>');
    const top = () => Number.parseFloat(h.elements.get('prompter-content').style.top);
    const send = data => socket.receive({ ...message, current: { ...message.current, ...data } });
    send({ playing: true, speed: 1, sampledAt: h.now() - 50, seekVersion: 0 });
    assert.equal(top(), -3, 'the playing anchor predicts up to its arrival time');
    h.runAnimationFrame(100);
    assert.equal(top(), -9);

    send({ top: -5, speed: 1, sampledAt: h.now() - 60, seekVersion: 0 });
    assert.equal(top(), -9, 'late pause keeps the already displayed position');
    send({ top: -2, speed: 1, seekVersion: 1 });
    assert.equal(top(), -2, 'a manual backward seek is applied even without a timestamp');
    assert.equal(h.parsedPrompts, 1, 'the same lyrics are sanitized only once');
});

test('desktop Text Broadcast links use the deployed viewer while browser links keep their origin', async () => {
    const createHost = async () => ({
        room: 'a'.repeat(64),
        viewerKey: 'b'.repeat(64),
        publish() {},
        close() {},
    });
    const createTextLink = async tauri => {
        const harness = makeControllerHarness(createHost, {tauri});
        harness.publish({currentIndex:0,top:0,fs:102,cw:1444,ls:'normal',lh:'1.2em',speed:0.5,playing:false,theme:'lyrics'}, '<p>Opening lyric</p>');
        signInAndOpenShare(harness);
        harness.elements.get('text-broadcast-apply').click();
        await flushAsync();
        return new URL(harness.elements.get('share-text-prompt-link').value);
    };

    const browserLink = await createTextLink(false);
    const desktopLink = await createTextLink(true);
    assert.equal(browserLink.origin, 'https://app.example');
    assert.equal(browserLink.pathname, '/share-prompter.html');
    assert.equal(desktopLink.origin, 'https://eclyrics.web.app');
    assert.equal(desktopLink.pathname, '/share-prompter.html');
});

test('NDI Runtime link opens normally in a browser and uses the Tauri system-browser command in desktop', async () => {
    let browserOpens = 0;
    const browser = makeControllerHarness(async () => ({}), {
        openNdiRuntimePage: async () => { browserOpens += 1; },
    });
    const browserEvent = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    browser.elements.get('text-broadcast-ndi-runtime').listeners.get('click')(browserEvent);
    await flushAsync();
    assert.equal(browserEvent.defaultPrevented, false, 'browser keeps the normal anchor navigation');
    assert.equal(browserOpens, 0, 'browser does not call a native command');

    let desktopOpens = 0;
    const desktop = makeControllerHarness(async () => ({}), {
        tauri: true,
        openNdiRuntimePage: async () => { desktopOpens += 1; },
    });
    const desktopEvent = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    desktop.elements.get('text-broadcast-ndi-runtime').listeners.get('click')(desktopEvent);
    await flushAsync();
    assert.equal(desktopEvent.defaultPrevented, true, 'Tauri intercepts the link');
    assert.equal(desktopOpens, 1, 'Tauri asks the native bridge to open the system browser');
});

test('Windows review workflow builds the app without requiring a separate sharing helper', () => {
    const reviewWorkflow = read('.github/workflows/desktop-review.yml');
    const releaseWorkflow = read('.github/workflows/desktop-release.yml');
    const cargoManifest = read('desktop/lan-host/Cargo.toml');
    const helperArtifact = 'desktop/lan-host/target/x86_64-pc-windows-msvc/release/eclyrics-lan-share-host.exe';

    assert.ok(fs.existsSync(path.join(repoRoot, 'desktop/lan-host/Cargo.lock')),
        'locked helper builds have a committed lockfile');
    assert.match(cargoManifest, /if-addrs = "0\.15"/,
        'legacy helper source remains available without being part of this feature');
    assert.match(reviewWorkflow, /runs-on: windows-latest/);
    assert.doesNotMatch(reviewWorkflow,
        /cargo build --locked --release --target x86_64-pc-windows-msvc --manifest-path desktop\/lan-host\/Cargo\.toml/);
    assert.doesNotMatch(reviewWorkflow, /Upload LAN sharing helper artifact/);
    assert.equal(reviewWorkflow.includes(helperArtifact), false);
    assert.doesNotMatch(reviewWorkflow, /ec-lyrics-windows-lan-helper-/);
    assert.match(reviewWorkflow, /EC_LYRICS_SHARE_ENDPOINT/,
        'the app review build configures the existing prompt-sharing service');

    assert.match(releaseWorkflow, /releaseDraft: true/);
    assert.doesNotMatch(releaseWorkflow,
        /cargo build --locked --release --target x86_64-pc-windows-msvc --manifest-path desktop\/lan-host\/Cargo\.toml/);
    assert.doesNotMatch(releaseWorkflow, /gh release upload[^\n]*eclyrics-lan-share-host\.exe/);
    assert.match(releaseWorkflow, /releases\?per_page=100/);
    assert.match(releaseWorkflow,
        /\.tag_name -eq \$env:RELEASE_TAG -and \$_\.draft/,
        'the workflow resolves the requested draft release from the release list');
    assert.match(releaseWorkflow, /\$release\.upload_url/,
        'the upload targets the resolved draft release');
    assert.match(releaseWorkflow, /EC-Lyrics-Windows-Setup\.exe/,
        'the workflow replaces the stable installer asset');
    assert.match(releaseWorkflow, /eclyrics-lan-share-host\.exe/,
        'the workflow removes any old helper asset');
    assert.match(releaseWorkflow, /Invoke-RestMethod -Method Delete/);
    assert.match(releaseWorkflow, /Invoke-RestMethod -Method Post/);
    assert.match(releaseWorkflow, /Get-FileHash -Algorithm SHA256/);
    assert.match(releaseWorkflow, /\$uploadedAsset\.digest -ne \$expectedDigest/);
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
