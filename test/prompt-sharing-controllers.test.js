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

function makeEnvironment({ fixedTime = null, fetchImpl } = {}) {
    const elements = new Map();
    const documentListeners = new Map();
    const windowListeners = new Map();
    const timeouts = new Map();
    const intervals = new Map();
    const fetchCalls = [];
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
        fetch: async (...args) => {
            fetchCalls.push(args);
            return fetchImpl ? fetchImpl(...args) : {
                ok: true,
                status: 200,
                async json() {
                    return {
                        endpoints: ['ws://192.168.1.50:8765'],
                        ticket: 'a'.repeat(64),
                        expiresInMs: 60_000,
                    };
                },
            };
        },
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
    return { context, document, window, elements, timers, fetchCalls, getElement };
}

function makeSharingApi({ uploadAsset, connectToShareService } = {}) {
    const state = { connected: false, signedIn: true, shareToken: '', activeKind: null, wsEndpoint: '' };
    const uploads = [];
    const published = [];
    const connections = [];
    const revokedTokens = [];
    let nextShareIndex = 0;
    let nextAssetIndex = 0;
    const api = {
        async connectToShareService() {
            connections.push({});
            if (connectToShareService) {
                await connectToShareService({ state, attempt: connections.length });
            } else {
                state.connected = true;
                state.wsEndpoint = 'ws://192.168.1.50:8765';
            }
            return { ...state };
        },
        getShareState() { return { ...state }; },
        async ensureShare(kind) {
            if (state.shareToken) return state.shareToken;
            state.shareToken = String.fromCharCode('a'.charCodeAt(0) + nextShareIndex++).repeat(64);
            state.activeKind = kind;
            state.connected = true;
            state.ready = false;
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
            state.ready = true;
            state.lastState = current;
            return true;
        },
        createShareUrl(page) { return `https://lyrics.example/${page}#lan=${state.shareToken}&endpoint=${encodeURIComponent(state.wsEndpoint)}`; },
        revoke() {
            if (state.shareToken) revokedTokens.push(state.shareToken);
            state.shareToken = '';
            state.connected = false;
            state.ready = false;
            state.activeKind = null;
        },
    };
    return {
        api,
        state,
        uploads,
        published,
        connections,
        revokedTokens,
        disconnect() { state.connected = false; },
    };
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
            assert.ok(['local-network', 'loopback-network'].includes(descriptor.name));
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

function installConcurrentPromptSharingSession(env) {
    const hosts = [];
    env.context.CustomEvent = class {
        constructor(type, init = {}) { this.type = type; this.detail = init.detail; }
    };
    env.context.URLSearchParams = URLSearchParams;
    env.document.dispatchEvent = event => env.document.dispatch(event.type, event);
    env.window.__eclyricsAuth = {
        ready: true,
        user: { uid: 'signed-in-controller', isAnonymous: false, async getIdToken() { return 'firebase-token'; } },
    };
    env.window.eclyricsPromptShareEndpoint = 'https://signal.example';
    env.window.eclyricsPromptRTC = {
        async createHost({ onEnded }) {
            const index = hosts.length;
            const token = String.fromCharCode(97 + index).repeat(64);
            const published = [];
            const uploads = [];
            const host = {
                room: token,
                viewerKey: String.fromCharCode(120 + index).repeat(64),
                published,
                uploads,
                closed: false,
                onEnded,
                publish(state) { published.push(state); },
                async storeAsset(blob, role, mimeType) {
                    uploads.push({ blob, role, mimeType });
                    return { assetId: String.fromCharCode(49 + index).repeat(64) };
                },
                close() { this.closed = true; },
            };
            hosts.push(host);
            return host;
        },
    };
    vm.runInNewContext(promptSharingSession, env.context, { filename: 'session.js' });
    return { api: env.window.eclyricsPromptSharing, hosts };
}

test('Text, Image, and Video share links have independent sessions and can be revoked separately', async () => {
    const env = makeEnvironment();
    const { api, hosts } = installConcurrentPromptSharingSession(env);

    const textToken = await api.ensureShare('text');
    api.publishState({ kind: 'text', html: '<p>Text cue</p>', theme: 'lyrics' });
    const imageToken = await api.ensureShare('image');
    api.publishState({ kind: 'image', mediaAssetId: '1'.repeat(64) });
    const videoToken = await api.ensureShare('video');
    api.publishState({ kind: 'video', text: 'Video cue' });

    assert.equal(api.getShareState('text').shareToken, textToken);
    assert.equal(api.getShareState('image').shareToken, imageToken);
    assert.equal(api.getShareState('video').shareToken, videoToken);
    assert.match(api.createShareUrl('share-prompter.html'), /room=a{64}/);
    assert.match(api.createShareUrl('share-image-prompter.html'), /room=b{64}/);
    assert.match(api.createShareUrl('share-video-prompter.html'), /room=c{64}/);
    const imageBlob = new Blob(['image bytes'], { type: 'image/png' });
    await api.uploadAsset(imageBlob, 'media', 'image/png', 'image');
    assert.equal(hosts[1].uploads[0].blob, imageBlob, 'Image assets go to the Image room');
    assert.equal(hosts[0].uploads.length, 0, 'Text rooms never receive media assets');

    api.revoke(textToken, 'text');
    assert.equal(api.getShareState('text').connected, false);
    assert.equal(api.getShareState('image').shareToken, imageToken);
    assert.equal(api.getShareState('video').shareToken, videoToken);

    api.revoke(imageToken, 'image');
    assert.equal(api.getShareState('image').connected, false);
    assert.equal(api.getShareState('video').shareToken, videoToken);
    api.revoke(videoToken, 'video');
    assert.deepEqual(hosts.map(host => host.closed), [true, true, true]);
});

test('closing the controller clears all simultaneous prompt share sessions', async () => {
    const env = makeEnvironment();
    const { api, hosts } = installConcurrentPromptSharingSession(env);

    for (const kind of ['text', 'image', 'video']) {
        await api.ensureShare(kind);
        api.publishState({ kind });
    }
    env.window.dispatch('pagehide');

    for (const kind of ['text', 'image', 'video']) assert.equal(api.getShareState(kind).connected, false);
    assert.deepEqual(hosts.map(host => host.closed), [true, true, true]);
});

async function loadControllerWithSession(kind) {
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
    if (kind === 'image') {
        const input = findElements(env.getElement('image-lyrics-blocks'), element => element.tagName === 'INPUT' && element.type === 'file')[0];
        input.onchange({ target: { files: [namedBlob('image', 'image/png', 'image.png')], value: '' } });
    }
    env.getElement(`${kind}-lyrics-share`).click();
    await flushAsync();
    return { env, sockets, diagnosisCalls };
}

test('Image controller creates, updates, reuses and revokes a media share', async () => {
    const sharing = makeSharingApi();
    const env = loadImageController(sharing);
    const shareButton = env.getElement('image-lyrics-share');
    const shareDialog = env.getElement('image-prompt-share-dialog');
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
    await flushAsync();
    assert.equal(sharing.state.connected, false);
    assert.deepEqual(sharing.connections, [], 'opening Share does not create a room');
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
    env.document.dispatch('eclyrics-prompt-share-changed', { detail: { kind: 'image', message: 'Share link revoked.' } });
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

test('Image sharing is available before image selection and explains what is needed', () => {
    const sharing = makeSharingApi();
    const env = loadImageController(sharing);
    const shareButton = env.getElement('image-lyrics-share');
    const create = env.getElement('image-prompt-share-create');

    assert.equal(shareButton.disabled, false, 'signed-in browser users can find Image sharing');
    shareButton.click();
    assert.match(env.getElement('image-prompt-share-status').textContent, /choose an image/i);
    assert.equal(create.disabled, true, 'a link cannot be created until an image is selected');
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
    const revoke = env.getElement('video-prompt-share-revoke');
    const link = env.getElement('video-prompt-share-link');

    shareButton.click();
    await flushAsync();
    assert.equal(sharing.state.connected, false);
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
    env.document.dispatch('eclyrics-prompt-share-changed', { detail: { kind: 'video', message: 'Share link revoked.' } });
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
