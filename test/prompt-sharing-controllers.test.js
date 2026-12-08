const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const repoRoot = path.resolve(__dirname, '..');
const imageController = fs.readFileSync(path.join(repoRoot, 'public/js/features/image-lyrics/index.js'), 'utf8');
const videoController = fs.readFileSync(path.join(repoRoot, 'public/js/features/video-lyrics/output.js'), 'utf8');
const promptSharingSession = fs.readFileSync(path.join(repoRoot, 'public/js/features/prompt-sharing/session.js'), 'utf8');
const localNetworkAccess = fs.readFileSync(path.join(repoRoot, 'public/js/features/prompt-sharing/local-network-access.js'), 'utf8');

class TestElement {
    constructor(tagName = 'div', id = '') {
        this.tagName = String(tagName).toUpperCase();
        this.id = id;
        this.children = [];
        this.listeners = new Map();
        this.attributes = {};
        this.dataset = {};
        this.style = { setProperty(name, value) { this[name] = value; } };
        this.classList = {
            values: new Set(),
            add: (...names) => names.forEach(name => this.classList.values.add(name)),
            remove: (...names) => names.forEach(name => this.classList.values.delete(name)),
            contains: name => this.classList.values.has(name),
            toggle: (name, force = !this.classList.values.has(name)) => {
                if (force) this.classList.values.add(name);
                else this.classList.values.delete(name);
                return force;
            },
        };
        this.hidden = /dialog/.test(id);
        this.disabled = false;
        this.value = '';
        this.textContent = '';
        this.innerHTML = '';
        this.clientWidth = 1_920;
        this.clientHeight = 1_080;
        this.naturalWidth = 1_920;
        this.naturalHeight = 1_080;
        this.closed = false;
        this.isConnected = true;
    }

    append(...children) {
        for (const child of children) {
            if (!child) continue;
            child.parentNode = this;
            this.children.push(child);
        }
    }

    appendChild(child) { this.append(child); return child; }
    replaceChildren(...children) { this.children = []; this.innerHTML = ''; this.append(...children); }
    addEventListener(type, callback) {
        const group = this.listeners.get(type) || [];
        group.push(callback);
        this.listeners.set(type, group);
    }
    emit(type, event = {}) {
        const value = {
            target: this,
            preventDefault() {},
            stopPropagation() {},
            ...event,
        };
        if (typeof this[`on${type}`] === 'function') this[`on${type}`](value);
        for (const callback of this.listeners.get(type) || []) callback(value);
    }
    click() { if (!this.disabled) this.emit('click'); }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    hasAttribute(name) { return Object.hasOwn(this.attributes, name); }
    removeAttribute(name) { delete this.attributes[name]; }
    focus() { this.focused = true; }
    select() { this.selected = true; }
    remove() { this.removed = true; this.isConnected = false; }
    contains(node) { return this.children.includes(node) || this.children.some(child => child.contains?.(node)); }
    closest() { return null; }
    getClientRects() { return [{ width: 1, height: 1 }]; }
    getBoundingClientRect() { return { top: 0, height: 20, width: this.clientWidth }; }
    querySelector() { return new TestElement(); }
    querySelectorAll() { return []; }
    scrollTo() {}
}

function makeEnvironment({ fixedTime = null } = {}) {
    const elements = new Map();
    const documentListeners = new Map();
    const windowListeners = new Map();
    const timeouts = new Map();
    const intervals = new Map();
    let timerId = 0;
    let objectUrlId = 0;
    let clock = fixedTime ?? 10_000;

    const getElement = (id) => {
        if (!elements.has(id)) elements.set(id, new TestElement('div', id));
        return elements.get(id);
    };
    const document = {
        baseURI: 'https://lyrics.example/',
        activeElement: new TestElement(),
        body: new TestElement('body'),
        getElementById: getElement,
        createElement: tag => new TestElement(tag),
        createTextNode: textContent => ({ textContent: String(textContent) }),
        querySelector: selector => getElement(selector),
        querySelectorAll: () => [],
        addEventListener(type, callback) {
            const group = documentListeners.get(type) || [];
            group.push(callback);
            documentListeners.set(type, group);
        },
        dispatch(type, event = {}) {
            for (const callback of documentListeners.get(type) || []) callback(event);
        },
    };
    const window = {
        location: { origin: 'https://lyrics.example', href: 'https://lyrics.example/text-lyrics' },
        __eclyricsAuth: { ready: true, user: { uid: 'signed-in-controller', isAnonymous: false } },
        addEventListener(type, callback) {
            const group = windowListeners.get(type) || [];
            group.push(callback);
            windowListeners.set(type, group);
        },
        dispatch(type, event = {}) {
            for (const callback of windowListeners.get(type) || []) callback(event);
        },
        setTimeout(callback, delay = 0) {
            const id = ++timerId;
            timeouts.set(id, { callback, delay });
            return id;
        },
        clearTimeout(id) { timeouts.delete(id); },
        setInterval(callback, delay = 0) {
            const id = ++timerId;
            intervals.set(id, { callback, delay });
            return id;
        },
        clearInterval(id) { intervals.delete(id); },
        open() {
            const popup = {
                closed: false,
                messages: [],
                focus() {},
                postMessage(message, origin) { this.messages.push({ message, origin }); },
            };
            window.popup = popup;
            return popup;
        },
    };
    class TestURL extends URL {}
    TestURL.createObjectURL = () => `blob:prompt-sharing-test/${++objectUrlId}`;
    TestURL.revokeObjectURL = () => {};
    const timers = {
        timeouts,
        runTimeouts(delay) {
            const pending = [...timeouts.entries()].filter(([, timer]) => delay === undefined || timer.delay === delay);
            for (const [id, timer] of pending) {
                timeouts.delete(id);
                timer.callback();
            }
        },
        runIntervals(delay) {
            for (const timer of intervals.values()) if (timer.delay === delay) timer.callback();
        },
        advanceTime(amount) { clock += amount; },
    };
    const context = {
        window,
        document,
        URL: TestURL,
        Blob,
        Date: fixedTime === null ? Date : { now: () => clock },
        location: window.location,
        navigator: { clipboard: { writeText: async () => {} } },
        performance: { now: () => clock },
        requestAnimationFrame: () => ++timerId,
        cancelAnimationFrame() {},
        ResizeObserver: class { observe() {} disconnect() {} },
        setTimeout: window.setTimeout,
        clearTimeout: window.clearTimeout,
        setInterval: window.setInterval,
        clearInterval: window.clearInterval,
        console,
    };
    context.globalThis = context;
    return { context, document, window, elements, timers, getElement };
}

function makeSharingApi({ uploadAsset } = {}) {
    const state = { connected: false, signedIn: true, shareToken: '', activeKind: 'text', wsEndpoint: '' };
    const uploads = [];
    const published = [];
    const connections = [];
    const revokedTokens = [];
    let nextShareIndex = 0;
    let nextAssetIndex = 0;
    const api = {
        async connectAndWait(address, credential) {
            connections.push({ address, credential });
            state.connected = true;
            state.wsEndpoint = `ws://${address}`;
            return { ...state };
        },
        getShareState() { return { ...state }; },
        async ensureShare() {
            if (state.shareToken) return state.shareToken;
            state.shareToken = String.fromCharCode('a'.charCodeAt(0) + nextShareIndex++).repeat(64);
            state.activeKind = 'text';
            return state.shareToken;
        },
        async uploadAsset(blob, role, mimeType) {
            const request = { blob, role, mimeType };
            uploads.push(request);
            if (uploadAsset) return uploadAsset(request, uploads.length);
            const assetId = String.fromCharCode('a'.charCodeAt(0) + nextAssetIndex++).repeat(64);
            return { assetId };
        },
        publishState(current) {
            published.push(current);
            state.activeKind = current.kind;
            state.lastState = current;
            return true;
        },
        createShareUrl(page) { return `https://lyrics.example/${page}#lan=${state.shareToken}&endpoint=${encodeURIComponent(state.wsEndpoint)}`; },
        revoke() {
            if (state.shareToken) revokedTokens.push(state.shareToken);
            state.shareToken = '';
            state.activeKind = 'text';
        },
    };
    return { api, state, uploads, published, connections, revokedTokens };
}

function loadImageController(sharing) {
    const env = makeEnvironment();
    env.getElement('panel-image').classList.add('is-active');
    env.window.eclyricsPromptSharing = sharing.api;
    vm.runInNewContext(imageController, env.context, { filename: 'image-lyrics/index.js' });
    return env;
}

function loadVideoController(sharing, model, playback, { fonts } = {}) {
    const env = makeEnvironment({ fixedTime: 10_000 });
    const subscribers = [];
    const appliedPreviews = [];
    const playbackSyncs = [];
    const api = {
        panel: env.getElement('panel-video'),
        getState: () => ({ ...model, settings: { ...model.settings }, live: model.live && { ...model.live } }),
        subscribe(callback) { subscribers.push(callback); },
        status() {},
        backgroundStatus() {},
        advance() {},
    };
    env.window.eclyricsPromptSharing = sharing.api;
    env.window.eclyricsVideoLyrics = api;
    env.window.eclyricsVideoFonts = {
        allowedFamilies: ['Satoshi'],
        descriptor: family => family === fonts?.family ? fonts : null,
    };
    env.window.eclyricsVideoStage = {
        CHANNEL: 'eclyrics-video',
        create() {
            return {
                async update(preview) { appliedPreviews.push(preview); return true; },
                getPlaybackState() { return { ...playback }; },
                syncPlayback(value) { playbackSyncs.push(value); },
                destroy() {},
            };
        },
    };
    vm.runInNewContext(videoController, env.context, { filename: 'video-lyrics/output.js' });
    return { ...env, subscribers, appliedPreviews, playbackSyncs, api };
}

function findElements(root, predicate, matches = []) {
    for (const child of root.children || []) {
        if (predicate(child)) matches.push(child);
        findElements(child, predicate, matches);
    }
    return matches;
}

function namedBlob(contents, type, name) {
    const blob = new Blob([contents], { type });
    Object.defineProperty(blob, 'name', { value: name });
    return blob;
}

async function flushAsync(turns = 6) {
    for (let index = 0; index < turns; index += 1) {
        await new Promise(resolve => setImmediate(resolve));
    }
}

function installPromptSharingSession(env) {
    const sockets = [];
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
            const group = this.listeners.get(name) || [];
            group.push(listener);
            this.listeners.set(name, group);
        }

        removeEventListener(name, listener) {
            this.listeners.set(name, (this.listeners.get(name) || []).filter(item => item !== listener));
        }

        emit(name, event = {}) {
            for (const listener of [...(this.listeners.get(name) || [])]) listener(event);
        }

        open() {
            this.readyState = MockWebSocket.OPEN;
            this.emit('open');
        }

        close() {
            if (this.readyState >= MockWebSocket.CLOSING) return;
            this.closed = true;
            this.readyState = 3;
            this.emit('close');
        }

        send(value) { this.sent.push(JSON.parse(value)); }
    }

    env.context.WebSocket = MockWebSocket;
    env.context.navigator.permissions = {
        async query(descriptor) {
            assert.equal(descriptor.name, 'local-network');
            return { state: 'granted' };
        },
    };
    vm.runInNewContext(localNetworkAccess, env.context, { filename: 'local-network-access.js' });
    const diagnostics = env.window.eclyricsLocalNetworkAccess;
    const diagnosisCalls = [];
    env.window.eclyricsLocalNetworkAccess = {
        ...diagnostics,
        describeConnectionFailure(options) {
            diagnosisCalls.push(options);
            return diagnostics.describeConnectionFailure(options);
        },
    };
    vm.runInNewContext(promptSharingSession, env.context, { filename: 'session.js' });
    return { sockets, diagnosisCalls };
}

function loadControllerWithSession(kind) {
    const env = makeEnvironment({ fixedTime: 10_000 });
    const { sockets, diagnosisCalls } = installPromptSharingSession(env);

    if (kind === 'image') {
        env.getElement('panel-image').classList.add('is-active');
        vm.runInNewContext(imageController, env.context, { filename: 'image-lyrics/index.js' });
    } else {
        const model = {
            outputBlanked: false,
            live: { text: 'Prompt lyric', index: 0 },
            settings: { fontFamily: 'Satoshi', fontSize: 48, playbackRate: 1 },
            background: null,
        };
        env.window.eclyricsVideoLyrics = {
            panel: env.getElement('panel-video'),
            getState: () => ({ ...model, settings: { ...model.settings }, live: { ...model.live } }),
            subscribe() {},
            status() {},
            backgroundStatus() {},
        };
        env.window.eclyricsVideoFonts = { allowedFamilies: ['Satoshi'], descriptor: () => null };
        env.window.eclyricsVideoStage = {
            create() {
                return {
                    async update() { return true; },
                    getPlaybackState() { return { currentTime: 0, playing: false }; },
                    syncPlayback() {},
                    destroy() {},
                };
            },
        };
        vm.runInNewContext(videoController, env.context, { filename: 'video-lyrics/output.js' });
    }

    env.document.dispatch('eclyrics-auth-changed', {
        detail: { user: { uid: 'signed-in-controller', isAnonymous: false } },
    });
    env.getElement(`${kind}-lyrics-share`).click();
    env.getElement(`${kind}-prompt-share-address`).value = '192.168.1.50:8765';
    env.getElement(`${kind}-prompt-share-credential`).value = 'f'.repeat(64);
    return { env, sockets, diagnosisCalls };
}

test('Image controller creates, updates, reuses and revokes a media share', async () => {
    const sharing = makeSharingApi();
    const env = loadImageController(sharing);
    const shareButton = env.getElement('image-lyrics-share');
    const shareDialog = env.getElement('image-prompt-share-dialog');
    const connect = env.getElement('image-prompt-share-connect');
    const create = env.getElement('image-prompt-share-create');
    const link = env.getElement('image-prompt-share-link');
    const revoke = env.getElement('image-prompt-share-revoke');
    const imageA = namedBlob('image-a', 'image/png', 'first.png');
    const imageB = namedBlob('image-b', 'image/jpeg', 'second.jpg');

    const inputs = () => findElements(env.getElement('image-lyrics-blocks'), element => element.tagName === 'INPUT' && element.type === 'file');
    inputs()[0].onchange({ target: { files: [imageA], value: '' } });
    inputs()[1].onchange({ target: { files: [imageB], value: '' } });
    assert.equal(shareButton.disabled, false, 'a signed-in controller can share once an image is selected');

    shareButton.click();
    assert.equal(shareDialog.hidden, false);
    env.getElement('image-prompt-share-address').value = '192.168.1.50:8765';
    env.getElement('image-prompt-share-credential').value = 'c'.repeat(64);
    connect.click();
    await flushAsync();
    assert.equal(sharing.state.connected, true);
    assert.deepEqual(sharing.connections, [{ address: '192.168.1.50:8765', credential: 'c'.repeat(64) }]);
    assert.equal(create.disabled, false);

    create.click();
    await flushAsync();
    assert.equal(sharing.state.activeKind, 'image');
    assert.equal(sharing.published.length, 1);
    assert.equal(sharing.uploads.length, 1, 'the active image is uploaded once for the initial prompt');
    assert.equal(sharing.uploads[0].blob, imageB);
    assert.equal(sharing.uploads[0].role, 'media');
    assert.equal(sharing.uploads[0].mimeType, 'image/jpeg');
    assert.equal(sharing.published[0].kind, 'image');
    assert.equal(sharing.published[0].mediaAssetId, 'a'.repeat(64));
    assert.equal(sharing.published[0].currentIndex, 1);
    assert.match(link.value, /share-image-prompter\.html/);

    env.getElement('image-lyrics-send').click();
    const popup = env.window.popup;
    assert.ok(popup, 'the Image prompter window can drive subsequent share state');
    env.window.dispatch('message', {
        source: popup,
        data: {
            type: 'eclyrics-image-prompter-state',
            currentIndex: 0,
            scrollTop: 184,
            speed: 1.4,
            paused: false,
        },
    });
    await flushAsync();
    assert.equal(sharing.published.length, 2);
    assert.equal(sharing.published[1].mediaAssetId, 'b'.repeat(64));
    assert.equal(sharing.published[1].currentIndex, 0);
    assert.equal(sharing.published[1].scrollTop, 184);
    assert.equal(sharing.published[1].speed, 1.4);
    assert.equal(sharing.published[1].playing, true);
    assert.equal(sharing.state.shareToken, 'a'.repeat(64), 'subsequent state updates reuse the existing share');
    assert.equal(sharing.uploads.length, 2, 'only the newly selected image is uploaded');

    revoke.click();
    assert.deepEqual(sharing.revokedTokens, ['a'.repeat(64)]);
    env.timers.runTimeouts();
    assert.equal(sharing.state.shareToken, '');
    assert.equal(link.hidden, true);
    assert.match(env.getElement('image-prompt-share-status').textContent, /revoked/i);

    create.click();
    await flushAsync();
    assert.equal(sharing.state.shareToken, 'b'.repeat(64));
    assert.equal(sharing.published.length, 3);
    assert.equal(sharing.uploads.length, 3, 'revocation clears the local asset reuse state');
    assert.equal(sharing.uploads[2].blob, imageA);
});

test('Video controller uploads media and font, publishes playback updates, and clears asset reuse on revoke', async () => {
    const sharing = makeSharingApi();
    const customVideo = namedBlob('video bytes', 'video/mp4', 'worship.mp4');
    const customFont = namedBlob('font bytes', 'font/woff2', 'worship.woff2');
    const font = {
        family: `ECVideoFont_${'1'.repeat(32)}`,
        name: 'Worship Display',
        category: 'Sans Serif',
        blob: customFont,
    };
    const model = {
        outputBlanked: false,
        live: { text: 'First lyric', index: 0 },
        settings: { fontFamily: font.family, fontSize: 48, playbackRate: 1 },
        background: { id: 'custom-worship', version: '1', name: customVideo.name, blob: customVideo },
    };
    const playback = { currentTime: 2.5, playing: false };
    const env = loadVideoController(sharing, model, playback, { fonts: font });
    const shareButton = env.getElement('video-lyrics-share');
    const create = env.getElement('video-prompt-share-create');
    const connect = env.getElement('video-prompt-share-connect');
    const revoke = env.getElement('video-prompt-share-revoke');
    const link = env.getElement('video-prompt-share-link');

    shareButton.click();
    env.getElement('video-prompt-share-address').value = '192.168.1.50:8765';
    env.getElement('video-prompt-share-credential').value = 'd'.repeat(64);
    connect.click();
    await flushAsync();
    assert.equal(sharing.state.connected, true);
    assert.equal(create.disabled, false);

    create.click();
    await flushAsync();
    assert.equal(sharing.published.length, 1);
    const initial = sharing.published[0];
    assert.equal(initial.kind, 'video');
    assert.equal(initial.text, 'First lyric');
    assert.equal(initial.background.kind, 'custom');
    assert.equal(initial.mediaAssetId, 'a'.repeat(64));
    assert.equal(initial.fontAssetId, 'b'.repeat(64));
    assert.equal(initial.font.family, font.family);
    assert.equal(initial.playback.currentTime, 2.5);
    assert.equal(initial.playback.playing, false);
    assert.equal(sharing.uploads.length, 2);
    assert.equal(sharing.uploads[0].blob, customVideo);
    assert.equal(sharing.uploads[0].role, 'media');
    assert.equal(sharing.uploads[0].mimeType, 'video/mp4');
    assert.equal(sharing.uploads[1].blob, customFont);
    assert.equal(sharing.uploads[1].role, 'font');
    assert.equal(sharing.uploads[1].mimeType, 'font/woff2');
    assert.match(link.value, /share-video-prompter\.html/);

    model.live = { text: 'Second lyric', index: 1 };
    model.settings.playbackRate = 1.25;
    playback.currentTime = 8;
    playback.playing = true;
    await env.subscribers[0]();
    await flushAsync();
    assert.equal(sharing.published.length, 2);
    assert.equal(sharing.published[1].text, 'Second lyric');
    assert.equal(sharing.published[1].playback.currentTime, 8);
    assert.equal(sharing.published[1].playback.playing, true);
    assert.equal(sharing.published[1].playback.playbackRate, 1.25);
    assert.equal(sharing.uploads.length, 2, 'unchanged background and font assets are reused');
    assert.equal(sharing.state.shareToken, 'a'.repeat(64));

    env.timers.advanceTime(251);
    playback.currentTime = 12.75;
    env.timers.runIntervals(250);
    await flushAsync();
    assert.equal(sharing.published.length, 3, 'the playback pump publishes a later currentTime');
    assert.equal(sharing.published[2].playback.currentTime, 12.75);
    assert.equal(sharing.uploads.length, 2, 'playback updates do not reupload unchanged media or fonts');

    revoke.click();
    assert.deepEqual(sharing.revokedTokens, ['a'.repeat(64)]);
    env.timers.runTimeouts(150);
    assert.equal(sharing.state.shareToken, '');
    assert.equal(link.hidden, true);
    assert.match(env.getElement('video-prompt-share-status').textContent, /revoked/i);

    create.click();
    await flushAsync();
    assert.equal(sharing.state.shareToken, 'b'.repeat(64));
    assert.equal(sharing.published.length, 4);
    assert.equal(sharing.uploads.length, 4, 'recreating after revoke uploads the media and font to the new share');
});

test('Video controller discards a stale upload and publishes only the latest media snapshot', async () => {
    let resolveFirstUpload;
    const sharing = makeSharingApi({
        uploadAsset: (_request, callNumber) => callNumber === 1
            ? new Promise(resolve => { resolveFirstUpload = resolve; })
            : Promise.resolve({ assetId: 'b'.repeat(64) }),
    });
    const oldVideo = namedBlob('old video', 'video/mp4', 'old.mp4');
    const newVideo = namedBlob('new video', 'video/mp4', 'new.mp4');
    const model = {
        outputBlanked: false,
        live: { text: 'Old lyric', index: 0 },
        settings: { fontFamily: 'Satoshi', fontSize: 48, playbackRate: 1 },
        background: { id: 'old-custom', version: '1', name: oldVideo.name, blob: oldVideo },
    };
    const playback = { currentTime: 1, playing: false };
    const env = loadVideoController(sharing, model, playback);
    env.getElement('video-lyrics-share').click();
    env.getElement('video-prompt-share-address').value = '192.168.1.50:8765';
    env.getElement('video-prompt-share-credential').value = 'e'.repeat(64);
    env.getElement('video-prompt-share-connect').click();
    await flushAsync();
    env.getElement('video-prompt-share-create').click();
    await flushAsync();
    assert.equal(sharing.uploads.length, 1, 'the initial snapshot is waiting on its media upload');

    model.live = { text: 'Latest lyric', index: 1 };
    model.background = { id: 'new-custom', version: '2', name: newVideo.name, blob: newVideo };
    playback.currentTime = 6;
    await env.subscribers[0]();
    await flushAsync(2);
    resolveFirstUpload({ assetId: 'a'.repeat(64) });
    await flushAsync(12);

    assert.equal(sharing.uploads.length, 2, 'the queued latest snapshot uploads its replacement media');
    assert.equal(sharing.uploads[0].blob, oldVideo);
    assert.equal(sharing.uploads[1].blob, newVideo);
    assert.equal(sharing.published.at(-1).text, 'Latest lyric');
    assert.equal(sharing.published.at(-1).mediaAssetId, 'b'.repeat(64));
    assert.equal(sharing.published.at(-1).background.name, 'new.mp4');
    assert.equal(sharing.published.some(state => state.mediaAssetId === 'a'.repeat(64)), false,
        'the stale upload address is never published to viewers');
});

test('Image and Video controllers surface the opened-before-auth credential diagnosis', async () => {
    const expectedMessage = 'The helper connection opened but closed before the controller credential was accepted. Check the 64-character helper credential and the helper output, then reconnect.';

    for (const kind of ['image', 'video']) {
        const { env, sockets, diagnosisCalls } = loadControllerWithSession(kind);
        const connect = env.getElement(`${kind}-prompt-share-connect`);
        assert.equal(connect.disabled, false, `${kind} Connect is available to the signed-in controller`);

        connect.click();
        assert.equal(sockets.length, 1, `${kind} creates its WebSocket synchronously from Connect`);
        sockets[0].open();
        assert.deepEqual(sockets[0].sent[0], { type: 'authenticate', credential: 'f'.repeat(64) });
        sockets[0].close();
        await flushAsync();

        assert.equal(
            env.getElement(`${kind}-prompt-share-status`).textContent,
            expectedMessage,
            `${kind} displays the credential diagnosis when the helper closes before authentication`,
        );
        assert.deepEqual(diagnosisCalls.map(({ phase, context, reason }) => ({ phase, context, reason })), [
            { phase: 'opened', context: 'controller', reason: 'connection' },
        ]);
    }
});

test('Image and Video connectAndWait diagnose no-open and no-auth watchdog timeouts', async () => {
    for (const kind of ['image', 'video']) {
        for (const phase of ['connecting', 'opened']) {
            const { env, sockets, diagnosisCalls } = loadControllerWithSession(kind);
            const connect = env.getElement(`${kind}-prompt-share-connect`);
            connect.click();
            assert.equal(sockets.length, 1, `${kind} creates a WebSocket through connectAndWait`);
            if (phase === 'opened') sockets[0].open();

            const watchdog = [...env.timers.timeouts.values()].find(timer => timer.delay === 15_000);
            assert.ok(watchdog, `${kind} has the controller watchdog for ${phase}`);
            env.timers.runTimeouts(15_000);
            await flushAsync();

            assert.equal(sockets[0].closed, true, `${kind} closes the timed-out connection`);
            assert.deepEqual(diagnosisCalls.map(({ phase: failurePhase, context, reason }) => ({
                phase: failurePhase,
                context,
                reason,
            })), [{ phase, context: 'controller', reason: 'timeout' }]);
            const status = env.getElement(`${kind}-prompt-share-status`).textContent;
            assert.match(status, /before the timeout/i);
            assert.match(status, phase === 'opened' ? /not authenticated/i : /did not open/i);
            assert.equal(connect.disabled, false, `${kind} re-enables Connect for retry`);
        }
    }
});
