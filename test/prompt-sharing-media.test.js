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

function makeViewerHarness(kind) {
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
    const appliedVideoStates = [];
    const playbackSyncs = [];
    let animationFrameId = 0;

    class MockWebSocket {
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
        receive(message) { this.emit('message', { data: JSON.stringify(message) }); }
    }

    const windowTarget = {
        location: { hash: `#lan=${token}&endpoint=${encodeURIComponent('ws://192.168.1.50:8765')}` },
        innerWidth: 1920,
        innerHeight: 1080,
        addEventListener(name, listener) { windowListeners.set(name, listener); },
    };
    if (kind === 'video') {
        windowTarget.eclyricsVideoStage = {
            validate: () => true,
            create: () => ({
                update: async state => { appliedVideoStates.push(state); return true; },
                syncPlayback: playback => playbackSyncs.push(playback),
                play: async () => {},
                destroy() {},
            }),
        };
        windowTarget.eclyricsVideoFonts = {
            allowedFamilies: ['Satoshi'],
            MAX_BYTES: 10 * 1024 * 1024,
            register: async () => 'ECVideoFont_custom',
            release() {},
        };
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
        location: { ...windowTarget.location, href: 'https://lyrics.example/share-video-prompter.html' },
        WebSocket: MockWebSocket,
        URL,
        URLSearchParams,
        firebase,
        localStorage: storageProxy('localStorage'),
        sessionStorage: storageProxy('sessionStorage'),
        indexedDB: storageProxy('indexedDB'),
        fetch: async () => ({ ok: false, status: 404, blob: async () => new Blob() }),
        Blob,
        Date,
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
        storageAccesses,
        firebaseAccesses,
        appliedVideoStates,
        playbackSyncs,
        windowListeners,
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
    assert.match(viewer.elements.get('image-share-status').textContent, /invalid Image prompt state/i);
    assert.equal(viewer.storageAccesses.length, 0);
    assert.equal(viewer.firebaseAccesses.length, 0);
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
    assert.match(viewer.elements.get('video-share-status').textContent, /invalid Video prompt state/i);
    assert.deepEqual(viewer.storageAccesses, []);
    assert.deepEqual(viewer.firebaseAccesses, []);
});

test('Image and Video controllers bound shared asset types, sizes, and synchronized state', () => {
    const image = read('public/js/features/image-lyrics/index.js');
    const video = read('public/js/features/video-lyrics/output.js');

    assert.match(image, /MAX_SHARED_IMAGE_BYTES=64\*1024\*1024/);
    assert.match(image, /RASTER_MIME_TYPES=new Set\(\['image\/avif','image\/bmp','image\/gif','image\/jpeg','image\/png','image\/webp'\]\)/);
    assert.match(image, /snapshot\.blob\.size>MAX_SHARED_IMAGE_BYTES/);
    assert.match(image, /uploadAsset\(snapshot\.blob,'media',snapshot\.mimeType\)/);
    assert.match(image, /kind:'image',mediaAssetId:assetId,blank:!snapshot\.blob,currentIndex:snapshot\.currentIndex,scrollTop:snapshot\.scrollTop,speed:snapshot\.speed,playing:snapshot\.playing,revision:imageShareRevision/);

    assert.match(video, /MAX_VIDEO_BYTES = 64 \* 1024 \* 1024/);
    assert.match(video, /VIDEO_MIME_TYPES = new Set\(\['video\/mp4', 'video\/ogg', 'video\/quicktime', 'video\/webm'\]\)/);
    assert.match(video, /source\.blob\.size > MAX_VIDEO_BYTES/);
    assert.match(video, /snapshot\.font\.blob\.size > 10 \* 1024 \* 1024/);
    assert.match(video, /useNativeOutput\) return Promise\.resolve\(\)/);
    assert.match(video, /kind: 'video',[\s\S]*?background,[\s\S]*?mediaAssetId,[\s\S]*?font,[\s\S]*?fontAssetId,[\s\S]*?playback: snapshot\.playback/);
});
