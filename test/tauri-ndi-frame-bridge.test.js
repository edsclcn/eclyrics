const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const bridgeSource = fs.readFileSync(
    path.resolve(__dirname, '../public/js/core/tauri-bridge.js'),
    'utf8',
);
const repoRoot = path.resolve(__dirname, '..');

function createEventBus() {
    const listeners = new Map();
    const emissions = [];
    return {
        emissions,
        listen(name, callback) {
            if (!listeners.has(name)) listeners.set(name, new Set());
            listeners.get(name).add(callback);
            return () => listeners.get(name)?.delete(callback);
        },
        emit(name, payload) {
            for (const callback of listeners.get(name) || []) callback({ payload });
        },
    };
}

function loadBridge(label, {
    eventBus = createEventBus(), exporter = null, invokeResults = {}, invokeErrors = {}, invokeHandler = null,
} = {}) {
    const invocations = [];
    const windowListeners = new Map();
    const webviewListeners = new Map();
    const releasedBuffers = [];
    const webview = {
        addEventListener(name, callback) {
            if (!webviewListeners.has(name)) webviewListeners.set(name, new Set());
            webviewListeners.get(name).add(callback);
        },
        releaseBuffer(buffer) { releasedBuffers.push(buffer); },
    };
    const tauri = {
        core: {
            invoke(...args) {
                invocations.push(args);
                if (Object.hasOwn(invokeErrors, args[0])) return Promise.reject(invokeErrors[args[0]]);
                if (invokeHandler) return Promise.resolve(invokeHandler(...args));
                return Promise.resolve(Object.hasOwn(invokeResults, args[0]) ? invokeResults[args[0]] : 'sent');
            },
        },
        event: {
            listen: async (name, callback) => eventBus.listen(name, callback),
            emitTo: async (target, name, payload) => {
                eventBus.emissions.push({ target, name, payload });
                eventBus.emit(name, payload);
            },
        },
        webviewWindow: {
            getCurrentWebviewWindow: () => ({ label }),
            WebviewWindow: class { once() {} setFocus() {} },
        },
    };
    const navigator = {
        userAgent: 'Windows',
        locks: { request: async () => {} },
    };
    const window = {
        __TAURI__: tauri,
        __TAURI_INTERNALS__: {},
        navigator,
        chrome: { webview },
        eclyricsNdiFrameExporter: exporter,
        addEventListener(name, callback) {
            if (!windowListeners.has(name)) windowListeners.set(name, new Set());
            windowListeners.get(name).add(callback);
        },
        removeEventListener(name, callback) { windowListeners.get(name)?.delete(callback); },
        dispatchEvent(event) {
            for (const callback of windowListeners.get(event.type) || []) callback(event);
        },
    };

    vm.runInNewContext(bridgeSource, {
        window,
        navigator,
        document: { baseURI: 'https://example.test/' },
        URL,
        ArrayBuffer,
        Uint8Array,
        CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
        setTimeout,
        clearTimeout,
        console: { warn() {}, error() {} },
        BroadcastChannel: undefined,
    }, { filename: 'tauri-bridge.js' });

    return {
        bridge: window.eclyricsTauriBridge,
        invocations,
        eventBus,
        releasedBuffers,
        emitSharedBuffer(additionalData, byteLength = additionalData.slotBytes) {
            const arrayBuffer = new ArrayBuffer(byteLength);
            for (const callback of webviewListeners.get('sharedbufferreceived') || []) {
                callback({ additionalData, getBuffer: () => arrayBuffer });
            }
            return arrayBuffer;
        },
    };
}

function loadBrowserBridge() {
    const window = {};
    vm.runInNewContext(bridgeSource, {
        window,
        navigator: {},
        console: { warn() {}, error() {} },
    }, { filename: 'tauri-bridge.js' });
    return window.eclyricsTauriBridge;
}

test('NDI frame bridge sends raw bytes with metadata headers', async () => {
    const { bridge, invocations } = loadBridge('video-prompter');
    const backing = new Uint8Array(24);
    const pixels = new Uint8Array(backing.buffer, 4, 16);

    const result = await bridge.pushNdiFrame('video', 'session-42', pixels, {
        width: 1920,
        height: 1080,
    });

    assert.equal(result, 'sent');
    assert.equal(invocations.length, 1);
    assert.equal(invocations[0][0], 'ndi_push_frame');
    assert.equal(invocations[0][1], pixels, 'the Uint8Array is passed as the raw invoke body');
    assert.deepEqual(JSON.parse(JSON.stringify(invocations[0][2])), {
        headers: {
            'x-eclyrics-ndi-kind': 'video',
            'x-eclyrics-ndi-frame-source': 'prompt',
            'x-eclyrics-ndi-session': 'session-42',
            'x-eclyrics-ndi-width': '1920',
            'x-eclyrics-ndi-height': '1080',
            'x-eclyrics-ndi-format': 'rgba',
        },
    });
});

test('NDI frame bridge defaults to 1080p when dimensions are omitted', async () => {
    const { bridge, invocations } = loadBridge('text-prompter');

    await bridge.pushNdiFrame('text', 'session-42', new Uint8Array(4));

    assert.equal(invocations[0][2].headers['x-eclyrics-ndi-width'], '1920');
    assert.equal(invocations[0][2].headers['x-eclyrics-ndi-height'], '1080');
});

test('NDI frame bridge preserves UYVY raw bytes and sends UYVY format metadata', async () => {
    const { bridge, invocations } = loadBridge('video-prompter');
    const pixels = new Uint8Array([0x10, 0x81, 0x82, 0x20]);

    assert.equal(await bridge.pushNdiFrame('video', 'session-uyvy', pixels, { format: 'uyvy' }), 'sent');
    assert.equal(invocations[0][0], 'ndi_push_frame');
    assert.equal(invocations[0][1], pixels, 'UYVY is sent as the existing raw IPC body');
    assert.equal(invocations[0][2].headers['x-eclyrics-ndi-format'], 'uyvy');
    assert.equal(invocations[0][2].headers['x-eclyrics-ndi-width'], '1920');
    assert.equal(invocations[0][2].headers['x-eclyrics-ndi-height'], '1080');
    assert.throws(
        () => bridge.pushNdiFrame('video', 'session-uyvy', pixels, { format: 'yuv' }),
        /frame format is invalid/i,
    );
    assert.equal(invocations.length, 1, 'unsupported formats do not reach native IPC');
});

test('Windows NDI bridge writes UYVY into one shared slot and releases it at stop', async () => {
    const { bridge, invocations, releasedBuffers, emitSharedBuffer } = loadBridge('text-prompter');
    const sessionId = 'shared-text-session';
    const byteLength = 1920 * 1080 * 2;
    bridge.prepareNdiFrameSession(sessionId);
    const sharedBuffer = emitSharedBuffer({
        type: 'eclyrics-ndi-frame-buffer', kind: 'text', sessionId,
        frameSource: 'prompt',
        width: 1920, height: 1080, format: 'uyvy', slotBytes: byteLength, slotCount: 1,
    });
    const pixels = new Uint8Array(byteLength);
    pixels[0] = 0x31;
    pixels[byteLength - 1] = 0x7a;

    assert.equal(await bridge.pushNdiFrame('text', sessionId, pixels, { format: 'uyvy' }), 'sent');

    assert.equal(invocations.length, 1, 'the large raw-frame invocation is avoided');
    assert.equal(invocations[0][0], 'ndi_push_shared_frame');
    assert.deepEqual(JSON.parse(JSON.stringify(invocations[0][1])), {
        kind: 'text', sessionId, frameSource: 'prompt', sequence: null, slot: 0, width: 1920, height: 1080, format: 'uyvy',
    });
    const sharedBytes = new Uint8Array(sharedBuffer);
    assert.equal(sharedBytes[0], 0x31);
    assert.equal(sharedBytes[byteLength - 1], 0x7a);

    bridge.releaseNdiFrameBuffer(sessionId);
    assert.deepEqual(releasedBuffers, [sharedBuffer], 'the WebView2 mapping is released on NDI stop');
});

test('invalid WebView2 buffer metadata is released and falls back to raw UYVY', async () => {
    const { bridge, invocations, releasedBuffers, emitSharedBuffer } = loadBridge('image-prompter');
    const sessionId = 'invalid-shared-session';
    const byteLength = 1920 * 1080 * 2;
    bridge.prepareNdiFrameSession(sessionId);
    const invalidBuffer = emitSharedBuffer({
        type: 'eclyrics-ndi-frame-buffer', kind: 'image', sessionId,
        frameSource: 'prompt',
        width: 1920, height: 1080, format: 'uyvy', slotBytes: byteLength, slotCount: 2,
    });
    const pixels = new Uint8Array(byteLength);
    pixels[5] = 0x9c;

    assert.equal(await bridge.pushNdiFrame('image', sessionId, pixels, { format: 'uyvy' }), 'sent');

    assert.deepEqual(releasedBuffers, [invalidBuffer], 'invalid shared buffers do not remain mapped');
    assert.equal(invocations.length, 1);
    assert.equal(invocations[0][0], 'ndi_push_frame');
    assert.equal(invocations[0][1], pixels, 'the existing raw payload remains the fallback');
});

test('failed shared-frame invoke falls back to raw UYVY for that frame', async () => {
    const { bridge, invocations, emitSharedBuffer } = loadBridge('video-prompter', {
        invokeErrors: { ndi_push_shared_frame: new Error('shared frame rejected') },
    });
    const sessionId = 'shared-fallback-session';
    const byteLength = 1920 * 1080 * 2;
    bridge.prepareNdiFrameSession(sessionId);
    emitSharedBuffer({
        type: 'eclyrics-ndi-frame-buffer', kind: 'video', sessionId,
        frameSource: 'prompt',
        width: 1920, height: 1080, format: 'uyvy', slotBytes: byteLength, slotCount: 1,
    });
    const pixels = new Uint8Array(byteLength);
    pixels[123] = 0xa5;

    assert.equal(await bridge.pushNdiFrame('video', sessionId, pixels, { format: 'uyvy' }), 'sent');

    assert.deepEqual(invocations.map(([command]) => command), ['ndi_push_shared_frame', 'ndi_push_frame']);
    assert.equal(invocations[1][1], pixels);
    assert.equal(invocations[1][2].headers['x-eclyrics-ndi-format'], 'uyvy');
});

test('Windows controller treats shared-buffer setup as best-effort before starting NDI', async () => {
    const eventBus = createEventBus();
    const sessionId = 'controller-shared-session';
    const controller = loadBridge('main', {
        eventBus,
        invokeResults: { ndi_start_output: { sessionId, width: 1920, height: 1080 } },
        invokeErrors: { ndi_create_shared_buffer: new Error('shared buffers unavailable') },
    });
    const prompt = loadBridge('text-prompter', { eventBus });
    controller.bridge.openTextOutput('/prompter.html');
    prompt.bridge.listenForTextCommands(message => {
        if (message.type === 'ndi-start') {
            prompt.bridge.sendTextMessage({ type: 'ndi-ready', sessionId: message.sessionId });
        }
    });

    const output = await controller.bridge.startNdiOutput('text', 'EC Lyrics Test');

    assert.equal(output.sessionId, sessionId);
    const commands = controller.invocations.map(([command]) => command);
    assert.deepEqual(commands.slice(0, 2), ['ndi_start_output', 'ndi_create_shared_buffer']);
    assert.ok(
        eventBus.emissions.findIndex(event => event.payload?.type === 'ndi-start') >= 0,
        'the prompt renderer still starts after shared-buffer setup fails',
    );
    assert.equal(await prompt.bridge.pushNdiFrame('text', sessionId, new Uint8Array(4), { format: 'uyvy' }), 'sent');
    assert.equal(prompt.invocations.at(-1)[0], 'ndi_push_frame', 'unsupported shared buffers use raw UYVY');
});

test('controller starts independent NDI-only sessions for Text, Image, and Video without prompt windows', async () => {
    const eventBus = createEventBus();
    const sessions = new Map();
    const controller = loadBridge('main', {
        eventBus,
        invokeHandler(command, args) {
            if (command === 'ndi_start_output') {
                const session = { sessionId: `${args.kind}-controller-session`, width: 1920, height: 1080 };
                sessions.set(args.kind, session);
                return session;
            }
            return 'sent';
        },
    });
    const byteLength = 1920 * 1080 * 2;
    const frames = new Map();

    for (const kind of ['text', 'image', 'video']) {
        const output = await controller.bridge.startNdiOutput(kind, `EC Lyrics - ${kind}`, 'controller');
        assert.equal(output.sessionId, `${kind}-controller-session`);
        assert.equal(controller.bridge.prepareNdiFrameSession(kind, output.sessionId), true);
        const sharedBuffer = controller.emitSharedBuffer({
            type: 'eclyrics-ndi-frame-buffer', kind, sessionId: output.sessionId,
            frameSource: 'controller', width: 1920, height: 1080, format: 'uyvy',
            slotBytes: byteLength, slotCount: 1,
        });
        assert.equal(sharedBuffer.byteLength, byteLength);

        const pixels = new Uint8Array(byteLength);
        pixels[0] = kind.length;
        assert.equal(await controller.bridge.pushNdiFrame(kind, output.sessionId, pixels, { format: 'uyvy' }), 'sent');
        assert.equal(controller.invocations.at(-1)[0], 'ndi_push_shared_frame');
        assert.equal(controller.invocations.at(-1)[1].kind, kind);
        assert.equal(controller.invocations.at(-1)[1].frameSource, 'controller');
        frames.set(kind, pixels);
    }

    assert.equal(
        eventBus.emissions.some(({ target }) => target.endsWith('-prompter')),
        false,
        'controller-owned NDI does not send start commands to prompt windows',
    );

    await controller.bridge.stopNdiOutput('text');
    assert.throws(
        () => controller.bridge.pushNdiFrame('text', sessions.get('text').sessionId, frames.get('text'), { format: 'uyvy' }),
        /does not own the selected NDI frame session/i,
    );
    for (const kind of ['image', 'video']) {
        assert.equal(
            await controller.bridge.pushNdiFrame(kind, sessions.get(kind).sessionId, frames.get(kind), { format: 'uyvy' }),
            'sent',
            `${kind} session remains independent when Text stops`,
        );
    }
});

test('controller-owned NDI profiling avoids prompt events and returns the matching kind/session snapshot', async () => {
    const eventBus = createEventBus();
    const snapshots = new Map();
    const profileCalls = [];
    const nativeOutputs = [];
    const exporter = {
        setSession(kind, sessionId) {
            snapshots.set(`${kind}:${sessionId}`, {
                kind, sessionId, profileActive: false, profileCompleted: false, renderedFrames: 0,
            });
        },
        getDiagnostics(kind, sessionId) { return snapshots.get(`${kind}:${sessionId}`) || null; },
        async setProfiling(kind, enabled, sessionId) {
            const snapshot = snapshots.get(`${kind}:${sessionId}`);
            if (!snapshot) return false;
            snapshot.profileActive = enabled;
            snapshot.profileCompleted = !enabled;
            snapshot.renderedFrames = kind === 'text' ? 7 : 13;
            snapshot.metrics = { renderMs: { p95: kind === 'text' ? 3 : 8 } };
            profileCalls.push({ kind, enabled, sessionId });
            return true;
        },
    };
    const controller = loadBridge('main', {
        eventBus,
        exporter,
        invokeHandler(command, args) {
            if (command === 'ndi_start_output') {
                const output = { kind: args.kind, sessionId: `${args.kind}-profile-session`, acceptedFrames: 0 };
                nativeOutputs.push(output);
                return { sessionId: output.sessionId, width: 1920, height: 1080 };
            }
            if (command === 'ndi_get_diagnostics') return { outputs: nativeOutputs };
            return 'sent';
        },
    });

    const text = await controller.bridge.startNdiOutput('text', 'EC Lyrics - Text', 'controller');
    const video = await controller.bridge.startNdiOutput('video', 'EC Lyrics - Video', 'controller');
    const textStarted = await controller.bridge.startNdiProfiling('text', text.sessionId);
    const videoStarted = await controller.bridge.startNdiProfiling('video', video.sessionId);

    assert.deepEqual(profileCalls, [
        { kind: 'text', enabled: true, sessionId: text.sessionId },
        { kind: 'video', enabled: true, sessionId: video.sessionId },
    ]);
    assert.equal(textStarted.kind, 'text');
    assert.equal(textStarted.sessionId, text.sessionId);
    assert.equal(videoStarted.kind, 'video');
    assert.equal(videoStarted.sessionId, video.sessionId);
    assert.deepEqual(eventBus.emissions, [], 'controller profiling never sends a request to an external prompt window');

    const textReport = await controller.bridge.getNdiDiagnostics('text', text.sessionId);
    const videoReport = await controller.bridge.getNdiDiagnostics('video', video.sessionId);
    assert.deepEqual(JSON.parse(JSON.stringify(textReport.native.outputs)), [nativeOutputs[0]]);
    assert.deepEqual(Object.keys(textReport.frontend), [`text:${text.sessionId}`]);
    assert.equal(textReport.frontend[`text:${text.sessionId}`].renderedFrames, 7);
    assert.equal(textReport.frontend[`text:${text.sessionId}`].metrics.renderMs.p95, 3);
    assert.deepEqual(JSON.parse(JSON.stringify(videoReport.native.outputs)), [nativeOutputs[1]]);
    assert.deepEqual(Object.keys(videoReport.frontend), [`video:${video.sessionId}`]);
    assert.equal(videoReport.frontend[`video:${video.sessionId}`].renderedFrames, 13);
    assert.equal(videoReport.frontend[`video:${video.sessionId}`].metrics.renderMs.p95, 8);
});

test('NDI profiling off preserves the raw invoke headers and records no bridge sample', async () => {
    let recordedResults = 0;
    let takenProfiles = 0;
    const { bridge, invocations } = loadBridge('video-prompter', {
        exporter: {
            setSession() {},
            takeFrameProfile() { takenProfiles++; return null; },
            recordBridgeResult() { recordedResults++; },
        },
    });

    assert.equal(await bridge.pushNdiFrame('video', 'session-unprofiled', new Uint8Array(4)), 'sent');
    assert.equal(takenProfiles, 1);
    assert.equal(recordedResults, 0);
    assert.deepEqual(JSON.parse(JSON.stringify(invocations[0][2].headers)), {
        'x-eclyrics-ndi-kind': 'video',
        'x-eclyrics-ndi-frame-source': 'prompt',
        'x-eclyrics-ndi-session': 'session-unprofiled',
        'x-eclyrics-ndi-width': '1920',
        'x-eclyrics-ndi-height': '1080',
        'x-eclyrics-ndi-format': 'rgba',
    }, 'disabled profiling adds no sequence/profile headers');
});

test('NDI frame bridge correlates the native call with its frame sequence and records the result', async () => {
    const pixels = new Uint8Array(4);
    const profile = { sequence: 73 };
    const recorded = [];
    const { bridge, invocations } = loadBridge('image-prompter', {
        exporter: {
            takeFrameProfile(kind, sessionId, frame) {
                assert.equal(kind, 'image');
                assert.equal(sessionId, 'session-73');
                assert.equal(frame, pixels);
                return profile;
            },
            recordBridgeResult(...args) { recorded.push(args); },
        },
        invokeResults: { ndi_push_frame: 'droppedBusy' },
    });

    const result = await bridge.pushNdiFrame('image', 'session-73', pixels);

    assert.equal(result, 'droppedBusy', 'existing native response strings remain unchanged');
    assert.equal(invocations[0][2].headers['x-eclyrics-ndi-sequence'], '73');
    assert.equal(recorded.length, 1);
    assert.deepEqual(recorded[0].slice(0, 3), ['image', 'session-73', profile]);
    assert.ok(recorded[0][3] >= 0, 'invoke round-trip time is measured');
    assert.equal(recorded[0][4], 'droppedBusy');
});

test('controller diagnostics combine native timings with prompt-window summaries', async () => {
    const eventBus = createEventBus();
    const native = { outputs: [{ kind: 'text', sessionId: 'session-42', acceptedFrames: 30 }] };
    const controller = loadBridge('main', { eventBus, invokeResults: { ndi_get_diagnostics: native } });
    const prompt = loadBridge('text-prompter', { eventBus });
    const frontend = { kind: 'text', sessionId: 'session-42', sequence: 30, metrics: { pixelReadbackMs: { p95: 6.5 } } };

    prompt.bridge.reportNdiDiagnostics(frontend);
    const result = await controller.bridge.getNdiDiagnostics();

    assert.equal(JSON.parse(JSON.stringify(result.native)).outputs[0].acceptedFrames, 30);
    assert.equal(JSON.parse(JSON.stringify(result.frontend['text:session-42'])).sequence, 30);
    assert.equal(result.frontend['text:session-42'].metrics.pixelReadbackMs.p95, 6.5);
});

test('controller groups frontend and native diagnostics by kind and session and retains completed snapshots', async () => {
    const eventBus = createEventBus();
    const native = {
        outputs: [
            { kind: 'text', sessionId: 'text-session-a', acceptedFrames: 30 },
            { kind: 'text', sessionId: 'text-session-b', acceptedFrames: 5 },
            { kind: 'image', sessionId: 'image-session-a', acceptedFrames: 3 },
        ],
    };
    const controller = loadBridge('main', { eventBus, invokeResults: { ndi_get_diagnostics: native } });
    const text = loadBridge('text-prompter', { eventBus });
    const image = loadBridge('image-prompter', { eventBus });

    text.bridge.reportNdiDiagnostics({
        kind: 'text', sessionId: 'text-session-a', profileActive: false, profileCompleted: true, renderedFrames: 30,
    });
    text.bridge.reportNdiDiagnostics({
        kind: 'text', sessionId: 'text-session-b', profileActive: true, profileCompleted: false, renderedFrames: 5,
    });
    image.bridge.reportNdiDiagnostics({
        kind: 'image', sessionId: 'image-session-a', profileActive: false, profileCompleted: true, renderedFrames: 3,
    });

    const oneSession = await controller.bridge.getNdiDiagnostics('text', 'text-session-a');
    assert.deepEqual(JSON.parse(JSON.stringify(oneSession.native.outputs)), [native.outputs[0]]);
    assert.deepEqual(Object.keys(oneSession.frontend), ['text:text-session-a']);
    assert.equal(oneSession.frontend['text:text-session-a'].profileCompleted, true);
    assert.equal(oneSession.frontend['text:text-session-a'].renderedFrames, 30);

    const allSessions = await controller.bridge.getNdiDiagnostics();
    assert.deepEqual(JSON.parse(JSON.stringify(allSessions.native.outputs)), native.outputs);
    assert.deepEqual(Object.keys(allSessions.frontend).sort(), [
        'image:image-session-a', 'text:text-session-a', 'text:text-session-b',
    ]);
});

test('failed profiling acknowledgement rolls back prompt and native capture for the same session', async () => {
    const eventBus = createEventBus();
    const sessionId = 'text-session-rollback';
    const exporterCalls = [];
    const controller = loadBridge('main', {
        eventBus,
        invokeResults: { ndi_start_output: { sessionId, width: 1920, height: 1080 } },
    });
    const prompt = loadBridge('text-prompter', {
        eventBus,
        exporter: {
            getDiagnostics: () => ({ kind: 'text', sessionId }),
            async setProfiling(kind, enabled, targetSessionId) {
                exporterCalls.push({ kind, enabled, sessionId: targetSessionId });
                return !enabled;
            },
        },
    });

    controller.bridge.openTextOutput('/prompter.html');
    prompt.bridge.listenForTextCommands(message => {
        if (message.type === 'ndi-start') {
            prompt.bridge.sendTextMessage({ type: 'ndi-ready', sessionId: message.sessionId });
        }
    });
    await controller.bridge.startNdiOutput('text', 'EC Lyrics Test');

    await assert.rejects(
        controller.bridge.startNdiProfiling('text', sessionId),
        /feed session has changed/i,
    );

    assert.deepEqual(exporterCalls, [
        { kind: 'text', enabled: true, sessionId },
        { kind: 'text', enabled: false, sessionId },
    ], 'the prompt receives a best-effort disable for the session whose acknowledgement failed');
    const nativeProfileCalls = controller.invocations.filter(([command]) => command === 'ndi_set_profiling');
    assert.deepEqual(nativeProfileCalls.map(([, args]) => JSON.parse(JSON.stringify(args))), [
        { kind: 'text', sessionId, enabled: true },
        { kind: 'text', sessionId, enabled: false },
    ], 'native profiling is also disabled for the same output session');
    const profileControlEvents = eventBus.emissions.filter(event => event.name === 'eclyrics://ndi/profile-control');
    assert.deepEqual(profileControlEvents.map(({ target, payload }) => ({ target, ...payload })), [
        { target: 'text-prompter', kind: 'text', sessionId, enabled: true, requestId: '1' },
        { target: 'text-prompter', kind: 'text', sessionId, enabled: false, requestId: '1-rollback' },
    ]);
});

test('browser bridge keeps the non-Tauri API and does not expose desktop NDI transport', () => {
    const bridge = loadBrowserBridge();

    assert.equal(bridge.isTauri, false);
    for (const method of [
        'pushNdiFrame', 'getNdiDiagnostics', 'startNdiProfiling', 'stopNdiProfiling',
        'reportNdiDiagnostics', 'prepareNdiFrameSession', 'releaseNdiFrameBuffer',
    ]) {
        assert.equal(bridge[method], undefined, `${method} stays unavailable to browser callers`);
    }
});

test('shared lyric controllers mount performance controls only in the desktop Windows app', () => {
    const guardedCalls = [
        ['public/js/features/prompt-sharing/session.js', /tauriBridge\?\.isTauri\s*&&\s*tauriBridge\.isWindows\s*\?\s*tauriBridge\.mountNdiDiagnosticsControls\('text'/],
        ['public/js/features/image-lyrics/index.js', /nativeOutput\s*&&\s*tauriBridge\.isWindows\s*\?\s*tauriBridge\.mountNdiDiagnosticsControls\('image'/],
        ['public/js/features/video-lyrics/output.js', /useNativeOutput\s*&&\s*tauriBridge\.isWindows\s*\?\s*tauriBridge\.mountNdiDiagnosticsControls\('video'/],
    ];

    for (const [file, guard] of guardedCalls) {
        const source = fs.readFileSync(path.join(repoRoot, file), 'utf8');
        assert.match(source, guard, `${file} keeps NDI diagnostics behind the desktop Windows guard`);
    }
});

test('NDI frame bridge rejects calls from the control window', () => {
    const { bridge, invocations } = loadBridge('main');
    const pixels = new Uint8Array(4);

    assert.throws(
        () => bridge.pushNdiFrame('text', 'session-42', pixels),
        /does not own the selected NDI frame session/i,
    );
    assert.equal(invocations.length, 0);
});
