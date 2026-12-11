const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const exporterSource = fs.readFileSync(path.join(root, 'public/js/core/ndi-frame-exporter.js'), 'utf8');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const WIDTH = 1920;
const HEIGHT = 1080;
const BYTE_LENGTH = WIDTH * HEIGHT * 4;

function makeStyle(values = {}) {
    return Object.assign(values, {
        setProperty(name, value) { this[name] = value; },
    });
}

class FakeElement {
    constructor(tagName = 'div', { id = '', className = '' } = {}) {
        this.nodeType = 1;
        this.tagName = tagName.toUpperCase();
        this.id = id;
        this.className = className;
        this.style = makeStyle();
        this.childNodes = [];
        this.parentNode = null;
        this.removed = false;
        this.listeners = new Map();
    }

    append(...nodes) {
        for (const node of nodes) {
            node.parentNode = this;
            this.childNodes.push(node);
        }
    }

    prepend(node) {
        node.parentNode = this;
        this.childNodes.unshift(node);
    }

    setAttribute() {}

    remove() {
        this.removed = true;
        if (this.parentNode) this.parentNode.childNodes = this.parentNode.childNodes.filter(node => node !== this);
    }

    addEventListener(type, callback) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(callback);
    }

    removeEventListener(type, callback) {
        this.listeners.get(type)?.delete(callback);
    }

    dispatchEvent(type) {
        for (const callback of this.listeners.get(type) || []) callback();
    }

    matches(selector) {
        if (selector === '*') return true;
        const [tagName, className] = selector.split('.');
        return (!tagName || this.tagName.toLowerCase() === tagName.toLowerCase())
            && (!className || this.className.split(/\s+/).includes(className));
    }

    querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
    }

    querySelectorAll(selector) {
        const found = [];
        const visit = node => {
            for (const child of node.childNodes) {
                if (child.matches?.(selector)) found.push(child);
                visit(child);
            }
        };
        visit(this);
        return found;
    }

    cloneNode(deep = false) {
        const clone = new FakeElement(this.tagName, { id: this.id, className: this.className });
        clone.style = makeStyle({ ...this.style });
        if (deep) clone.append(...this.childNodes.map(child => child.cloneNode(true)));
        return clone;
    }
}

class FakeHTMLElement extends FakeElement {}

class FakeCanvas extends FakeElement {
    constructor(onReadback) {
        super('canvas');
        this.draws = [];
        this.readbackCalls = [];
        this.onReadback = onReadback;
        this.pixels = new Uint8ClampedArray(BYTE_LENGTH);
    }

    getContext() {
        return {
            setTransform() {},
            clearRect() {},
            fillRect() {},
            drawImage: (...args) => this.draws.push(args),
            getImageData: (...args) => {
                this.readbackCalls.push(args);
                if (this.onReadback) this.onReadback();
                return { data: this.pixels };
            },
        };
    }
}

function makeHarness({ kind = 'text', readbackError = null, styleSheets = [], fetchImpl, videoFontBlob } = {}) {
    const rafs = new Map();
    const cancelled = [];
    const urls = { revoked: [], created: [], blobs: [] };
    const fetchRequests = [];
    const fileReaderCalls = [];
    const canvas = new FakeCanvas(() => { if (readbackError) throw readbackError; });
    let frameId = 0;

    class TestURL extends URL {}
    TestURL.createObjectURL = blob => {
        const url = `blob:ndi-frame-${urls.created.length + 1}`;
        urls.created.push(url);
        urls.blobs.push(blob);
        return url;
    };
    TestURL.revokeObjectURL = url => urls.revoked.push(url);

    class FakeImage {
        set src(value) {
            this.value = value;
            queueMicrotask(() => this.onload?.());
        }
    }

    class FakeFileReader {
        readAsDataURL(blob) {
            fileReaderCalls.push(blob);
            this.result = `data:${blob.type || 'application/octet-stream'};base64,ZmFrZQ==`;
            queueMicrotask(() => this.onload?.());
        }
    }

    const video = new FakeElement('video', { className: 'video-stage-video' });
    Object.assign(video, { readyState: 2, videoWidth: 3840, videoHeight: 1080 });
    const overlay = new FakeElement('div', { className: 'video-stage-lyric' });
    const scrim = new FakeElement('div', { className: 'video-stage-scrim' });
    const stageCanvas = new FakeHTMLElement('div', { className: 'video-stage-canvas' });
    stageCanvas.append(video, scrim, overlay);
    const stage = new FakeHTMLElement(kind === 'text' ? 'div' : 'main', {
        id: ({ text: 'bgPrompter', image: 'image-prompter-stage', video: 'video-prompter-stage' })[kind],
    });
    if (kind === 'video') stage.append(stageCanvas);
    if (kind === 'image') {
        const imageContent = new FakeHTMLElement('div', { className: 'image-prompter-content' });
        stage.append(imageContent);
        const querySelector = stage.querySelector.bind(stage);
        stage.querySelector = selector => selector === '.image-prompter-content img'
            ? imageContent.querySelector('img')
            : querySelector(selector);
    }

    let svgMarkup = '';
    class FakeSerializer {
        serializeToString(node) {
            const values = [];
            const visit = current => {
                for (const [property, value] of Object.entries(current.style || {})) {
                    if (typeof value === 'string') values.push(`${property}:${value}`);
                }
                if (typeof current.textContent === 'string') values.push(current.textContent);
                for (const child of current.childNodes || []) visit(child);
            };
            visit(node);
            svgMarkup = `<svg>${values.join('\n')}</svg>`;
            return svgMarkup;
        }
    }

    class FakeMutationObserver {
        constructor(callback) { this.callback = callback; }
        observe() {}
        disconnect() {}
    }

    const document = {
        styleSheets,
        fonts: { ready: Promise.resolve() },
        createElement(tagName) { return tagName === 'canvas' ? canvas : new FakeElement(tagName); },
        createElementNS(_namespace, tagName) { return new FakeElement(tagName); },
    };
    const window = {
        eclyricsVideoFonts: videoFontBlob
            ? { descriptor: () => ({ blob: videoFontBlob }) }
            : undefined,
        addEventListener() {},
        removeEventListener() {},
    };
    const context = {
        window,
        document,
        HTMLElement: FakeHTMLElement,
        Node: { ELEMENT_NODE: 1 },
        URL: TestURL,
        Blob,
        FileReader: FakeFileReader,
        Image: FakeImage,
        XMLSerializer: FakeSerializer,
        MutationObserver: FakeMutationObserver,
        CSSRule: { FONT_FACE_RULE: 5 },
        HTMLMediaElement: { HAVE_CURRENT_DATA: 2 },
        location: { href: 'https://example.test/prompter.html', origin: 'https://example.test' },
        getComputedStyle(node) {
            return {
                length: 0,
                opacity: '1',
                visibility: node === video ? 'visible' : 'visible',
                fontFamily: 'Satoshi',
                backgroundImage: 'none',
                ...node.computedStyle,
            };
        },
        requestAnimationFrame(callback) {
            const id = ++frameId;
            rafs.set(id, callback);
            return id;
        },
        cancelAnimationFrame(id) {
            cancelled.push(id);
            rafs.delete(id);
        },
        console,
        URLSearchParams,
        fetch(url, options) {
            fetchRequests.push(String(url));
            return fetchImpl
                ? fetchImpl(url, options)
                : Promise.resolve({ ok: true, blob: async () => new Blob(['asset'], { type: 'image/png' }) });
        },
    };
    vm.runInNewContext(exporterSource, context, { filename: 'ndi-frame-exporter.js' });

    return {
        api: window.eclyricsNdiFrameExporter,
        stage,
        stageCanvas,
        imageContent: kind === 'image' ? stage.querySelector('.image-prompter-content') : null,
        video,
        overlay,
        scrim,
        FakeImage,
        canvas,
        urls,
        fetchRequests,
        fileReaderCalls,
        cancelled,
        get queuedFrames() { return rafs.size; },
        async runFrame(timestamp = 1_000) {
            const [id, callback] = rafs.entries().next().value || [];
            assert.ok(callback, 'a frame was queued');
            rafs.delete(id);
            return callback(timestamp);
        },
        get svgMarkup() { return svgMarkup; },
    };
}

test('all three desktop prompt pages load the NDI frame exporter', () => {
    for (const page of ['public/prompter.html', 'public/image-prompter.html', 'public/video-prompter.html']) {
        assert.match(read(page), /js\/core\/ndi-frame-exporter\.js/, `${page} loads the exporter`);
    }
});

test('Text, Image, and Video export from their existing EC Lyrics output stages at 1920x1080', async () => {
    for (const kind of ['text', 'image', 'video']) {
        const h = makeHarness({ kind });
        const exporter = h.api.create({ kind, stage: h.stage });
        assert.equal(exporter.width, WIDTH);
        assert.equal(exporter.height, HEIGHT);
        const pixels = await exporter.renderOnce();
        assert.equal(Object.prototype.toString.call(pixels), '[object Uint8Array]');
        assert.equal(pixels.byteLength, BYTE_LENGTH);
        assert.deepEqual(h.canvas.readbackCalls[0], [0, 0, WIDTH, HEIGHT]);
    }
});

test('Video export draws the active background first, then the existing lyrics and scrim DOM snapshot', async () => {
    const h = makeHarness({ kind: 'video' });
    const exporter = h.api.create({ kind: 'video', stage: h.stage });
    await exporter.renderOnce();

    assert.equal(h.canvas.draws.length, 2, 'the video frame and DOM overlay are drawn');
    assert.equal(h.canvas.draws[0][0], h.video, 'the current active video element is drawn first');
    assert.equal(h.canvas.draws[1][0] instanceof h.FakeImage, true, 'the EC Lyrics lyric/scrim SVG image is drawn over the video');
    assert.deepEqual(h.canvas.draws[0].slice(1), [960, 0, 1920, 1080, 0, 0, 1920, 1080],
        'wide videos use the same object-cover crop as the prompt stage');
    assert.equal(h.video.removed, false, 'the visible output video element is left untouched');
});

test('Image export draws the prompt Blob image directly with stage-relative scroll and fit coordinates', async () => {
    const h = makeHarness({ kind: 'image' });
    h.canvas.onReadback = () => {
        if (h.canvas.draws.some(([source]) => source instanceof h.FakeImage)) {
            throw Object.assign(new Error('Canvas is tainted by an SVG image'), { name: 'SecurityError' });
        }
    };
    const image = new FakeHTMLElement('img');
    Object.assign(image, {
        src: 'blob:https://example.test/image-1',
        complete: true,
        naturalWidth: 3840,
        naturalHeight: 2160,
        getBoundingClientRect: () => ({ left: 130, top: 25, width: 960, height: 540 }),
    });
    h.stage.getBoundingClientRect = () => ({ left: 100, top: 50, width: 960, height: 540 });
    h.imageContent.append(image);
    const exporter = h.api.create({ kind: 'image', stage: h.stage });

    const pixels = await exporter.renderOnce();

    assert.equal(pixels.byteLength, BYTE_LENGTH);
    assert.equal(h.canvas.draws[0][0], image);
    assert.deepEqual(h.canvas.draws[0].slice(1), [60, -50, WIDTH, HEIGHT],
        'the displayed image bounds map to the 1920x1080 stage, including scroll offset');
    assert.deepEqual(h.canvas.readbackCalls[0], [0, 0, WIDTH, HEIGHT]);
    assert.equal(h.urls.created.length, 0, 'the uploaded Blob is not nested in a serialized SVG');
});

test('Image export falls back to the existing SVG prompt renderer when no image is present', async () => {
    const h = makeHarness({ kind: 'image' });
    const message = new FakeHTMLElement('div', { className: 'image-prompter-message' });
    h.imageContent.append(message);
    const exporter = h.api.create({ kind: 'image', stage: h.stage });

    const pixels = await exporter.renderOnce();

    assert.equal(pixels.byteLength, BYTE_LENGTH);
    assert.equal(h.canvas.draws.length, 1);
    assert.equal(h.canvas.draws[0][0] instanceof h.FakeImage, true);
    assert.equal(h.urls.created.length, 1);
    assert.deepEqual(h.canvas.readbackCalls[0], [0, 0, WIDTH, HEIGHT]);
});

test('Image load and error events request a fresh NDI frame and listeners are removed on stop', async () => {
    const h = makeHarness({ kind: 'image' });
    const exporter = h.api.create({ kind: 'image', stage: h.stage });
    exporter.start(() => {});
    await h.runFrame(1_000);
    assert.equal(h.queuedFrames, 0);

    h.stage.dispatchEvent('load');
    assert.equal(h.queuedFrames, 1);
    await h.runFrame(1_030);
    h.stage.dispatchEvent('error');
    assert.equal(h.queuedFrames, 1);

    await exporter.stop();
    h.stage.dispatchEvent('load');
    h.stage.dispatchEvent('error');
    assert.equal(h.queuedFrames, 0, 'stopped exporter has no image listeners');
});

test('Text export caches fetched lyricsBg and active font Blob URLs across frames', async () => {
    const activeFontRule = {
        type: 5,
        style: { getPropertyValue: name => name === 'font-family' ? '"Satoshi"' : '' },
        cssText: '@font-face{font-family:"Satoshi";src:url("/assets/fonts/Satoshi.woff2")}',
    };
    const unusedFontRule = {
        type: 5,
        style: { getPropertyValue: name => name === 'font-family' ? '"Unused Font"' : '' },
        cssText: '@font-face{font-family:"Unused Font";src:url("/assets/fonts/unused.woff2")}',
    };
    const h = makeHarness({
        kind: 'text',
        styleSheets: [{
            href: 'https://example.test/assets/css/prompter.css',
            cssRules: [activeFontRule, unusedFontRule],
        }],
        fetchImpl: async url => ({
            ok: true,
            blob: async () => new Blob(['asset'], {
                type: String(url).includes('/fonts/') ? 'font/woff2' : 'image/png',
            }),
        }),
    });
    const background = new FakeHTMLElement('div', { id: 'lyricsBg' });
    background.computedStyle = { backgroundImage: 'url("/assets/images/lyrics-bg.png")' };
    h.stage.append(background);
    const exporter = h.api.create({ kind: 'text', stage: h.stage });

    await exporter.renderOnce();

    const backgroundUrl = h.urls.created.find((url, index) => h.urls.blobs[index]?.type === 'image/png');
    const fontUrl = h.urls.created.find((url, index) => h.urls.blobs[index]?.type === 'font/woff2');
    assert.ok(backgroundUrl?.startsWith('blob:'), 'background asset is represented by an object URL');
    assert.ok(fontUrl?.startsWith('blob:'), 'font asset is represented by an object URL');
    assert.ok(h.svgMarkup.includes(backgroundUrl));
    assert.ok(h.svgMarkup.includes(fontUrl));
    assert.doesNotMatch(h.svgMarkup, /base64,/i);
    assert.doesNotMatch(h.svgMarkup, /lyrics-bg\.png|Satoshi\.woff2|unused\.woff2/);
    assert.equal(h.fileReaderCalls.length, 0, 'assets do not pass through FileReader or Base64');
    assert.deepEqual(h.fetchRequests.sort(), [
        'https://example.test/assets/images/lyrics-bg.png',
        'https://example.test/assets/fonts/Satoshi.woff2',
    ].sort());

    const requestCount = h.fetchRequests.length;
    await exporter.renderOnce();

    assert.equal(h.fetchRequests.length, requestCount, 'the same background and font URLs use cached object URLs');
    assert.ok(h.svgMarkup.includes(backgroundUrl), 'the background object URL stays stable across frames');
    assert.ok(h.svgMarkup.includes(fontUrl), 'the font object URL stays stable across frames');
    assert.equal(h.urls.created.filter((url, index) => h.urls.blobs[index]?.type === 'image/png').length, 1);
    assert.equal(h.urls.created.filter((url, index) => h.urls.blobs[index]?.type === 'font/woff2').length, 1);
    assert.equal(h.fetchRequests.some(url => url.endsWith('/unused.woff2')), false, 'unused font files are not fetched');
});

test('Text export explains when a prompt background cannot be fetched for NDI', async () => {
    const h = makeHarness({
        kind: 'text',
        fetchImpl: async () => ({ ok: false, status: 404 }),
    });
    const background = new FakeHTMLElement('div', { id: 'lyricsBg' });
    background.computedStyle = { backgroundImage: 'url("/assets/images/missing-background.png")' };
    h.stage.append(background);
    const exporter = h.api.create({ kind: 'text', stage: h.stage });

    await assert.rejects(
        exporter.renderOnce(),
        /NDI could not embed the prompt background image\. Make sure it loads in EC Lyrics, then restart the NDI feed\./,
    );
});

test('Video export reuses one object URL for its selected custom Blob font', async () => {
    const family = 'ECVideoFont_0123456789abcdef0123456789abcdef';
    const fontBlob = new Blob(['custom font'], { type: 'font/woff2' });
    const h = makeHarness({ kind: 'video', videoFontBlob: fontBlob });
    h.overlay.computedStyle = { fontFamily: family };
    const exporter = h.api.create({ kind: 'video', stage: h.stage });

    await exporter.renderOnce();
    const fontUrl = h.urls.created.find((url, index) => h.urls.blobs[index] === fontBlob);
    assert.ok(fontUrl?.startsWith('blob:'));
    assert.ok(h.svgMarkup.includes(fontUrl));

    await exporter.renderOnce();

    assert.ok(h.svgMarkup.includes(fontUrl));
    assert.equal(h.urls.created.filter((url, index) => h.urls.blobs[index] === fontBlob).length, 1);
    assert.equal(h.fileReaderCalls.length, 0);
    assert.doesNotMatch(h.svgMarkup, /base64,/i);
});

test('destroy waits for in-flight frame delivery before revoking and clearing asset URLs', async () => {
    const activeFontRule = {
        type: 5,
        style: { getPropertyValue: name => name === 'font-family' ? '"Satoshi"' : '' },
        cssText: '@font-face{font-family:"Satoshi";src:url("/assets/fonts/Satoshi.woff2")}',
    };
    const h = makeHarness({
        kind: 'text',
        styleSheets: [{ href: 'https://example.test/assets/css/prompter.css', cssRules: [activeFontRule] }],
    });
    const background = new FakeHTMLElement('div', { id: 'lyricsBg' });
    background.computedStyle = { backgroundImage: 'url("/assets/images/lyrics-bg.png")' };
    h.stage.append(background);
    const exporter = h.api.create({ kind: 'text', stage: h.stage });
    let releaseDelivery;
    let notifyDeliveryStarted;
    const deliveryStarted = new Promise(resolve => { notifyDeliveryStarted = resolve; });
    const blockedDelivery = new Promise(resolve => { releaseDelivery = resolve; });
    exporter.start(async () => {
        notifyDeliveryStarted();
        await blockedDelivery;
    });

    const runningFrame = h.runFrame(1_000);
    await deliveryStarted;
    const resourceUrls = h.urls.created.filter((url, index) => {
        const mime = h.urls.blobs[index]?.type;
        return mime === 'image/png' || mime === 'font/woff2';
    });
    assert.equal(resourceUrls.length, 2);
    assert.equal(resourceUrls.some(url => h.urls.revoked.includes(url)), false,
        'asset and font object URLs stay alive while native frame delivery is pending');

    let destroyFinished = false;
    const destroying = exporter.destroy().then(() => { destroyFinished = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(destroyFinished, false, 'destroy waits for in-flight frame delivery');
    assert.equal(resourceUrls.some(url => h.urls.revoked.includes(url)), false);

    releaseDelivery();
    await Promise.all([runningFrame, destroying]);

    assert.equal(resourceUrls.every(url => h.urls.revoked.includes(url)), true,
        'destroy revokes background and font URLs after delivery completes');
    assert.deepEqual(h.urls.revoked.slice().sort(), h.urls.created.slice().sort(),
        'destroy or frame completion revokes every generated object URL');
    await exporter.destroy();
    assert.deepEqual(h.urls.revoked.slice().sort(), h.urls.created.slice().sort(),
        'destroy clears URL tracking so later destroy calls do not revoke again');
    assert.equal(h.fileReaderCalls.length, 0);
    await assert.rejects(exporter.renderOnce(), /frame exporter has stopped/i);
});

test('destroy after frame failure resolves and revokes cached background and font URLs', async () => {
    const activeFontRule = {
        type: 5,
        style: { getPropertyValue: name => name === 'font-family' ? '"Satoshi"' : '' },
        cssText: '@font-face{font-family:"Satoshi";src:url("/assets/fonts/Satoshi.woff2")}',
    };
    const h = makeHarness({
        kind: 'text',
        readbackError: Object.assign(new Error('Canvas is tainted'), { name: 'SecurityError' }),
        styleSheets: [{ href: 'https://example.test/assets/css/prompter.css', cssRules: [activeFontRule] }],
    });
    const background = new FakeHTMLElement('div', { id: 'lyricsBg' });
    background.computedStyle = { backgroundImage: 'url("/assets/images/lyrics-bg.png")' };
    h.stage.append(background);
    const errors = [];
    const exporter = h.api.create({ kind: 'text', stage: h.stage, onError: error => errors.push(error) });
    exporter.start(() => {});

    await h.runFrame(1_000);

    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /blocks canvas access/i);
    const resourceUrls = h.urls.created.filter((url, index) => {
        const mime = h.urls.blobs[index]?.type;
        return mime === 'image/png' || mime === 'font/woff2';
    });
    assert.equal(resourceUrls.length, 2);
    assert.equal(resourceUrls.some(url => h.urls.revoked.includes(url)), false);

    await assert.doesNotReject(exporter.destroy(), 'destroy resolves after a failed frame');

    assert.equal(resourceUrls.every(url => h.urls.revoked.includes(url)), true);
    assert.deepEqual(h.urls.revoked.slice().sort(), h.urls.created.slice().sort());
    await exporter.destroy();
    assert.deepEqual(h.urls.revoked.slice().sort(), h.urls.created.slice().sort(),
        'a second destroy call does not revoke cleared URLs again');
});

test('a stopped NDI pump cancels its queued frame and does not send or reschedule', async () => {
    const h = makeHarness();
    const exporter = h.api.create({ kind: 'text', stage: h.stage });
    let sentFrames = 0;
    exporter.start(() => { sentFrames++; });
    assert.equal(h.queuedFrames, 1);

    exporter.stop();

    assert.equal(exporter.active, false);
    assert.equal(h.queuedFrames, 0);
    assert.deepEqual(h.cancelled, [1]);
    assert.equal(sentFrames, 0);
});

test('NDI frame pump allows only one frame callback in flight and honors stop during a send', async () => {
    const h = makeHarness();
    const exporter = h.api.create({ kind: 'text', stage: h.stage });
    let releasePush;
    let sentFrames = 0;
    const pendingPush = new Promise(resolve => { releasePush = resolve; });
    exporter.start(async (pixels, info) => {
        sentFrames++;
        assert.equal(pixels.byteLength, BYTE_LENGTH);
        assert.equal(info.width, WIDTH);
        assert.equal(info.height, HEIGHT);
        await pendingPush;
    });

    const runningFrame = h.runFrame();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sentFrames, 1, 'one raw frame was handed to the native callback');
    assert.equal(h.queuedFrames, 0, 'the next animation frame waits until the native callback settles');
    exporter.stop();
    releasePush();
    await runningFrame;

    assert.equal(sentFrames, 1);
    assert.equal(h.queuedFrames, 0, 'stopping prevents a new NDI frame after the pending send');
});

test('canvas security errors become a clear Video source CORS error', async () => {
    const h = makeHarness({
        kind: 'video',
        readbackError: Object.assign(new Error('Canvas is tainted'), { name: 'SecurityError' }),
    });
    const exporter = h.api.create({ kind: 'video', stage: h.stage });

    await assert.rejects(exporter.renderOnce(), /video source blocks canvas access.*Enable CORS/i);
});
