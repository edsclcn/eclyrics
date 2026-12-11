const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const repoRoot = path.resolve(__dirname, '..');
const read = relativePath => fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');

function makeElement() {
    const listeners = new Map();
    return {
        hidden: false,
        disabled: false,
        textContent: '',
        style: {},
        children: [],
        listeners,
        classList: { toggle() {} },
        addEventListener(name, listener) {
            const group = listeners.get(name) || [];
            group.push(listener);
            listeners.set(name, group);
        },
        emit(name, event = {}) {
            for (const listener of listeners.get(name) || []) listener(event);
        },
        click() { this.emit('click'); },
        setAttribute() {},
        replaceChildren(...children) { this.children = children; },
        append(child) { this.children.push(child); },
        get scrollHeight() { return 1500; },
        getBoundingClientRect() { return { width: 1920, height: 1080 }; },
        close() { this.closed = true; },
    };
}

function makeViewerHarness(kind, hash, { fetchImpl, diagnostics, startTime = 10_000 } = {}) {
    const token = 'a'.repeat(64);
    const assetId = 'b'.repeat(64);
    const ids = kind === 'image'
        ? ['image-share-stage', 'image-share-content', 'image-share-status-panel', 'image-share-status', 'image-share-connect']
        : ['video-prompter-start', 'video-share-status-panel', 'video-share-status', 'video-share-connect', 'video-prompter-stage'];
    const elements = new Map(ids.map(id => [id, makeElement()]));
    const storageAccesses = [];
    const firebaseAccesses = [];
    const windowListeners = new Map();
    const sockets = [];
    const timers = new Map();
    const timerHistory = new Map();
    let nextTimerId = 1;
    let clock = startTime;
    const appliedVideoStates = [];
    const playbackSyncs = [];
    const videoStages = [];
    const releasedFonts = [];
    const registeredFonts = [];
    const fetchCalls = [];
    let animationFrameId = 0;

    class MockWebSocket {
        static OPEN = 1;
        static CLOSING = 2;

        constructor(url) {
            this.url = url;
            this.readyState = 0;
            this.listeners = new Map();
            this.closed = false;
            sockets.push(this);
        }

        addEventListener(name, listener) {
            const group = this.listeners.get(name) || [];
            group.push(listener);
            this.listeners.set(name, group);
        }

        emit(name, event = {}) {
            for (const listener of this.listeners.get(name) || []) listener(event);
        }

        close() { this.closed = true; this.readyState = MockWebSocket.CLOSING; }
        open() { this.readyState = MockWebSocket.OPEN; this.emit('open'); }
        receive(message) { this.emit('message', { data: JSON.stringify(message) }); }
    }

    const defaultHash = `#lan=${token}&endpoint=${encodeURIComponent('ws://192.168.1.50:8765')}`;
    const pageLocation = { hash: hash ?? defaultHash, href: `https://lyrics.example/share-${kind}-prompter.html` };
    const windowTarget = {
        location: pageLocation,
        innerWidth: 1920,
        innerHeight: 1080,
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
    if (kind === 'video') {
        windowTarget.eclyricsVideoStage = {
            validate: () => true,
            create: () => {
                const videoStage = {
                    destroyed: false,
                update: async state => { appliedVideoStates.push(state); return true; },
                syncPlayback: playback => playbackSyncs.push(playback),
                play: async () => {},
                    destroy() { this.destroyed = true; },
                };
                videoStages.push(videoStage);
                return videoStage;
            },
        };
        windowTarget.eclyricsVideoFonts = {
            allowedFamilies: ['Satoshi'],
            MAX_BYTES: 10 * 1024 * 1024,
            register: async options => { registeredFonts.push(options); return { family: options.family }; },
            release(family) { releasedFonts.push(family); },
        };
    }
    class TestDate extends Date {
        static now() { return clock; }
    }
    const window = new Proxy(windowTarget, {
        get(target, key) {
            if (['localStorage', 'sessionStorage', 'indexedDB'].includes(key)) {
                storageAccesses.push(`window.${String(key)}`);
                return {};
            }
            return target[key];
        },
    });
    const document = {
        title: '',
        getElementById(id) { return elements.get(id) || null; },
        createElement() { return makeElement(); },
    };
    const storageProxy = name => new Proxy({}, {
        get(_target, key) {
            storageAccesses.push(`${name}.${String(key)}`);
            return () => {};
        },
    });
    const firebase = new Proxy({}, {
        get(_target, key) {
            firebaseAccesses.push(String(key));
            return () => {};
        },
    });
    const context = {
        window,
        document,
        location: pageLocation,
        WebSocket: MockWebSocket,
        URL,
        URLSearchParams,
        firebase,
        localStorage: storageProxy('localStorage'),
        sessionStorage: storageProxy('sessionStorage'),
        indexedDB: storageProxy('indexedDB'),
        fetch: (...args) => {
            fetchCalls.push(args);
            return fetchImpl
                ? fetchImpl(...args)
                : Promise.resolve({ ok: false, status: 404, blob: async () => new Blob() });
        },
        Blob,
        Date: TestDate,
        setImmediate,
        performance: { now: () => 100 },
        requestAnimationFrame: callback => { animationFrameId += 1; return animationFrameId; },
        cancelAnimationFrame() {},
    };
    vm.runInNewContext(
        read(`public/js/features/prompt-sharing/${kind}-viewer.js`),
        context,
        { filename: `${kind}-viewer.js` },
    );

    return {
        token,
        assetId,
        elements,
        sockets,
        timers,
        timerHistory,
        storageAccesses,
        firebaseAccesses,
        appliedVideoStates,
        playbackSyncs,
        videoStages,
        releasedFonts,
        registeredFonts,
        fetchCalls,
        windowTarget,
        windowListeners,
        changeHash(nextHash) {
            pageLocation.hash = nextHash;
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
        now() { return clock; },
        pagehide() { windowListeners.get('pagehide')?.({}); },
    };
}

function videoPrompt(revision, text, font = null) {
    return {
        type: 'prompt',
        current: {
            kind: 'video',
            revision,
            text,
            settings: { fontFamily: font?.family || 'Satoshi', playbackRate: 1 },
            effectiveFontSize: 48,
            background: null,
            mediaAssetId: null,
            font,
            fontAssetId: font ? 'd'.repeat(64) : null,
            playback: { currentTime: 3, sentAt: 100, playing: false, playbackRate: 1 },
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
                return Promise.resolve(`diagnosed timeout:${options.phase}`);
            },
        },
    };
}

test('Image and Video viewers load without Firebase or persistent storage and connect on a user gesture', () => {
    for (const kind of ['image', 'video']) {
        const source = read(`public/js/features/prompt-sharing/${kind}-viewer.js`);
        assert.doesNotMatch(source, /\b(?:firebase|localStorage|sessionStorage|indexedDB)\b/i);

        const viewer = makeViewerHarness(kind);
        assert.equal(viewer.sockets.length, 0, `${kind} viewer must not connect during page load`);
        assert.deepEqual(viewer.storageAccesses, []);
        assert.deepEqual(viewer.firebaseAccesses, []);
        viewer.elements.get(kind === 'image' ? 'image-share-connect' : 'video-share-connect').click();
        assert.equal(viewer.sockets.length, 1, `${kind} viewer connects only after the connect button is pressed`);
        assert.equal(viewer.sockets[0].url, `ws://192.168.1.50:8765/viewer/${viewer.token}/ws`);
        assert.deepEqual(viewer.storageAccesses, []);
        assert.deepEqual(viewer.firebaseAccesses, []);
    }
});

test('Image and Video viewers try the next shared address and load media from the connected computer', async () => {
    const token = 'a'.repeat(64);
    const endpoints = ['ws://192.168.1.50:8765', 'ws://10.0.0.2:8765'];
    const hash = `#lan=${token}&${endpoints.map(endpoint => `endpoint=${encodeURIComponent(endpoint)}`).join('&')}`;
    const font = { family: `ECVideoFont_${'a'.repeat(32)}`, name: 'Shared Font', category: 'Sans Serif' };

    const image = makeViewerHarness('image', hash);
    image.elements.get('image-share-connect').click();
    image.sockets[0].emit('error');
    assert.equal(image.sockets.length, 2);
    image.sockets[1].open();
    image.sockets[1].receive({
        type: 'prompt',
        current: {
            kind: 'image', mediaAssetId: image.assetId, blank: false,
            currentIndex: 0, scrollTop: 0, speed: 1, playing: false, revision: 1,
        },
    });
    assert.equal(image.sockets[1].url, `ws://10.0.0.2:8765/viewer/${token}/ws`);
    assert.equal(image.elements.get('image-share-content').children[0].src,
        `http://10.0.0.2:8765/viewer/${token}/media/${image.assetId}`);

    const video = makeViewerHarness('video', hash, {
        fetchImpl: async () => ({ ok: true, blob: async () => new Blob(['shared-font']) }),
    });
    video.elements.get('video-share-connect').click();
    video.sockets[0].emit('error');
    assert.equal(video.sockets.length, 2);
    video.sockets[1].open();
    video.sockets[1].receive(videoPrompt(1, 'Shared video lyric', font));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(video.sockets[1].url, `ws://10.0.0.2:8765/viewer/${token}/ws`);
    assert.equal(video.windowTarget.eclyricsPromptShareMediaOrigin, 'http://10.0.0.2:8765');
    assert.equal(video.fetchCalls[0][0], `http://10.0.0.2:8765/viewer/${token}/media/${'d'.repeat(64)}`);
});

test('Image and Video viewers open WebSockets synchronously while permission queries are pending', () => {
    for (const kind of ['image', 'video']) {
        let queryCount = 0;
        const viewer = makeViewerHarness(kind, undefined, {
            diagnostics: {
                queryPermissionState() {
                    queryCount += 1;
                    return new Promise(() => {});
                },
            },
        });
        const connect = viewer.elements.get(kind === 'image' ? 'image-share-connect' : 'video-share-connect');

        connect.click();

        assert.equal(queryCount, 1, `${kind} starts a permission query from Connect`);
        assert.equal(viewer.sockets.length, 1, `${kind} constructs its WebSocket before the query settles`);
    }
});

test('Image and Video viewers time out before open, close the socket, and allow retry', async () => {
    for (const kind of ['image', 'video']) {
        const recorder = makeDiagnosticRecorder();
        const viewer = makeViewerHarness(kind, undefined, { diagnostics: recorder.diagnostics });
        const connect = viewer.elements.get(kind === 'image' ? 'image-share-connect' : 'video-share-connect');

        connect.click();
        const [watchdogId] = viewer.timers.keys();
        assert.equal(viewer.timers.get(watchdogId).delay, 12_000);
        viewer.fireTimeout(watchdogId);
        await new Promise(resolve => setImmediate(resolve));

        assert.equal(viewer.sockets[0].closed, true, `${kind} closes a connection that never opens`);
        assert.equal(viewer.elements.get(kind === 'image' ? 'image-share-status' : 'video-share-status').textContent,
            'diagnosed timeout:connecting');
        assert.equal(connect.hidden, false, `${kind} keeps Connect available for retry`);
        assert.equal(connect.disabled, false);
        assert.deepEqual(recorder.calls.map(({ phase, context, reason }) => ({ phase, context, reason })), [
            { phase: 'connecting', context: 'viewer', reason: 'timeout' },
        ]);

        connect.click();
        assert.equal(viewer.sockets.length, 2, `${kind} retry creates one new socket`);
    }
});

test('Image and Video viewers time out after open without a prompt, close, and allow retry', async () => {
    for (const kind of ['image', 'video']) {
        const recorder = makeDiagnosticRecorder();
        const viewer = makeViewerHarness(kind, undefined, { diagnostics: recorder.diagnostics });
        const connect = viewer.elements.get(kind === 'image' ? 'image-share-connect' : 'video-share-connect');

        connect.click();
        const beforeOpenWatchdog = [...viewer.timers.keys()][0];
        viewer.sockets[0].open();
        assert.equal(viewer.timers.has(beforeOpenWatchdog), false, `${kind} replaces the no-open watchdog`);
        const promptWatchdog = [...viewer.timers.keys()][0];
        assert.equal(viewer.timers.get(promptWatchdog).delay, 12_000);
        viewer.fireTimeout(promptWatchdog);
        await new Promise(resolve => setImmediate(resolve));

        assert.equal(viewer.sockets[0].closed, true);
        assert.equal(viewer.elements.get(kind === 'image' ? 'image-share-status' : 'video-share-status').textContent,
            'diagnosed timeout:opened');
        assert.equal(connect.hidden, false);
        assert.equal(connect.disabled, false);
        assert.deepEqual(recorder.calls.map(({ phase, context, reason }) => ({ phase, context, reason })), [
            { phase: 'opened', context: 'viewer', reason: 'timeout' },
        ]);

        connect.click();
        assert.equal(viewer.sockets.length, 2);
    }
});

test('Image and Video prompt receipt clears the watchdog and prevents stale timeout work', async () => {
    for (const kind of ['image', 'video']) {
        const recorder = makeDiagnosticRecorder();
        const viewer = makeViewerHarness(kind, undefined, { diagnostics: recorder.diagnostics });
        const connect = viewer.elements.get(kind === 'image' ? 'image-share-connect' : 'video-share-connect');
        connect.click();
        viewer.sockets[0].open();
        const watchdogId = [...viewer.timers.keys()][0];

        if (kind === 'image') {
            viewer.sockets[0].receive({
                type: 'prompt',
                current: {
                    kind: 'image', mediaAssetId: viewer.assetId, blank: false,
                    currentIndex: 0, scrollTop: 0, speed: 1, playing: false, revision: 1,
                },
            });
        } else {
            viewer.sockets[0].receive(videoPrompt(1, 'Active prompt'));
        }

        assert.equal(viewer.timers.size, 0, `${kind} prompt receipt clears its watchdog`);
        viewer.advanceTime(45_000);
        viewer.fireTimeout(watchdogId);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(viewer.sockets[0].closed, false, `${kind} ignores the stale timeout after a prompt`);
        assert.deepEqual(recorder.calls, []);
        if (kind === 'image') assert.equal(viewer.elements.get('image-share-content').children.length, 1);
        else assert.equal(viewer.appliedVideoStates[0].text, 'Active prompt');
    }
});

test('Image and Video endpoint fallback share a single 45-second connection deadline', async () => {
    const endpoints = Array.from({ length: 16 }, (_, index) => `ws://192.168.1.${50 + index}:8765`);
    const hash = `#lan=${'a'.repeat(64)}&${endpoints.map(endpoint => `endpoint=${encodeURIComponent(endpoint)}`).join('&')}`;

    for (const kind of ['image', 'video']) {
        const viewer = makeViewerHarness(kind, hash);
        const connect = viewer.elements.get(kind === 'image' ? 'image-share-connect' : 'video-share-connect');
        connect.click();

        for (let attempt = 0; attempt < 16; attempt += 1) {
            const timerId = [...viewer.timers.keys()][0];
            assert.ok(timerId, `${kind} attempt ${attempt + 1} has a deadline timer`);
            viewer.fireTimeout(timerId);
            await new Promise(resolve => setImmediate(resolve));
        }

        assert.equal(viewer.now(), 52_000, `${kind} fallback ends within 45 seconds of the first attempt`);
        assert.equal(viewer.sockets.length, 16, `${kind} does not start another endpoint after the deadline`);
        assert.equal(viewer.sockets[15].closed, true, `${kind} closes its final timed-out socket`);
        assert.equal(connect.disabled, false, `${kind} allows another user-initiated attempt`);
    }
});

test('Image and Video hashchange and pagehide make old watchdog callbacks harmless', async () => {
    for (const kind of ['image', 'video']) {
        for (const lifecycle of ['hashchange', 'pagehide']) {
            const recorder = makeDiagnosticRecorder();
            const viewer = makeViewerHarness(kind, undefined, { diagnostics: recorder.diagnostics });
            const connect = viewer.elements.get(kind === 'image' ? 'image-share-connect' : 'video-share-connect');
            connect.click();
            const staleWatchdog = [...viewer.timers.keys()][0];
            const oldSocket = viewer.sockets[0];

            if (lifecycle === 'hashchange') {
                viewer.changeHash(`#lan=${'e'.repeat(64)}&endpoint=${encodeURIComponent('ws://192.168.1.53:8765')}`);
                assert.equal(connect.hidden, false);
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
                `${kind} ignores the stale ${lifecycle} timeout`);
        }
    }
});

test('Image viewer restores Connect after loading without a fragment and renders the new share', () => {
    const viewer = makeViewerHarness('image', '');
    const connect = viewer.elements.get('image-share-connect');
    const content = viewer.elements.get('image-share-content');
    const nextToken = 'e'.repeat(64);
    const nextEndpoint = 'ws://192.168.1.53:8765';

    assert.equal(viewer.sockets.length, 0, 'an empty-fragment page does not connect automatically');
    assert.equal(connect.hidden, true, 'an empty fragment hides Connect until a valid link arrives');
    viewer.changeHash(`#lan=${nextToken}&endpoint=${encodeURIComponent(nextEndpoint)}`);
    assert.equal(connect.hidden, false, 'a valid hashchange restores Connect');
    assert.equal(connect.disabled, false);
    assert.match(viewer.elements.get('image-share-status').textContent, /link changed/i);

    connect.click();
    connect.click();
    assert.equal(viewer.sockets.length, 1, 'the valid hashchange opens only one socket');
    const socket = viewer.sockets[0];
    assert.equal(socket.url, `${nextEndpoint}/viewer/${nextToken}/ws`);
    socket.receive({
        type: 'prompt',
        current: {
            kind: 'image',
            mediaAssetId: viewer.assetId,
            blank: false,
            currentIndex: 0,
            scrollTop: 0,
            speed: 1,
            playing: false,
            revision: 1,
        },
    });
    assert.equal(content.children.length, 1, 'the new share renders its image');
    assert.equal(content.children[0].src, `http://192.168.1.53:8765/viewer/${nextToken}/media/${viewer.assetId}`);
});

test('Video viewer restores Connect after loading without a fragment and renders the new share', async () => {
    const viewer = makeViewerHarness('video', '');
    const connect = viewer.elements.get('video-share-connect');
    const nextToken = 'e'.repeat(64);
    const nextEndpoint = 'ws://192.168.1.53:8765';

    assert.equal(viewer.sockets.length, 0, 'an empty-fragment page does not connect automatically');
    assert.equal(connect.hidden, true, 'an empty fragment hides Connect until a valid link arrives');
    viewer.changeHash(`#lan=${nextToken}&endpoint=${encodeURIComponent(nextEndpoint)}`);
    assert.equal(connect.hidden, false, 'a valid hashchange restores Connect');
    assert.equal(connect.disabled, false);
    assert.match(viewer.elements.get('video-share-status').textContent, /link changed/i);

    connect.click();
    connect.click();
    assert.equal(viewer.sockets.length, 1, 'the valid hashchange opens only one socket');
    const socket = viewer.sockets[0];
    assert.equal(socket.url, `${nextEndpoint}/viewer/${nextToken}/ws`);
    socket.receive(videoPrompt(1, 'Video prompt from the new link'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(viewer.appliedVideoStates.length, 1);
    assert.equal(viewer.appliedVideoStates[0].text, 'Video prompt from the new link');
});

test('Image viewer applies typed media state and rejects out-of-range scroll updates', () => {
    const viewer = makeViewerHarness('image');
    const connect = viewer.elements.get('image-share-connect');
    connect.click();
    const socket = viewer.sockets[0];

    socket.receive({
        type: 'prompt',
        current: {
            kind: 'image',
            mediaAssetId: viewer.assetId,
            blank: false,
            currentIndex: 3,
            scrollTop: 120,
            speed: 1.5,
            playing: false,
            revision: 1,
        },
    });

    const content = viewer.elements.get('image-share-content');
    assert.equal(content.children.length, 1);
    assert.equal(content.children[0].src, `http://192.168.1.50:8765/viewer/${viewer.token}/media/${viewer.assetId}`);
    assert.equal(content.children[0].crossOrigin, 'anonymous');
    assert.equal(content.children[0].referrerPolicy, 'no-referrer');

    socket.receive({
        type: 'prompt',
        current: {
            kind: 'image',
            mediaAssetId: viewer.assetId,
            blank: false,
            currentIndex: 3,
            scrollTop: 10_000_001,
            speed: 1.5,
            playing: false,
            revision: 2,
        },
    });
    assert.match(viewer.elements.get('image-share-status').textContent, /shared image could not be displayed/i);
    assert.equal(viewer.storageAccesses.length, 0);
    assert.equal(viewer.firebaseAccesses.length, 0);
});

test('Image viewer switches share links on hashchange, clears old media, and reconnects once', () => {
    const viewer = makeViewerHarness('image');
    const connect = viewer.elements.get('image-share-connect');
    const content = viewer.elements.get('image-share-content');
    const nextToken = 'c'.repeat(64);
    const nextEndpoint = 'ws://192.168.1.52:9876';
    const prompt = (assetId, revision) => ({
        type: 'prompt',
        current: {
            kind: 'image',
            mediaAssetId: assetId,
            blank: false,
            currentIndex: 0,
            scrollTop: 0,
            speed: 1.5,
            playing: false,
            revision,
        },
    });

    assert.equal(viewer.sockets.length, 0, 'fresh-page valid link does not auto-connect');
    connect.click();
    const firstSocket = viewer.sockets[0];
    firstSocket.receive(prompt(viewer.assetId, 1));
    assert.equal(content.children.length, 1);

    viewer.changeHash(`#lan=${nextToken}&endpoint=${encodeURIComponent(nextEndpoint)}`);
    assert.equal(firstSocket.closed, true, 'switching links closes the prior socket');
    assert.equal(content.children.length, 0, 'switching links clears the previous image');
    assert.equal(connect.hidden, false);
    assert.equal(connect.disabled, false);
    firstSocket.receive(prompt('d'.repeat(64), 2));
    assert.equal(content.children.length, 0, 'late old-share messages cannot restore the old image');

    connect.click();
    connect.click();
    assert.equal(viewer.sockets.length, 2, 'repeated clicks while connecting do not duplicate sockets');
    const nextSocket = viewer.sockets[1];
    assert.equal(nextSocket.url, `${nextEndpoint}/viewer/${nextToken}/ws`);
    nextSocket.receive(prompt('d'.repeat(64), 1));
    assert.equal(content.children.length, 1, 'the new share can render its own image');
    assert.match(content.children[0].src, new RegExp(`${nextToken}/media/d{64}$`));
});

test('Image viewer disconnects and clears media when its fragment is removed or invalid', () => {
    const viewer = makeViewerHarness('image');
    const connect = viewer.elements.get('image-share-connect');
    const content = viewer.elements.get('image-share-content');
    connect.click();
    const socket = viewer.sockets[0];
    socket.receive({
        type: 'prompt',
        current: {
            kind: 'image',
            mediaAssetId: viewer.assetId,
            blank: false,
            currentIndex: 0,
            scrollTop: 0,
            speed: 1,
            playing: false,
            revision: 1,
        },
    });
    assert.equal(content.children.length, 1);

    viewer.changeHash('');
    assert.equal(socket.closed, true);
    assert.equal(content.children.length, 0);
    assert.equal(connect.hidden, true);
    assert.match(viewer.elements.get('image-share-status').textContent, /invalid/i);
    socket.receive({ type: 'prompt', current: { kind: 'image' } });
    assert.equal(content.children.length, 0, 'a removed fragment leaves the stage clear');

    viewer.changeHash('#lan=bad&endpoint=ws%3A%2F%2F192.168.1.50%3A8765');
    assert.equal(connect.hidden, true);
    assert.match(viewer.elements.get('image-share-status').textContent, /invalid/i);
    assert.equal(viewer.sockets.length, 1);
});

test('Video viewer syncs valid prompt and playback state and rejects over-limit text', async () => {
    const viewer = makeViewerHarness('video');
    viewer.elements.get('video-share-connect').click();
    const socket = viewer.sockets[0];

    socket.receive({
        type: 'prompt',
        current: {
            kind: 'video',
            revision: 1,
            text: 'Shared lyric',
            settings: { fontFamily: 'Satoshi', playbackRate: 1 },
            effectiveFontSize: 48,
            background: null,
            mediaAssetId: null,
            font: null,
            fontAssetId: null,
            playback: { currentTime: 3, sentAt: 100, playing: false, playbackRate: 1 },
        },
    });
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(viewer.appliedVideoStates.length, 1);
    assert.equal(viewer.appliedVideoStates[0].text, 'Shared lyric');
    assert.equal(viewer.playbackSyncs.length, 1);
    assert.equal(viewer.playbackSyncs[0].currentTime, 3);

    socket.receive({
        type: 'prompt',
        current: {
            kind: 'video',
            revision: 2,
            text: 'x'.repeat(20_001),
            settings: { fontFamily: 'Satoshi', playbackRate: 1 },
            effectiveFontSize: 48,
            background: null,
            mediaAssetId: null,
            font: null,
            fontAssetId: null,
            playback: { currentTime: 3, sentAt: 100, playing: false, playbackRate: 1 },
        },
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(viewer.appliedVideoStates.length, 1);
    assert.match(viewer.elements.get('video-share-status').textContent, /shared Video prompt could not be displayed/i);
    assert.deepEqual(viewer.storageAccesses, []);
    assert.deepEqual(viewer.firebaseAccesses, []);
});

test('Video viewer switches links, recreates its stage, and releases the active custom font', async () => {
    const fontFamily = `ECVideoFont_${'a'.repeat(32)}`;
    const font = { family: fontFamily, name: 'Imported Display', category: 'Sans Serif' };
    const viewer = makeViewerHarness('video', undefined, {
        fetchImpl: async () => ({ ok: true, blob: async () => new Blob(['font-bytes']) }),
    });
    const connect = viewer.elements.get('video-share-connect');
    const nextToken = 'c'.repeat(64);
    const nextEndpoint = 'ws://192.168.1.52:9876';

    assert.equal(viewer.sockets.length, 0, 'fresh-page valid link does not auto-connect');
    connect.click();
    const firstSocket = viewer.sockets[0];
    firstSocket.receive(videoPrompt(1, 'First share', font));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(viewer.appliedVideoStates.length, 1);
    assert.equal(viewer.registeredFonts.length, 1);
    assert.equal(viewer.windowTarget.eclyricsPromptShareMediaOrigin, 'http://192.168.1.50:8765');

    viewer.changeHash(`#lan=${nextToken}&endpoint=${encodeURIComponent(nextEndpoint)}`);
    assert.equal(firstSocket.closed, true, 'switching links closes the old socket');
    assert.equal(viewer.videoStages[0].destroyed, true, 'switching links destroys the old output stage');
    assert.equal(viewer.videoStages.length, 2, 'switching links creates a fresh output stage');
    assert.ok(viewer.releasedFonts.includes(fontFamily), 'the active imported font is released');
    assert.equal(
        viewer.windowTarget.eclyricsPromptShareMediaOrigin,
        'http://192.168.1.52:9876',
        'the current link replaces the old share media origin',
    );
    assert.equal(connect.hidden, false);
    assert.equal(connect.disabled, false);

    firstSocket.receive(videoPrompt(2, 'Late old-share state'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(viewer.appliedVideoStates.length, 1, 'late state from the old socket cannot update the new stage');

    connect.click();
    connect.click();
    assert.equal(viewer.sockets.length, 2, 'repeated clicks while connecting do not duplicate sockets');
    const nextSocket = viewer.sockets[1];
    assert.equal(nextSocket.url, `${nextEndpoint}/viewer/${nextToken}/ws`);
    assert.equal(viewer.windowTarget.eclyricsPromptShareMediaOrigin, 'http://192.168.1.52:9876');
    nextSocket.receive(videoPrompt(1, 'Second share'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(viewer.appliedVideoStates.length, 2);
    assert.equal(viewer.appliedVideoStates[1].text, 'Second share');
});

test('Video viewer cancels pending font and rendering work when a valid fragment is removed', async () => {
    const fontFamily = `ECVideoFont_${'b'.repeat(32)}`;
    let resolveFetch;
    const viewer = makeViewerHarness('video', undefined, {
        fetchImpl: () => new Promise(resolve => { resolveFetch = resolve; }),
    });
    const connect = viewer.elements.get('video-share-connect');
    connect.click();
    const socket = viewer.sockets[0];
    socket.receive(videoPrompt(1, 'Pending custom font', {
        family: fontFamily,
        name: 'Pending Display',
        category: 'Serif',
    }));
    assert.equal(viewer.fetchCalls.length, 1);

    viewer.changeHash('');
    assert.equal(socket.closed, true);
    assert.equal(viewer.videoStages[0].destroyed, true);
    assert.equal(viewer.videoStages.length, 1, 'an invalid link does not create a new output stage');
    assert.equal(viewer.windowTarget.eclyricsPromptShareMediaOrigin, '');
    assert.equal(connect.hidden, true);
    assert.match(viewer.elements.get('video-share-status').textContent, /invalid/i);

    resolveFetch({ ok: true, blob: async () => new Blob(['late-font-bytes']) });
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(viewer.releasedFonts.includes(fontFamily), 'a font that finishes after reset is released');
    assert.equal(viewer.appliedVideoStates.length, 0, 'cancelled pending state never reaches the stage');
    socket.receive(videoPrompt(2, 'Stale after clearing'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(viewer.appliedVideoStates.length, 0, 'stale socket events remain ignored after clearing');
});

test('Image and Video controllers bound shared asset types, sizes, and synchronized state', () => {
    const image = read('public/js/features/image-lyrics/index.js');
    const video = read('public/js/features/video-lyrics/output.js');

    assert.match(image, /MAX_SHARED_IMAGE_BYTES=64\*1024\*1024/);
    assert.match(image, /RASTER_MIME_TYPES=new Set\(\['image\/avif','image\/bmp','image\/gif','image\/jpeg','image\/png','image\/webp'\]\)/);
    assert.match(image, /snapshot\.blob\.size>MAX_SHARED_IMAGE_BYTES/);
    assert.match(image, /uploadAsset\(snapshot\.blob,'media',snapshot\.mimeType,'image'\)/);
    assert.match(image, /kind:'image',mediaAssetId:assetId,blank:!snapshot\.blob,currentIndex:snapshot\.currentIndex,scrollTop:snapshot\.scrollTop,speed:snapshot\.speed,playing:snapshot\.playing,sampledAt:snapshot\.sampledAt,seekVersion:snapshot\.seekVersion,revision:imageShareRevision/);

    assert.match(video, /MAX_VIDEO_BYTES = 64 \* 1024 \* 1024/);
    assert.match(video, /VIDEO_MIME_TYPES = new Set\(\['video\/mp4', 'video\/ogg', 'video\/quicktime', 'video\/webm'\]\)/);
    assert.match(video, /source\.blob\.size > MAX_VIDEO_BYTES/);
    assert.match(video, /snapshot\.font\.blob\.size > 10 \* 1024 \* 1024/);
    assert.doesNotMatch(video, /if \(useNativeOutput\) return Promise\.resolve\(\)/,
        'desktop Video Broadcast links use the same Cloudflare publisher as browser links');
    assert.match(video, /kind: 'video',[\s\S]*?background,[\s\S]*?mediaAssetId,[\s\S]*?font,[\s\S]*?fontAssetId,[\s\S]*?playback: snapshot\.playback/);
});
