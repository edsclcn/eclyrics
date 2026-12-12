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
        getPropertyValue(name) { return this[name] || ''; },
        getPropertyPriority() { return ''; },
        *[Symbol.iterator]() {
            yield* Object.keys(this).filter(name => typeof this[name] === 'string');
        },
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
        const matchesSimple = (value, element = this) => {
            if (value === '*') return true;
            if (value.startsWith('#')) return element.id === value.slice(1);
            const [tagName, className] = value.split('.');
            return (!tagName || element.tagName.toLowerCase() === tagName.toLowerCase())
                && (!className || element.className.split(/\s+/).includes(className));
        };
        const matchesSelector = value => {
            const parts = value.trim().split(/\s+/);
            if (!matchesSimple(parts.at(-1))) return false;
            let ancestor = this.parentNode;
            for (let index = parts.length - 2; index >= 0; index--) {
                while (ancestor && !matchesSimple(parts[index], ancestor)) ancestor = ancestor.parentNode;
                if (!ancestor) return false;
                ancestor = ancestor.parentNode;
            }
            return true;
        };
        return selector.split(',').some(matchesSelector);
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
    constructor(onReadback, webglContext = null) {
        super('canvas');
        this.draws = [];
        this.readbackCalls = [];
        this.onReadback = onReadback;
        this.webglContext = webglContext;
        this.pixels = new Uint8ClampedArray(BYTE_LENGTH);
    }

    getContext(type = '2d') {
        if (type === 'webgl2') return this.webglContext;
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

function makeFakeWebGL2(readbackBytes = [0x10, 0x80, 0x80, 0x20], { packError = false } = {}) {
    const calls = { shaderSources: [], textureStorage: [], pixelStore: [], viewport: null, readPixels: null, drawArrays: null };
    let packErrorPending = false;
    const gl = {
        COMPILE_STATUS: 1,
        VERTEX_SHADER: 2,
        FRAGMENT_SHADER: 3,
        LINK_STATUS: 4,
        TEXTURE_2D: 5,
        TEXTURE_MIN_FILTER: 6,
        TEXTURE_MAG_FILTER: 7,
        TEXTURE_WRAP_S: 8,
        TEXTURE_WRAP_T: 9,
        NEAREST: 10,
        CLAMP_TO_EDGE: 11,
        RGBA8: 12,
        FRAMEBUFFER: 13,
        COLOR_ATTACHMENT0: 14,
        FRAMEBUFFER_COMPLETE: 15,
        BLEND: 16,
        DITHER: 17,
        TEXTURE0: 18,
        UNPACK_FLIP_Y_WEBGL: 19,
        UNPACK_PREMULTIPLY_ALPHA_WEBGL: 20,
        UNPACK_COLORSPACE_CONVERSION_WEBGL: 21,
        NONE: 22,
        TRIANGLES: 23,
        NO_ERROR: 0,
        RGBA: 24,
        UNSIGNED_BYTE: 25,
        createShader: type => ({ type }),
        shaderSource(_shader, source) { calls.shaderSources.push(source); },
        compileShader() {},
        getShaderParameter() { return true; },
        getShaderInfoLog() { return ''; },
        deleteShader() {},
        createProgram: () => ({}),
        attachShader() {},
        linkProgram() {},
        getProgramParameter() { return true; },
        getProgramInfoLog() { return ''; },
        deleteProgram() {},
        createTexture: () => ({}),
        createFramebuffer: () => ({}),
        createVertexArray: () => ({}),
        bindTexture() {},
        texParameteri() {},
        texStorage2D(...args) { calls.textureStorage.push(args); },
        bindFramebuffer() {},
        framebufferTexture2D() {},
        checkFramebufferStatus() { return this.FRAMEBUFFER_COMPLETE; },
        useProgram() {},
        getUniformLocation: () => ({}),
        uniform1i() {},
        bindVertexArray() {},
        disable() {},
        viewport(...args) { calls.viewport = args; },
        isContextLost() { return false; },
        activeTexture() {},
        pixelStorei(...args) { calls.pixelStore.push(args); },
        texSubImage2D() {},
        drawArrays(...args) {
            calls.drawArrays = args;
            if (packError) packErrorPending = true;
        },
        getError() {
            if (packErrorPending) {
                packErrorPending = false;
                return 1282; // INVALID_OPERATION
            }
            return this.NO_ERROR;
        },
        readPixels(...args) {
            calls.readPixels = args.slice(0, 6);
            args[6].set(readbackBytes);
        },
        deleteVertexArray() {},
        deleteFramebuffer() {},
        deleteTexture() {},
    };
    return { gl, calls };
}

function makeHarness({
    kind = 'text', readbackError = null, styleSheets = [], fetchImpl, videoFontBlob,
    deferSvgLoads = false, onSvgLoadStarted = () => {}, reportNdiDiagnostics = () => {},
    desktopWindows = false, webgl2 = false, webglReadbackBytes, webglPackError = false,
} = {}) {
    const rafs = new Map();
    const cancelled = [];
    const svgSources = [];
    const fetchRequests = [];
    const fileReaderCalls = [];
    const pendingSvgLoads = [];
    const reportedDiagnostics = [];
    const warnings = [];
    const fakeWebGL2 = webgl2 ? makeFakeWebGL2(webglReadbackBytes, { packError: webglPackError }) : null;
    const canvas = new FakeCanvas(() => { if (readbackError) throw readbackError; });
    let frameId = 0;
    let clockNow = 0;
    let deliverMutations;
    let canvasCreated = false;

    class FakeImage {
        set src(value) {
            svgSources.push(value);
            if (deferSvgLoads) {
                pendingSvgLoads.push(() => this.onload?.());
                onSvgLoadStarted();
            } else {
                queueMicrotask(() => this.onload?.());
            }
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
        observe() { deliverMutations = this.callback; }
        disconnect() { deliverMutations = undefined; }
    }

    const document = {
        styleSheets,
        fonts: { ready: Promise.resolve() },
        createElement(tagName) {
            if (tagName !== 'canvas') return new FakeElement(tagName);
            if (canvasCreated) return new FakeCanvas(undefined, fakeWebGL2?.gl || null);
            canvasCreated = true;
            return canvas;
        },
        createElementNS(_namespace, tagName) { return new FakeElement(tagName); },
    };
    const window = {
        eclyricsVideoFonts: videoFontBlob
            ? { descriptor: () => ({ blob: videoFontBlob }) }
            : undefined,
        eclyricsTauriBridge: {
            isTauri: desktopWindows,
            isWindows: desktopWindows,
            reportNdiDiagnostics(snapshot) {
                reportedDiagnostics.push(snapshot);
                reportNdiDiagnostics(snapshot);
            },
        },
        addEventListener() {},
        removeEventListener() {},
    };
    const context = {
        window,
        document,
        HTMLElement: FakeHTMLElement,
        Node: { ELEMENT_NODE: 1 },
        URL,
        Blob,
        FileReader: FakeFileReader,
        Image: FakeImage,
        XMLSerializer: FakeSerializer,
        MutationObserver: FakeMutationObserver,
        CSSRule: { FONT_FACE_RULE: 5 },
        HTMLMediaElement: { HAVE_CURRENT_DATA: 2 },
        performance: { now: () => clockNow },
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
        console: {
            warn(...args) { warnings.push(args); },
            error: console.error.bind(console),
            log: console.log.bind(console),
        },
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
        webglCalls: fakeWebGL2?.calls || null,
        svgSources,
        fetchRequests,
        fileReaderCalls,
        reportedDiagnostics,
        warnings,
        cancelled,
        now() { return clockNow; },
        advanceClock(milliseconds) { clockNow += milliseconds; },
        get pendingSvgLoadCount() { return pendingSvgLoads.length; },
        releaseNextSvgLoad() {
            const release = pendingSvgLoads.shift();
            assert.ok(release, 'an SVG image load is pending');
            release();
        },
        mutate(records) { deliverMutations?.(records); },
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

test('Text, Image, and Video export from their existing EC Lyrics output stages into 1920x1080 frames', async () => {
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

test('Windows WebGL2 output packs UYVY bytes and sends UYVY metadata', async () => {
    const readbackBytes = [0x10, 0x81, 0x82, 0x20];
    const h = makeHarness({ kind: 'image', desktopWindows: true, webgl2: true, webglReadbackBytes: readbackBytes });
    const exporter = h.api.create({ kind: 'image', stage: h.stage });
    let delivered;
    exporter.start((pixels, info) => { delivered = { pixels, info }; });
    await h.runFrame(1_000);
    await new Promise(resolve => setImmediate(resolve));

    assert.ok(delivered, 'a WebGL2 packed frame is sent');
    assert.equal(delivered.info.width, WIDTH);
    assert.equal(delivered.info.height, HEIGHT);
    assert.equal(delivered.info.format, 'uyvy');
    assert.equal(delivered.pixels.byteLength, WIDTH * HEIGHT * 2);
    assert.deepEqual(Array.from(delivered.pixels.subarray(0, 4)), readbackBytes);
    assert.deepEqual(h.webglCalls.viewport, [0, 0, WIDTH / 2, HEIGHT]);
    assert.deepEqual(h.webglCalls.readPixels.slice(0, 4), [0, 0, WIDTH / 2, HEIGHT]);
    assert.deepEqual(h.webglCalls.textureStorage.map(call => call.slice(3)), [
        [WIDTH, HEIGHT], [WIDTH / 2, HEIGHT],
    ]);

    const fragmentShader = h.webglCalls.shaderSources.find(source => source.includes('packedUyvy'));
    assert.match(fragmentShader, /int pairX = int\(gl_FragCoord\.x\) \* 2;/);
    assert.match(fragmentShader, /int row = textureSize\(uSource, 0\)\.y - 1 - int\(gl_FragCoord\.y\);/);
    assert.match(fragmentShader, /packedUyvy = vec4\(\s*\(first\.y \+ second\.y\) \* 0\.5,\s*first\.x,\s*\(first\.z \+ second\.z\) \* 0\.5,\s*second\.x/s,
        'each output texel is emitted in U, Y0, V, Y1 byte order');
    assert.match(fragmentShader, /0\.182586, 0\.614231, 0\.062007/);
    assert.match(fragmentShader, /-0\.100644, -0\.338572, 0\.439216/);
    assert.match(fragmentShader, /0\.439216, -0\.398942, -0\.040274/);
    await exporter.destroy();
});

test('Windows output falls back to RGBA when WebGL2 is unavailable', async () => {
    const h = makeHarness({ kind: 'image', desktopWindows: true });
    const exporter = h.api.create({ kind: 'image', stage: h.stage });
    let delivered;
    exporter.start((pixels, info) => { delivered = { pixels, info }; });
    await h.runFrame(1_000);
    await new Promise(resolve => setImmediate(resolve));

    assert.ok(delivered);
    assert.equal(delivered.info.format, 'rgba');
    assert.equal(delivered.pixels.byteLength, BYTE_LENGTH);
    assert.equal(h.warnings.length, 1, 'the UYVY packer failure is reported while this feed uses RGBA');
    assert.match(h.warnings[0][0], /WebGL2 could not start.*using RGBA/i);
    await exporter.destroy();
});

test('UYVY pack failure stops that feed while a fresh exporter falls back to RGBA', async () => {
    const h = makeHarness({ kind: 'image', desktopWindows: true, webgl2: true, webglPackError: true });
    const errors = [];
    const uyvyExporter = h.api.create({ kind: 'image', stage: h.stage, onError: error => errors.push(error) });
    uyvyExporter.setSession('uyvy-pack-error');
    uyvyExporter.start(() => assert.fail('the failed UYVY frame must not be sent'));
    await uyvyExporter.setProfiling(true, 'uyvy-pack-error');

    assert.equal(uyvyExporter.getDiagnostics().pixelFormat, 'uyvy', 'the selected feed keeps its UYVY format');
    await h.runFrame(1_000);

    assert.equal(uyvyExporter.active, false, 'a pack failure stops the selected feed');
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /could not be packed for NDI/i);
    assert.equal(uyvyExporter.getDiagnostics().pixelFormat, 'uyvy', 'the failed feed does not change format mid-session');
    await uyvyExporter.destroy();

    const rgbaExporter = h.api.create({ kind: 'image', stage: h.stage });
    rgbaExporter.setSession('fresh-rgba-feed');
    let deliveredFormat = null;
    rgbaExporter.start((_pixels, info) => { deliveredFormat = info.format; });
    await rgbaExporter.setProfiling(true, 'fresh-rgba-feed');
    assert.equal(rgbaExporter.getDiagnostics().pixelFormat, 'rgba', 'the module-scoped fallback applies to a new feed');
    await h.runFrame(1_034);
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(deliveredFormat, 'rgba');
    await rgbaExporter.destroy();
});

test('non-Windows output keeps RGBA mode and metadata', async () => {
    const h = makeHarness({ kind: 'image' });
    const exporter = h.api.create({ kind: 'image', stage: h.stage });
    let delivered;
    exporter.start((pixels, info) => { delivered = { pixels, info }; });
    await h.runFrame(1_000);
    await new Promise(resolve => setImmediate(resolve));

    assert.ok(delivered);
    assert.equal(delivered.info.format, 'rgba');
    assert.equal(delivered.pixels.byteLength, BYTE_LENGTH);
    assert.deepEqual(h.canvas.readbackCalls[0], [0, 0, WIDTH, HEIGHT]);
    await exporter.destroy();
});

test('NDI profiling attaches bounded stage timings and increasing sequence numbers to frames', async () => {
    const h = makeHarness({ kind: 'text' });
    const exporter = h.api.create({ kind: 'text', stage: h.stage });
    exporter.setSession('profile-session');
    exporter.start(() => 'sent');
    await exporter.setProfiling(true, 'profile-session');

    const firstPixels = await exporter.renderOnce();
    const firstProfile = h.api.takeFrameProfile(firstPixels);
    const secondPixels = await exporter.renderOnce();
    const secondProfile = h.api.takeFrameProfile(secondPixels);

    assert.equal(firstProfile.sequence, 1);
    assert.equal(secondProfile.sequence, 2);
    for (const name of ['domCloneMs', 'computedStyleMs', 'svgSerializeMs', 'svgImageLoadMs', 'canvasComposeMs', 'pixelReadbackMs', 'renderMs']) {
        assert.ok(firstProfile[name] >= 0, `${name} is measured`);
    }
    assert.equal(h.api.takeFrameProfile(firstPixels), null, 'a frame profile is consumed once');
    await exporter.destroy();
});

test('simultaneous Text and Video exporters keep frame diagnostics isolated by kind and session', async () => {
    const h = makeHarness({ kind: 'text' });
    h.stage.id = 'preview-viewfinder-stage';
    const textContent = new FakeHTMLElement('div', { id: 'lyrics-preview-viewfinder' });
    textContent.textContent = 'Text cue';
    h.stage.append(textContent);

    const videoStage = new FakeHTMLElement('main', { id: 'video-prompter-stage' });
    videoStage.append(h.stageCanvas);
    const text = h.api.create({ kind: 'text', stage: h.stage });
    const video = h.api.create({ kind: 'video', stage: videoStage });
    text.setSession('text-session');
    video.setSession('video-session');
    text.start(() => 'sent');
    video.start(() => 'sent');
    assert.equal(await h.api.setProfiling('text', true, 'text-session'), true);
    assert.equal(await h.api.setProfiling('video', true, 'video-session'), true);

    const textPixels = await text.renderOnce();
    const videoPixels = await video.renderOnce();
    const textProfile = h.api.takeFrameProfile('text', 'text-session', textPixels);
    const videoProfile = h.api.takeFrameProfile('video', 'video-session', videoPixels);
    h.api.recordBridgeResult('text', 'text-session', textProfile, 2, 'sent', 'shared');
    h.api.recordBridgeResult('video', 'video-session', videoProfile, 5, 'sent', 'raw');

    const textDiagnostics = h.api.getDiagnostics('text', 'text-session');
    const videoDiagnostics = h.api.getDiagnostics('video', 'video-session');
    assert.equal(textProfile.sessionId, 'text-session');
    assert.equal(videoProfile.sessionId, 'video-session');
    assert.equal(textDiagnostics.kind, 'text');
    assert.equal(textDiagnostics.sharedTransportSuccesses, 1);
    assert.equal(textDiagnostics.rawTransportSuccesses, 0);
    assert.equal(videoDiagnostics.kind, 'video');
    assert.equal(videoDiagnostics.sharedTransportSuccesses, 0);
    assert.equal(videoDiagnostics.rawTransportSuccesses, 1);

    await text.destroy();
    await video.destroy();
});

test('NDI diagnostics distinguish shared, raw, and raw-fallback frame deliveries', async () => {
    const h = makeHarness({ kind: 'image' });
    const exporter = h.api.create({ kind: 'image', stage: h.stage });
    exporter.setSession('transport-session');
    exporter.start(() => 'sent');
    await exporter.setProfiling(true, 'transport-session');

    for (const transport of ['shared', 'raw', 'raw-fallback']) {
        const pixels = await exporter.renderOnce();
        const frameProfile = h.api.takeFrameProfile(pixels);
        assert.equal(frameProfile.sessionId, 'transport-session');
        exporter.recordBridgeResult(frameProfile, 1, 'sent', transport);
    }

    const diagnostics = h.api.getDiagnostics();
    assert.equal(diagnostics.sharedTransportSuccesses, 1);
    assert.equal(diagnostics.rawTransportSuccesses, 2, 'fallback frames are included in raw successes');
    assert.equal(diagnostics.sharedTransportFallbacks, 1);
    assert.equal(diagnostics.acceptedFrames, 3);
    await exporter.destroy();
});

test('NDI profiling aggregates render stages only while the feed is active', async () => {
    const h = makeHarness({ kind: 'text' });
    const exporter = h.api.create({ kind: 'text', stage: h.stage });

    await exporter.renderOnce();
    assert.equal(h.api.getDiagnostics().renderedFrames, 0, 'manual renderOnce does not enter the live feed counters');

    exporter.start(() => 'sent');
    exporter.setSession('profile-session');
    await exporter.setProfiling(true, 'profile-session');
    await h.runFrame(1_000);
    await new Promise(resolve => setImmediate(resolve));

    const diagnostics = h.api.getDiagnostics();
    assert.equal(diagnostics.attemptedFrames, 1);
    assert.equal(diagnostics.renderedFrames, 1);
    assert.equal(diagnostics.metrics.domCloneMs.samples, 1);
    assert.equal(diagnostics.metrics.pixelReadbackMs.samples, 1);
    assert.equal(diagnostics.metrics.renderMs.samples, 1);
    assert.ok(diagnostics.metrics.pixelReadbackMs.p95 >= 0);
    await exporter.destroy();
});

test('NDI video overlay metrics count only Video builds and cache hits', async () => {
    for (const kind of ['text', 'image']) {
        const h = makeHarness({ kind });
        const exporter = h.api.create({ kind, stage: h.stage });
        exporter.setSession(`${kind}-overlay-metrics`);
        exporter.start(() => 'sent');
        await exporter.setProfiling(true, `${kind}-overlay-metrics`);
        await exporter.renderOnce();
        await exporter.renderOnce();

        const diagnostics = h.api.getDiagnostics();
        assert.equal(diagnostics.videoOverlayBuilds, 0, `${kind} fallback SVG is not a Video overlay build`);
        assert.equal(diagnostics.videoOverlayCacheHits, 0, `${kind} fallback SVG is not a Video overlay cache hit`);
        await exporter.destroy();
    }

    const h = makeHarness({ kind: 'video' });
    const exporter = h.api.create({ kind: 'video', stage: h.stage });
    exporter.setSession('video-overlay-metrics');
    exporter.start(() => 'sent');
    await exporter.setProfiling(true, 'video-overlay-metrics');
    await exporter.renderOnce();
    await exporter.renderOnce();

    const diagnostics = h.api.getDiagnostics();
    assert.equal(diagnostics.videoOverlayBuilds, 1, 'Video builds its overlay once');
    assert.equal(diagnostics.videoOverlayCacheHits, 1, 'the next Video frame reuses the cached overlay');
    await exporter.destroy();
});

test('NDI profiling is opt-in, session-bound, and freezes a completed snapshot when stopped', async () => {
    const h = makeHarness({ kind: 'image' });
    const exporter = h.api.create({ kind: 'image', stage: h.stage });
    exporter.setSession('profile-session-1');
    exporter.start(() => 'sent');

    const unprofiledPixels = await exporter.renderOnce();
    assert.equal(h.api.takeFrameProfile(unprofiledPixels), null);
    const unprofiled = h.api.getDiagnostics();
    assert.deepEqual({
        attemptedFrames: unprofiled.attemptedFrames,
        renderedFrames: unprofiled.renderedFrames,
        coalescedUpdates: unprofiled.coalescedUpdates,
        replacedFrames: unprofiled.replacedFrames,
        acceptedFrames: unprofiled.acceptedFrames,
        nativeBusyDrops: unprofiled.nativeBusyDrops,
    }, {
        attemptedFrames: 0,
        renderedFrames: 0,
        coalescedUpdates: 0,
        replacedFrames: 0,
        acceptedFrames: 0,
        nativeBusyDrops: 0,
    }, 'disabled profiling leaves all frame counters at zero');
    assert.deepEqual(JSON.parse(JSON.stringify(unprofiled.metrics)), {});
    assert.equal(await exporter.setProfiling(true, 'stale-session'), false, 'a stale session cannot enable capture');
    assert.equal(h.api.getDiagnostics().profileActive, false);

    assert.equal(await exporter.setProfiling(true, 'profile-session-1'), true);
    const profiledPixels = await exporter.renderOnce();
    assert.equal(h.api.takeFrameProfile(profiledPixels).sessionId, 'profile-session-1');
    const beforeStop = h.api.getDiagnostics();
    assert.equal(beforeStop.profileActive, true);
    assert.equal(beforeStop.profileCompleted, false);
    assert.equal(beforeStop.renderedFrames, 1);
    assert.equal(beforeStop.metrics.renderMs.samples, 1);

    assert.equal(await exporter.setProfiling(false, 'profile-session-1'), true);
    const completed = h.api.getDiagnostics();
    assert.equal(completed.profileActive, false);
    assert.equal(completed.profileCompleted, true);
    assert.equal(h.reportedDiagnostics.at(-1).profileCompleted, true, 'stopping reports the completed capture');

    const pixelsAfterStop = await exporter.renderOnce();
    assert.equal(h.api.takeFrameProfile(pixelsAfterStop), null, 'frames after stop do not receive profiles');
    const afterStop = h.api.getDiagnostics();
    assert.equal(afterStop.renderedFrames, completed.renderedFrames);
    assert.equal(afterStop.metrics.renderMs.samples, completed.metrics.renderMs.samples);
    await exporter.destroy();
});

test('NDI frame age includes time blocked in rendering and sending from the first dirty update', async () => {
    let announceSvgLoad;
    const svgLoadStarted = new Promise(resolve => { announceSvgLoad = resolve; });
    let announceSend;
    const sendStarted = new Promise(resolve => { announceSend = resolve; });
    let releaseSend;
    const blockedSend = new Promise(resolve => { releaseSend = resolve; });
    let capturedProfile;
    const h = makeHarness({ kind: 'image', deferSvgLoads: true, onSvgLoadStarted: announceSvgLoad });
    const exporter = h.api.create({ kind: 'image', stage: h.stage });
    exporter.setSession('age-session-1');
    exporter.start(async pixels => {
        capturedProfile = h.api.takeFrameProfile(pixels);
        announceSend();
        await blockedSend;
        exporter.recordBridgeResult(capturedProfile, 40, 'sent');
    });
    await exporter.setProfiling(true, 'age-session-1');

    h.advanceClock(20);
    const renderTask = h.runFrame(1_000);
    await svgLoadStarted;
    h.advanceClock(30);
    h.releaseNextSvgLoad();
    await renderTask;
    await sendStarted;

    assert.ok(capturedProfile, 'the blocked render reaches the sender with its frame profile');
    assert.equal(capturedProfile.frameAgeMs, 50, 'render age starts at the initial dirty update, not rasterization');
    h.advanceClock(40);
    releaseSend();
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(capturedProfile.frameAgeMs, 90, 'send blocking is included in final frame age');
    assert.equal(h.api.getDiagnostics().metrics.frameAgeMs.max, 90);
    await exporter.destroy();
});

test('Video export draws the active background first, then the existing lyrics and scrim DOM snapshot', async () => {
    const h = makeHarness({ kind: 'video' });
    const exporter = h.api.create({ kind: 'video', stage: h.stage });
    await exporter.renderOnce();

    assert.equal(h.canvas.draws.length, 2, 'the video frame and DOM overlay are drawn');
    assert.equal(h.canvas.draws[0][0], h.video, 'the current active video element is drawn first');
    assert.equal(h.canvas.draws[1][0] instanceof h.FakeImage, true, 'the EC Lyrics lyric/scrim SVG image is drawn over the video');
    assert.deepEqual(h.canvas.draws[0].slice(1), [960, 0, 1920, 1080, 0, 0, WIDTH, HEIGHT],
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
    assert.deepEqual(h.canvas.draws[0].slice(1), [60, -25 * (1080 / 540), WIDTH, HEIGHT],
        'the displayed image bounds map to the 1920x1080 output raster, including scroll offset');
    assert.deepEqual(h.canvas.readbackCalls[0], [0, 0, WIDTH, HEIGHT]);
    assert.equal(h.svgSources.length, 0, 'the uploaded Blob is not nested in a serialized SVG');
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
    assert.equal(h.svgSources.length, 1);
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

test('Text export caches fetched lyricsBg and active font data URLs across frames', async () => {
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

    assert.match(h.svgSources[0], /^data:image\/svg\+xml/);
    assert.match(h.svgMarkup, /data:image\/png;base64,/);
    assert.match(h.svgMarkup, /data:font\/woff2;base64,/);
    assert.doesNotMatch(h.svgMarkup, /lyrics-bg\.png|Satoshi\.woff2|unused\.woff2|blob:/);
    assert.deepEqual(h.fetchRequests.sort(), [
        'https://example.test/assets/images/lyrics-bg.png',
        'https://example.test/assets/fonts/Satoshi.woff2',
    ].sort());

    const requestCount = h.fetchRequests.length;
    await exporter.renderOnce();

    assert.equal(h.fetchRequests.length, requestCount);
    assert.equal(h.fileReaderCalls.length, 2, 'background and font are each encoded once');
    assert.equal(h.fetchRequests.some(url => url.endsWith('/unused.woff2')), false, 'unused font files are not fetched');
});

test('active Text scroll repositions cached raster layers and invalidates them for content changes', async () => {
    const h = makeHarness();
    const content = new FakeHTMLElement('div', { id: 'prompter-content' });
    Object.assign(content, { offsetHeight: 700, scrollHeight: 700 });
    content.style.top = '0px';
    h.stage.append(content);
    const exporter = h.api.create({ kind: 'text', stage: h.stage });
    exporter.start(() => {});
    await h.runFrame(1_000);
    assert.equal(h.svgSources.length, 2, 'the background and lyrics are rasterized separately');
    const [firstBackground, firstLyrics] = h.canvas.draws;
    assert.ok(firstBackground[0] instanceof FakeCanvas);
    assert.ok(firstLyrics[0] instanceof FakeCanvas);

    content.style.top = '-90px';
    h.mutate([{ type: 'attributes', target: content, attributeName: 'style' }]);
    await h.runFrame(1_034);
    const [nextBackground, nextLyrics] = h.canvas.draws.slice(-2);
    assert.equal(h.svgSources.length, 2, 'scroll does not serialize or decode another SVG');
    assert.equal(nextBackground[0], firstBackground[0]);
    assert.equal(nextLyrics[0], firstLyrics[0]);
    assert.equal(nextLyrics[2] - firstLyrics[2], -90, 'the cached text raster follows a 90px prompt scroll at 1080p');

    h.mutate([{ type: 'childList', target: content }]);
    await h.runFrame(1_068);
    assert.equal(h.svgSources.length, 4, 'content changes rebuild cached layers');
    await exporter.destroy();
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

test('Video export encodes its selected custom Blob font once', async () => {
    const family = 'ECVideoFont_0123456789abcdef0123456789abcdef';
    const fontBlob = new Blob(['custom font'], { type: 'font/woff2' });
    const h = makeHarness({ kind: 'video', videoFontBlob: fontBlob });
    h.overlay.computedStyle = { fontFamily: family };
    const exporter = h.api.create({ kind: 'video', stage: h.stage });

    await exporter.renderOnce();
    assert.match(h.svgMarkup, /data:font\/woff2;base64,/);
    await exporter.renderOnce();
    assert.deepEqual(h.fileReaderCalls, [fontBlob]);
});

test('destroy waits for in-flight frame delivery before completing', async () => {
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
    let destroyFinished = false;
    const destroying = exporter.destroy().then(() => { destroyFinished = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(destroyFinished, false, 'destroy waits for in-flight frame delivery');

    releaseDelivery();
    await Promise.all([runningFrame, destroying]);

    await assert.rejects(exporter.renderOnce(), /frame exporter has stopped/i);
});

test('destroy after frame failure resolves', async () => {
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
    await assert.doesNotReject(exporter.destroy(), 'destroy resolves after a failed frame');
    await assert.rejects(exporter.renderOnce(), /frame exporter has stopped/i);
});

test('NDI defaults to and caps at 30 fps', async () => {
    const h = makeHarness({ kind: 'image' });
    const exporter = h.api.create({ kind: 'image', stage: h.stage });
    let sent = 0;
    exporter.start(() => { sent++; });
    await h.runFrame(0);
    h.stage.dispatchEvent('load');
    await h.runFrame(16.5);
    assert.equal(sent, 1, 'a frame inside the 30 fps interval is skipped by default');
    await h.runFrame(33.4);
    assert.equal(sent, 2, 'the next frame is sent once a 30 fps interval has elapsed');
    await exporter.destroy();

    const cappedHarness = makeHarness({ kind: 'image' });
    const capped = cappedHarness.api.create({ kind: 'image', stage: cappedHarness.stage });
    let cappedSent = 0;
    capped.start(() => { cappedSent++; }, { fps: 60 });
    await cappedHarness.runFrame(0);
    cappedHarness.stage.dispatchEvent('load');
    await cappedHarness.runFrame(16.5);
    assert.equal(cappedSent, 1, 'requested rates above 30 fps are capped');
    await cappedHarness.runFrame(33.4);
    assert.equal(cappedSent, 2);
    await capped.destroy();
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

test('NDI renders during a blocked send and only delivers the latest waiting frame', async () => {
    const h = makeHarness({ kind: 'image' });
    const exporter = h.api.create({ kind: 'image', stage: h.stage });
    let releasePush;
    const blockedPush = new Promise(resolve => { releasePush = resolve; });
    const delivered = [];
    exporter.start(async pixels => {
        delivered.push(pixels[0]);
        if (delivered.length === 1) await blockedPush;
    });
    exporter.setSession('blocked-send-session');
    await exporter.setProfiling(true, 'blocked-send-session');

    for (const [index, timestamp] of [1_000, 1_034, 1_068].entries()) {
        h.canvas.pixels = new Uint8ClampedArray(BYTE_LENGTH);
        h.canvas.pixels[0] = index + 1;
        if (index) h.stage.dispatchEvent('load');
        await h.runFrame(timestamp);
    }
    assert.equal(h.canvas.readbackCalls.length, 3, 'capture continues while delivery is pending');
    assert.deepEqual(delivered, [1], 'only one native call runs at a time');

    const diagnostics = h.api.getDiagnostics();
    assert.equal(diagnostics.renderedFrames, 3);
    assert.equal(diagnostics.replacedFrames, 1, 'the intermediate pending frame is counted as replaced');
    assert.equal(diagnostics.queueDepth, 1, 'at most one fresh pending frame is retained');
    assert.equal(diagnostics.inFlight, true, 'the first native callback remains in flight');

    releasePush();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(delivered, [1, 3], 'the intermediate frame is dropped rather than replayed');
    await exporter.destroy();
});

test('canvas security errors become a clear Video source CORS error', async () => {
    const h = makeHarness({
        kind: 'video',
        readbackError: Object.assign(new Error('Canvas is tainted'), { name: 'SecurityError' }),
    });
    const exporter = h.api.create({ kind: 'video', stage: h.stage });

    await assert.rejects(exporter.renderOnce(), /video source blocks canvas access.*Enable CORS/i);
});
