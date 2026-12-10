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

    addEventListener() {}

    removeEventListener() {}

    matches(selector) {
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

function makeHarness({ kind = 'text', readbackError = null } = {}) {
    const rafs = new Map();
    const cancelled = [];
    const urls = { revoked: [], created: [] };
    const canvas = new FakeCanvas(() => { if (readbackError) throw readbackError; });
    let frameId = 0;

    class TestURL extends URL {}
    TestURL.createObjectURL = () => {
        const url = `blob:ndi-frame-${urls.created.length + 1}`;
        urls.created.push(url);
        return url;
    };
    TestURL.revokeObjectURL = url => urls.revoked.push(url);

    class FakeImage {
        set src(value) {
            this.value = value;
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

    let svgMarkup = '';
    class FakeSerializer {
        serializeToString(node) {
            svgMarkup = `<svg>${node.childNodes.length}</svg>`;
            return svgMarkup;
        }
    }

    class FakeMutationObserver {
        constructor(callback) { this.callback = callback; }
        observe() {}
        disconnect() {}
    }

    const document = {
        styleSheets: [],
        fonts: { ready: Promise.resolve() },
        createElement(tagName) { return tagName === 'canvas' ? canvas : new FakeElement(tagName); },
        createElementNS(_namespace, tagName) { return new FakeElement(tagName); },
    };
    const window = {
        eclLyricsVideoFonts: undefined,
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
    };
    vm.runInNewContext(exporterSource, context, { filename: 'ndi-frame-exporter.js' });

    return {
        api: window.eclyricsNdiFrameExporter,
        stage,
        stageCanvas,
        video,
        overlay,
        scrim,
        FakeImage,
        canvas,
        urls,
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
