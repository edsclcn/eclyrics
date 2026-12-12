/* Minimal bridge for native EC Lyrics output windows. Browser popups stay in their existing paths. */
(function () {
    function monotonicNow() {
        return globalThis.performance?.now?.() ?? Date.now();
    }

    const tauri = window.__TAURI__;
    const isTauri = Boolean(window.__TAURI_INTERNALS__ && tauri?.event && tauri?.webviewWindow);

    if (!isTauri) {
        window.eclyricsTauriBridge = { isTauri: false };
        return;
    }

    const OUTPUT_LABEL = 'text-prompter';
    const TO_OUTPUT_EVENT = 'eclyrics://text-prompter/control';
    const FROM_OUTPUT_EVENT = 'eclyrics://text-prompter/message';
    const IMAGE_OUTPUT_LABEL = 'image-prompter';
    const IMAGE_CHANNEL_NAME = 'eclyrics-image-prompter-v1';
    const VIDEO_OUTPUT_LABEL = 'video-prompter';
    const VIDEO_CHANNEL_NAME = 'eclyrics-video-prompter-v1';
    const currentWindow = tauri.webviewWindow.getCurrentWebviewWindow();
    const isMainWindow = currentWindow.label === 'main';
    const isTextOutput = currentWindow.label === OUTPUT_LABEL;
    const isImageOutput = currentWindow.label === IMAGE_OUTPUT_LABEL;
    const isVideoOutput = currentWindow.label === VIDEO_OUTPUT_LABEL;
    const isWindows = /windows/i.test(window.navigator.userAgent);
    const ndiSharedFrameBuffers = new Map();
    const activeNdiFrameSessionIds = new Map();

    function releaseNdiSharedBuffer(sessionId) {
        const shared = ndiSharedFrameBuffers.get(sessionId);
        if (!shared) return;
        ndiSharedFrameBuffers.delete(sessionId);
        if (shared.pendingReleaseTimer !== null) clearTimeout(shared.pendingReleaseTimer);
        try {
            shared.webview.releaseBuffer(shared.arrayBuffer);
        } catch (error) {
            console.warn('eclyrics: could not release the NDI shared frame buffer', error);
        }
    }

    function setNdiFrameSession(kind, sessionId) {
        activeNdiFrameSessionIds.set(kind, sessionId);
        for (const [existingSessionId, shared] of ndiSharedFrameBuffers) {
            if (shared.kind === kind && existingSessionId !== sessionId) releaseNdiSharedBuffer(existingSessionId);
        }
        const shared = ndiSharedFrameBuffers.get(sessionId);
        if (shared && shared.pendingReleaseTimer !== null) {
            clearTimeout(shared.pendingReleaseTimer);
            shared.pendingReleaseTimer = null;
        }
    }

    const outputKind = isTextOutput ? 'text' : isImageOutput ? 'image' : isVideoOutput ? 'video' : null;
    const isNdiFrameHost = isMainWindow || Boolean(outputKind);
    const webview = isNdiFrameHost && isWindows ? window.chrome?.webview : null;
    if (webview && typeof webview.addEventListener === 'function') {
        webview.addEventListener('sharedbufferreceived', event => {
            let arrayBuffer;
            try {
                arrayBuffer = event.getBuffer();
            } catch (error) {
                console.warn('eclyrics: could not access the NDI shared frame buffer', error);
                return;
            }

            const metadata = event.additionalData;
            const byteLength = 1920 * 1080 * 2;
            const expectedFrameSource = isMainWindow ? 'controller' : 'prompt';
            const expectedKind = isMainWindow ? ['text', 'image', 'video'].includes(metadata?.kind) : metadata?.kind === outputKind;
            const valid = metadata?.type === 'eclyrics-ndi-frame-buffer'
                && expectedKind
                && metadata.frameSource === expectedFrameSource
                && typeof metadata.sessionId === 'string'
                && metadata.width === 1920
                && metadata.height === 1080
                && metadata.format === 'uyvy'
                && metadata.slotBytes === byteLength
                && metadata.slotCount === 1
                && arrayBuffer instanceof ArrayBuffer
                && arrayBuffer.byteLength === byteLength;
            if (!valid) {
                try { webview.releaseBuffer(arrayBuffer); } catch {}
                return;
            }

            const activeSessionId = activeNdiFrameSessionIds.get(metadata.kind);
            if ((activeSessionId && metadata.sessionId !== activeSessionId)
                || (isMainWindow && metadata.sessionId !== ndiSessions.get(metadata.kind)?.sessionId)) {
                try { webview.releaseBuffer(arrayBuffer); } catch {}
                return;
            }
            releaseNdiSharedBuffer(metadata.sessionId);
            const shared = {
                arrayBuffer,
                bytes: new Uint8Array(arrayBuffer),
                webview,
                kind: metadata.kind,
                failed: false,
                pendingReleaseTimer: null,
            };
            if (!activeSessionId) {
                shared.pendingReleaseTimer = setTimeout(() => {
                    if (activeNdiFrameSessionIds.get(metadata.kind) !== metadata.sessionId) releaseNdiSharedBuffer(metadata.sessionId);
                }, 5000);
            }
            ndiSharedFrameBuffers.set(metadata.sessionId, shared);
        });
    }

    if (isTextOutput || isImageOutput || isVideoOutput) {
        const warnWebLockUnavailable = () => {
            console.warn('eclyrics: output Web Lock unavailable; background rendering may be throttled.');
        };
        let uniqueWindowSuffix;
        try {
            if (typeof globalThis.crypto?.randomUUID === 'function') {
                uniqueWindowSuffix = globalThis.crypto.randomUUID();
            }
        } catch {
            // Use the timestamp/random fallback when UUID generation is unavailable.
        }
        uniqueWindowSuffix ||= `${Date.now()}-${Math.random().toString(36).slice(2)}`;

        try {
            if (typeof navigator.locks?.request !== 'function') {
                warnWebLockUnavailable();
            } else {
                void navigator.locks.request(
                    `eclyrics-output-${currentWindow.label}-${uniqueWindowSuffix}`,
                    { mode: 'exclusive' },
                    () => new Promise(() => {}),
                ).catch(warnWebLockUnavailable);
            }
        } catch {
            warnWebLockUnavailable();
        }
    }

    const outputListeners = new Set();
    const pendingOutputMessages = [];
    const imageOutputListeners = new Set();
    const imageCommandListeners = new Set();
    const pendingImageOutputMessages = [];
    const videoOutputListeners = new Set();
    const videoCommandListeners = new Set();
    let pendingVideoOutputMessage = null;
    const ndiSessions = new Map();
    const readyNdiSessions = new Set();
    const ndiFrontendDiagnostics = new Map();
    const ndiProfileAcks = new Map();
    let ndiProfileRequestId = 0;
    let outputWindow = null;
    let outputWindowAlive = false;
    let outputReady = false;
    let outputListenPromise = Promise.resolve();
    let outputReadySent = false;
    let imageOutputWindow = null;
    let imageOutputWindowAlive = false;
    let imageOutputReady = false;
    let videoOutputWindow = null;
    let videoOutputWindowAlive = false;
    let videoOutputReady = false;
    const imageChannel = (currentWindow.label === 'main' || isImageOutput) && typeof BroadcastChannel === 'function'
        ? new BroadcastChannel(IMAGE_CHANNEL_NAME)
        : null;
    const videoChannel = (currentWindow.label === 'main' || isVideoOutput) && typeof BroadcastChannel === 'function'
        ? new BroadcastChannel(VIDEO_CHANNEL_NAME)
        : null;
    const outputWindowHandle = {
        get closed() {
            return !outputWindowAlive;
        },
        focus() {
            if (outputWindowAlive && outputWindow) void outputWindow.setFocus();
        },
        postMessage(message) {
            return sendToOutput(message);
        },
    };

    function notifyOutputListeners(message) {
        stopNdiSessionAfterOutputError('text', message);
        outputListeners.forEach((listener) => listener(message));
    }

    async function sendToOutput(message) {
        if (!outputWindowAlive) return false;
        if (!outputReady) {
            pendingOutputMessages.push(message);
            return true;
        }
        try {
            await tauri.event.emitTo(OUTPUT_LABEL, TO_OUTPUT_EVENT, message);
            return true;
        } catch (error) {
            console.warn('eclyrics: could not message the Text prompter window', error);
            return false;
        }
    }

    async function flushPendingOutputMessages() {
        if (!outputReady || !outputWindowAlive || !pendingOutputMessages.length) return;
        const messages = pendingOutputMessages.splice(0);
        for (const message of messages) await sendToOutput(message);
    }

    function notifyImageOutputListeners(message) {
        stopNdiSessionAfterOutputError('image', message);
        imageOutputListeners.forEach((listener) => listener(message));
    }

    function notifyImageCommandListeners(message) {
        imageCommandListeners.forEach((listener) => listener(message));
    }

    function sendImageMessage(message) {
        if (!isImageOutput || !imageChannel) return false;
        try {
            imageChannel.postMessage(message);
            return true;
        } catch (error) {
            console.warn('eclyrics: could not message the Image Lyrics controller', error);
            return false;
        }
    }

    async function sendToImageOutput(message) {
        if (!imageOutputWindowAlive || !imageChannel) return false;
        if (!imageOutputReady) {
            pendingImageOutputMessages.push(message);
            return true;
        }
        try {
            // BroadcastChannel uses structured cloning, so File/Blob objects stay in memory.
            imageChannel.postMessage(message);
            return true;
        } catch (error) {
            console.warn('eclyrics: could not message the Image Lyrics prompter window', error);
            return false;
        }
    }

    async function flushPendingImageOutputMessages() {
        if (!imageOutputReady || !imageOutputWindowAlive || !pendingImageOutputMessages.length) return;
        const messages = pendingImageOutputMessages.splice(0);
        for (const message of messages) await sendToImageOutput(message);
    }

    function notifyVideoOutputListeners(message) {
        stopNdiSessionAfterOutputError('video', message);
        videoOutputListeners.forEach((listener) => listener(message));
    }

    function notifyVideoCommandListeners(message) {
        videoCommandListeners.forEach((listener) => listener(message));
    }

    function sendVideoMessage(message) {
        if (!isVideoOutput || !videoChannel) return false;
        try {
            videoChannel.postMessage(message);
            return true;
        } catch (error) {
            console.warn('eclyrics: could not message the Video Lyrics controller', error);
            return false;
        }
    }

    async function sendToVideoOutput(message) {
        if (!videoOutputWindowAlive || !videoChannel) return false;
        if (!videoOutputReady) {
            // State updates supersede one another; retain only the latest Blob-bearing payload until ready.
            pendingVideoOutputMessage = message;
            return true;
        }
        try {
            // BroadcastChannel structured-clones Blob objects without writing media to disk.
            videoChannel.postMessage(message);
            return true;
        } catch (error) {
            console.warn('eclyrics: could not message the Video Lyrics prompter window', error);
            return false;
        }
    }

    async function flushPendingVideoOutputMessage() {
        if (!videoOutputReady || !videoOutputWindowAlive || !pendingVideoOutputMessage) return;
        const message = pendingVideoOutputMessage;
        pendingVideoOutputMessage = null;
        await sendToVideoOutput(message);
    }

    function commandListeners(kind) {
        return ({ text: outputListeners, image: imageOutputListeners, video: videoOutputListeners })[kind] || null;
    }

    function stopNdiSessionAfterOutputError(kind, message) {
        if (message?.type !== 'ndi-error') return;
        const session = ndiSessions.get(kind);
        if (!session || session.frameSource !== 'prompt'
            || session.sessionId !== message.sessionId || !readyNdiSessions.has(session.sessionId)) return;
        void stopNdiNativeSession(kind, session, message.message || 'NDI stopped because the prompt could not be rendered.');
    }

    function sendOutputCommand(kind, message) {
        if (kind === 'text') return sendToOutput(message);
        if (kind === 'image') return sendToImageOutput(message);
        if (kind === 'video') return sendToVideoOutput(message);
        return Promise.resolve(false);
    }

    function ndiSessionKey(kind, sessionId) {
        return `${kind}:${sessionId}`;
    }

    function rememberNdiFrontendSnapshot(snapshot) {
        if (!snapshot?.sessionId || !['text', 'image', 'video'].includes(snapshot.kind)) return;
        const key = ndiSessionKey(snapshot.kind, snapshot.sessionId);
        ndiFrontendDiagnostics.delete(key);
        ndiFrontendDiagnostics.set(key, snapshot);
        const sameKind = [...ndiFrontendDiagnostics.keys()].filter(entry => entry.startsWith(`${snapshot.kind}:`));
        while (sameKind.length > 3) ndiFrontendDiagnostics.delete(sameKind.shift());
    }

    function ndiOutputLabel(kind) {
        return ({ text: OUTPUT_LABEL, image: IMAGE_OUTPUT_LABEL, video: VIDEO_OUTPUT_LABEL })[kind];
    }

    function waitForNdiOutputMessage(kind, sessionId, expectedType, timeoutMs = 15000) {
        const listeners = commandListeners(kind);
        if (!listeners) throw new Error('The selected prompt output is unavailable.');
        let timer;
        let settled = false;
        let resolvePromise;
        let rejectPromise;
        const cleanup = () => {
            listeners.delete(onMessage);
            if (timer) clearTimeout(timer);
        };
        const onMessage = message => {
            if (!message || message.sessionId !== sessionId) return;
            if (message.type === expectedType) {
                settled = true;
                cleanup();
                resolvePromise(message);
            } else if (message.type === 'ndi-error' || message.type === 'ndi-output-closed') {
                settled = true;
                cleanup();
                rejectPromise(new Error(message.message || 'The prompt output closed before NDI could start.'));
            }
        };
        const promise = new Promise((resolve, reject) => {
            resolvePromise = resolve;
            rejectPromise = reject;
            listeners.add(onMessage);
            timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(new Error(expectedType === 'ndi-ready'
                    ? 'NDI did not receive a prompt frame. Reopen the prompt and try again.'
                    : 'The prompt output did not stop in time.'));
            }, timeoutMs);
        });
        return {
            promise,
            cancel() {
                if (settled) return;
                settled = true;
                cleanup();
                rejectPromise(new Error('NDI start was cancelled.'));
            },
        };
    }

    async function sendStopToPrompt(kind, session) {
        if (!session) return;
        const waiter = waitForNdiOutputMessage(kind, session.sessionId, 'ndi-stopped', 1200);
        const sent = await sendOutputCommand(kind, { type: 'ndi-stop', sessionId: session.sessionId });
        if (!sent) {
            waiter.cancel();
            return;
        }
        try {
            await waiter.promise;
        } catch {
            // The native session is still stopped below if the output is closing.
        }
    }

    async function stopNdiNativeSession(kind, session, message = '') {
        if (ndiSessions.get(kind)?.sessionId === session?.sessionId) {
            ndiSessions.delete(kind);
            activeNdiFrameSessionIds.delete(kind);
            releaseNdiSharedBuffer(session.sessionId);
            readyNdiSessions.delete(session.sessionId);
            const listeners = commandListeners(kind);
            listeners?.forEach(listener => listener({ type: 'ndi-output-closed', sessionId: session.sessionId }));
            window.dispatchEvent(new CustomEvent('eclyrics-ndi-output-closed', { detail: { kind, sessionId: session.sessionId, message } }));
        }
        try {
            await tauri.core.invoke('ndi_stop_output', { kind, sessionId: session?.sessionId });
        } catch (error) {
            console.warn(`eclyrics: could not stop the ${kind} NDI feed after its prompt closed`, error);
        }
    }

    async function stopNdiSession(kind) {
        const session = ndiSessions.get(kind);
        if (!session) {
            await tauri.core.invoke('ndi_stop_output', { kind });
            return;
        }
        ndiSessions.delete(kind);
        readyNdiSessions.delete(session.sessionId);
        activeNdiFrameSessionIds.delete(kind);
        releaseNdiSharedBuffer(session.sessionId);
        if (session.frameSource === 'prompt') await sendStopToPrompt(kind, session);
        await tauri.core.invoke('ndi_stop_output', { kind, sessionId: session.sessionId });
    }

    async function startNdiSession(kind, sourceName, frameSource = 'prompt') {
        if (!isMainWindow) throw new Error('Start NDI from the EC Lyrics control window.');
        if (!['text', 'image', 'video'].includes(kind)) throw new Error('The selected NDI output is invalid.');
        if (frameSource !== 'prompt' && frameSource !== 'controller') throw new Error('The selected NDI frame source is invalid.');
        if (ndiSessions.has(kind)) await stopNdiSession(kind);

        if (frameSource === 'prompt') {
            const outputAlive = ({ text: outputWindowAlive, image: imageOutputWindowAlive, video: videoOutputWindowAlive })[kind];
            if (!outputAlive) throw new Error('Open the prompt before starting an NDI feed.');
        }

        const nativeSession = await tauri.core.invoke('ndi_start_output', { kind, sourceName, frameSource });
        const session = nativeSession ? { ...nativeSession, frameSource } : null;
        if (!session?.sessionId) {
            await tauri.core.invoke('ndi_stop_output', { kind });
            throw new Error('NDI could not start a frame session. Try again.');
        }
        ndiSessions.set(kind, session);
        if (frameSource === 'controller') setNdiFrameSession(kind, session.sessionId);

        if (isWindows) {
            try {
                await tauri.core.invoke('ndi_create_shared_buffer', { kind, sessionId: session.sessionId });
            } catch (error) {
                // Keep the raw-frame path available when this WebView2 runtime cannot share buffers.
                console.warn('eclyrics: NDI shared frame buffer is unavailable; using the compatible frame path', error);
            }
        }

        if (frameSource === 'controller') {
            readyNdiSessions.add(session.sessionId);
            return session;
        }

        const waiter = waitForNdiOutputMessage(kind, session.sessionId, 'ndi-ready');
        try {
            const sent = await sendOutputCommand(kind, { type: 'ndi-start', sessionId: session.sessionId });
            if (!sent) throw new Error('The prompt window could not start its NDI output. Reopen it and try again.');
            await waiter.promise;
            if (ndiSessions.get(kind)?.sessionId === session.sessionId) readyNdiSessions.add(session.sessionId);
            return session;
        } catch (error) {
            waiter.cancel();
            try {
                await sendStopToPrompt(kind, session);
            } catch {
                // The native stop below is authoritative if the prompt has closed.
            }
            readyNdiSessions.delete(session.sessionId);
            if (ndiSessions.get(kind)?.sessionId === session.sessionId) ndiSessions.delete(kind);
            await tauri.core.invoke('ndi_stop_output', { kind, sessionId: session.sessionId }).catch(() => {});
            throw error;
        }
    }

    function pushNdiFrame(kind, sessionId, pixels, { width = 1920, height = 1080, format = 'rgba' } = {}) {
        if (!isTauri) throw new Error('NDI frames require the desktop app.');
        const frameSource = isMainWindow ? 'controller' : 'prompt';
        if (isMainWindow) {
            const session = ndiSessions.get(kind);
            if (!session || session.sessionId !== sessionId || session.frameSource !== frameSource) {
                throw new Error('This controller window does not own the selected NDI frame session.');
            }
        } else if (outputKind !== kind) {
            throw new Error('NDI frames can only be sent by their matching prompt output.');
        }
        if (format !== 'rgba' && format !== 'uyvy') throw new Error('The NDI frame format is invalid.');
        const exporter = window.eclyricsNdiFrameExporter;
        exporter?.setSession?.(kind, sessionId);
        const frameProfile = exporter?.takeFrameProfile?.(kind, sessionId, pixels) || null;
        const headers = {
            'x-eclyrics-ndi-kind': kind,
            'x-eclyrics-ndi-frame-source': frameSource,
            'x-eclyrics-ndi-session': sessionId,
            'x-eclyrics-ndi-width': String(width),
            'x-eclyrics-ndi-height': String(height),
            'x-eclyrics-ndi-format': format,
        };
        if (frameProfile) {
            headers['x-eclyrics-ndi-sequence'] = String(frameProfile.sequence);
        }
        const startedAt = frameProfile ? monotonicNow() : null;
        const recordResult = (result, transport) => {
            if (frameProfile) exporter?.recordBridgeResult?.(kind, sessionId, frameProfile, monotonicNow() - startedAt, result, transport);
            return result;
        };
        const recordError = (error, transport) => {
            if (frameProfile) exporter?.recordBridgeResult?.(kind, sessionId, frameProfile, monotonicNow() - startedAt, 'error', transport);
            throw error;
        };
        const sendRawFrame = transport => tauri.core.invoke('ndi_push_frame', pixels, { headers })
            .then(result => recordResult(result, transport), error => recordError(error, transport));
        const shared = ndiSharedFrameBuffers.get(sessionId);
        if (isWindows && format === 'uyvy' && width === 1920 && height === 1080
            && shared && !shared.failed && shared.bytes.byteLength === pixels.byteLength) {
            try {
                // The exporter serializes bridge calls, so Rust finishes its slot copy
                // before the next frame can overwrite this single shared slot.
                shared.bytes.set(pixels);
            } catch {
                shared.failed = true;
                return sendRawFrame('raw-fallback');
            }
            return tauri.core.invoke('ndi_push_shared_frame', {
                kind,
                sessionId,
                frameSource,
                sequence: frameProfile?.sequence ?? null,
                slot: 0,
                width,
                height,
                format,
            }).then(result => recordResult(result, 'shared'), error => {
                shared.failed = true;
                console.warn('eclyrics: NDI shared frame transfer failed; using the compatible frame path', error);
                return sendRawFrame('raw-fallback');
            });
        }
        return sendRawFrame('raw');
    }

    function reportNdiDiagnostics(snapshot) {
        if (!isTauri || !snapshot || !['text', 'image', 'video'].includes(snapshot.kind)) return;
        if (isMainWindow) {
            rememberNdiFrontendSnapshot(snapshot);
            return;
        }
        void tauri.event.emitTo('main', 'eclyrics://ndi/frontend-diagnostics', snapshot).catch(() => {});
    }

    function waitForNdiProfileAck(requestId, timeoutMs = 5000) {
        let resolvePromise;
        let timer;
        const promise = new Promise((resolve, reject) => {
            resolvePromise = resolve;
            timer = setTimeout(() => {
                ndiProfileAcks.delete(requestId);
                reject(new Error('The prompt window did not respond to the performance capture request.'));
            }, timeoutMs);
            ndiProfileAcks.set(requestId, snapshot => {
                clearTimeout(timer);
                ndiProfileAcks.delete(requestId);
                resolve(snapshot);
            });
        });
        return {
            promise,
            cancel() {
                clearTimeout(timer);
                ndiProfileAcks.delete(requestId);
                resolvePromise(null);
            },
        };
    }

    async function setNdiProfiling(kind, sessionId, enabled) {
        if (currentWindow.label !== 'main') throw new Error('Manage NDI performance capture from the controller window.');
        if (!['text', 'image', 'video'].includes(kind) || !sessionId) throw new Error('The NDI feed session is unavailable.');
        if (!window.navigator.userAgent.match(/windows/i)) throw new Error('NDI performance capture is available in the Windows app.');
        const session = ndiSessions.get(kind);
        if (!session || session.sessionId !== sessionId) throw new Error('This NDI feed has stopped. Start it again before capturing performance.');
        const requestId = String(++ndiProfileRequestId);
        let ack = null;
        let nativeCaptureChanged = false;
        try {
            await tauri.core.invoke('ndi_set_profiling', { kind, sessionId, enabled });
            nativeCaptureChanged = true;
            if (session.frameSource === 'controller') {
                const exporter = window.eclyricsNdiFrameExporter;
                exporter?.setSession?.(kind, sessionId);
                const current = exporter?.getDiagnostics?.(kind, sessionId);
                if (!current || current.sessionId !== sessionId) throw new Error('The NDI preview renderer is not ready. Start the feed again and retry.');
                const accepted = await exporter.setProfiling?.(kind, enabled, sessionId);
                if (!accepted) throw new Error('The NDI feed session has changed.');
                const snapshot = exporter.getDiagnostics(kind, sessionId);
                rememberNdiFrontendSnapshot(snapshot);
                return snapshot;
            }
            ack = waitForNdiProfileAck(requestId);
            await tauri.event.emitTo(ndiOutputLabel(kind), 'eclyrics://ndi/profile-control', {
                kind, sessionId, enabled, requestId,
            });
            const response = await ack.promise;
            if (response?.error) throw new Error(response.error);
            return response?.snapshot || null;
        } catch (error) {
            ack?.cancel();
            if (nativeCaptureChanged && enabled) {
                const frontendRollback = session.frameSource === 'controller'
                    ? Promise.resolve().then(() => window.eclyricsNdiFrameExporter?.setProfiling?.(kind, false, sessionId))
                    : tauri.event.emitTo(ndiOutputLabel(kind), 'eclyrics://ndi/profile-control', {
                        kind,
                        sessionId,
                        enabled: false,
                        requestId: `${requestId}-rollback`,
                    });
                await Promise.allSettled([frontendRollback, tauri.core.invoke('ndi_set_profiling', { kind, sessionId, enabled: false })]);
            }
            throw error;
        }
    }

    async function getNdiDiagnostics(kind, sessionId) {
        if (!isTauri || currentWindow.label !== 'main') {
            throw new Error('NDI performance reports are available from the controller window.');
        }
        const native = await tauri.core.invoke('ndi_get_diagnostics');
        const filterSession = Boolean(kind && sessionId);
        const nativeOutputs = native.outputs.filter(output => !filterSession || output.kind === kind && output.sessionId === sessionId);
        const frontend = Object.fromEntries([...ndiFrontendDiagnostics]
            .filter(([key, snapshot]) => !filterSession || key === ndiSessionKey(kind, sessionId) && snapshot.sessionId === sessionId));
        return {
            native: { outputs: nativeOutputs },
            frontend,
        };
    }

    if (currentWindow.label === 'main') {
        void tauri.event.listen('eclyrics://ndi/frontend-diagnostics', (event) => {
            const snapshot = event.payload;
            if (snapshot && ['text', 'image', 'video'].includes(snapshot.kind)) {
                rememberNdiFrontendSnapshot(snapshot);
            }
        });
        void tauri.event.listen('eclyrics://ndi/profile-ack', (event) => {
            const payload = event.payload;
            if (!payload?.requestId) return;
            rememberNdiFrontendSnapshot(payload.snapshot);
            ndiProfileAcks.get(payload.requestId)?.(payload);
        });
    }

    if (isTextOutput || isImageOutput || isVideoOutput) {
        const kind = isTextOutput ? 'text' : isImageOutput ? 'image' : 'video';
        void tauri.event.listen('eclyrics://ndi/profile-control', async (event) => {
            const payload = event.payload;
            if (payload?.kind !== kind || !payload.sessionId || !payload.requestId) return;
            const exporter = window.eclyricsNdiFrameExporter;
            const current = exporter?.getDiagnostics?.(kind, payload.sessionId);
            if (!current || current.sessionId !== payload.sessionId) return;
            try {
                const accepted = await exporter.setProfiling?.(kind, payload.enabled === true, payload.sessionId);
                if (!accepted) throw new Error('The NDI feed session has changed.');
                const snapshot = exporter.getDiagnostics(kind, payload.sessionId);
                reportNdiDiagnostics(snapshot);
                await tauri.event.emitTo('main', 'eclyrics://ndi/profile-ack', {
                    requestId: payload.requestId, snapshot,
                });
            } catch (error) {
                await tauri.event.emitTo('main', 'eclyrics://ndi/profile-ack', {
                    requestId: payload.requestId,
                    error: error?.message || 'Could not update performance capture.',
                }).catch(() => {});
            }
        });
    }

    if (isTextOutput) {
        outputListenPromise = tauri.event.listen(TO_OUTPUT_EVENT, (event) => {
            window.dispatchEvent(new CustomEvent('eclyrics-tauri-text-message', { detail: event.payload }));
        });
    } else if (currentWindow.label === 'main') {
        void tauri.event.listen(FROM_OUTPUT_EVENT, (event) => {
            const message = event.payload;
            if (message?.type === 'ready') {
                outputReady = true;
                void flushPendingOutputMessages();
                return;
            }
            notifyOutputListeners(message);
        });
    }

    if (imageChannel && currentWindow.label === 'main') {
        imageChannel.addEventListener('message', (event) => {
            const message = event.data;
            if (message?.type === 'ready' || message?.type === 'eclyrics-image-prompter-ready') {
                imageOutputReady = true;
                void flushPendingImageOutputMessages();
            }
            notifyImageOutputListeners(message);
        });
    } else if (imageChannel && isImageOutput) {
        imageChannel.addEventListener('message', (event) => notifyImageCommandListeners(event.data));
    }

    if (videoChannel && currentWindow.label === 'main') {
        videoChannel.addEventListener('message', (event) => {
            const message = event.data;
            if (message?.type === 'ready') {
                videoOutputReady = true;
                void flushPendingVideoOutputMessage();
            }
            notifyVideoOutputListeners(message);
        });
    } else if (videoChannel && isVideoOutput) {
        videoChannel.addEventListener('message', (event) => notifyVideoCommandListeners(event.data));
    }

    const imageOutputHandle = {
        get closed() {
            return !imageOutputWindowAlive;
        },
        focus() {
            if (imageOutputWindowAlive && imageOutputWindow) void imageOutputWindow.setFocus();
        },
        postMessage(message) {
            return sendToImageOutput(message);
        },
    };

    const videoOutputHandle = {
        get closed() {
            return !videoOutputWindowAlive;
        },
        focus() {
            if (videoOutputWindowAlive && videoOutputWindow) void videoOutputWindow.setFocus();
        },
        postMessage(message) {
            return sendToVideoOutput(message);
        },
    };

    function mountNdiDiagnosticsControls(kind, card, getSessionState) {
        if (!isTauri || !/windows/i.test(window.navigator.userAgent) || !card || !['text', 'image', 'video'].includes(kind)) return null;
        const existing = card.querySelector(`[data-ndi-profile-kind="${kind}"]`);
        if (existing) return existing.eclyricsNdiProfileControls || null;
        const section = document.createElement('section');
        section.dataset.ndiProfileKind = kind;
        section.style.cssText = 'margin-top:12px;padding-top:10px;border-top:1px solid var(--border-color,#333);';
        const title = document.createElement('p');
        title.textContent = 'Performance capture';
        title.style.cssText = 'margin:0 0 8px;font-weight:600;';
        const description = document.createElement('p');
        description.textContent = 'Capture a short NDI performance report to help find slow points.';
        description.style.cssText = 'margin:0 0 8px;font-size:.9em;';
        const actions = document.createElement('div');
        actions.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;';
        const makeButton = label => {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = label;
            button.className = 'btn-toolbar lineup-dialog__action';
            return button;
        };
        const start = makeButton('Start capture');
        start.classList.add('btn-toolbar-primary');
        const stop = makeButton('Stop capture');
        const copy = makeButton('Copy report');
        const save = makeButton('Save JSON');
        const status = document.createElement('p');
        status.setAttribute('role', 'status');
        status.setAttribute('aria-live', 'polite');
        status.style.cssText = 'margin:8px 0 0;font-size:.85em;';
        actions.append(start, stop, copy, save);
        section.append(title, description, actions, status);
        card.append(section);

        let busy = false;
        let captureActive = false;
        let reportReady = false;
        let reportSessionId = null;
        let cachedReport = null;
        const currentState = () => {
            const current = typeof getSessionState === 'function' ? getSessionState() : null;
            if (current?.sessionId && current.sessionId !== reportSessionId) {
                reportSessionId = current.sessionId;
                reportReady = false;
                captureActive = false;
                cachedReport = null;
            }
            return { active: current?.active === true, sessionId: current?.sessionId || null };
        };
        const refresh = () => {
            const current = currentState();
            if (!current.active) captureActive = false;
            start.disabled = busy || !current.active || captureActive;
            stop.disabled = busy || !captureActive;
            copy.disabled = busy || !reportReady || !reportSessionId;
            save.disabled = copy.disabled;
        };
        const readReport = async () => {
            const current = currentState();
            const sessionId = current.sessionId || reportSessionId;
            if (!sessionId) throw new Error('Start an NDI feed before creating a report.');
            cachedReport = await getNdiDiagnostics(kind, sessionId);
            return cachedReport;
        };
        start.addEventListener('click', async () => {
            const current = currentState();
            if (!current.active || !current.sessionId) return;
            busy = true;
            status.textContent = 'Starting capture…';
            refresh();
            try {
                cachedReport = await setNdiProfiling(kind, current.sessionId, true);
                reportSessionId = current.sessionId;
                captureActive = true;
                reportReady = true;
                status.textContent = 'Capture is running. Let the prompt run for a few seconds, then stop it.';
            } catch (error) {
                status.textContent = error?.message || 'Could not start the capture.';
            } finally {
                busy = false;
                refresh();
            }
        });
        stop.addEventListener('click', async () => {
            const current = currentState();
            const sessionId = current.sessionId || reportSessionId;
            if (!sessionId) return;
            busy = true;
            status.textContent = 'Finishing capture…';
            refresh();
            try {
                cachedReport = await setNdiProfiling(kind, sessionId, false);
                captureActive = false;
                reportReady = true;
                status.textContent = 'Capture finished. Copy or save the report.';
            } catch (error) {
                status.textContent = error?.message || 'Could not finish the capture.';
            } finally {
                busy = false;
                refresh();
            }
        });
        copy.addEventListener('click', async () => {
            busy = true;
            refresh();
            try {
                const report = await readReport();
                await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
                status.textContent = 'Report copied.';
            } catch (error) {
                status.textContent = error?.message || 'Could not copy the report.';
            } finally {
                busy = false;
                refresh();
            }
        });
        save.addEventListener('click', async () => {
            busy = true;
            refresh();
            try {
                const report = await readReport();
                const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const link = document.createElement('a');
                link.href = url;
                link.download = `ec-lyrics-ndi-${kind}-report.json`;
                link.click();
                window.setTimeout(() => URL.revokeObjectURL(url), 1000);
                status.textContent = 'Report saved.';
            } catch (error) {
                status.textContent = error?.message || 'Could not save the report.';
            } finally {
                busy = false;
                refresh();
            }
        });
        const controls = { refresh };
        section.eclyricsNdiProfileControls = controls;
        refresh();
        return controls;
    }

    const api = {
        isTauri: true,
        isWindows,
        isTextOutput,
        isImageOutput,
        isVideoOutput,
        onTextOutputMessage(listener) {
            if (!isTauri || isTextOutput || typeof listener !== 'function') return () => {};
            outputListeners.add(listener);
            return () => outputListeners.delete(listener);
        },
        listenForTextCommands(listener) {
            if (!isTextOutput || typeof listener !== 'function') return () => {};
            const wrapped = (event) => listener(event.detail);
            window.addEventListener('eclyrics-tauri-text-message', wrapped);
            if (!outputReadySent) {
                outputReadySent = true;
                void outputListenPromise.then(() =>
                    tauri.event.emitTo('main', FROM_OUTPUT_EVENT, { type: 'ready' }),
                );
            }
            return () => window.removeEventListener('eclyrics-tauri-text-message', wrapped);
        },
        sendTextMessage(message) {
            if (!isTextOutput) return false;
            void tauri.event.emitTo('main', FROM_OUTPUT_EVENT, message);
            return true;
        },
        sendToTextOutput: sendToOutput,
        openTextOutput(url, { title = 'EC Lyrics Prompter', width = 1920, height = 1080 } = {}) {
            if (isTextOutput) return null;
            if (outputWindowAlive && outputWindow) {
                void outputWindow.setFocus();
                return outputWindowHandle;
            }

            outputReady = false;
            outputWindowAlive = true;
            const appUrl = new URL(url, document.baseURI);
            outputWindow = new tauri.webviewWindow.WebviewWindow(OUTPUT_LABEL, {
                url: `${appUrl.pathname}${appUrl.search}${appUrl.hash}`,
                title,
                width,
                height,
                backgroundThrottling: 'disabled',
                center: true,
                resizable: true,
            });
            outputWindow.once('tauri://destroyed', () => {
                outputWindowAlive = false;
                outputReady = false;
                outputWindow = null;
                pendingOutputMessages.length = 0;
                const session = ndiSessions.get('text');
                if (session?.frameSource === 'prompt') void stopNdiNativeSession('text', session);
            });
            outputWindow.once('tauri://error', (event) => {
                console.error('eclyrics: could not create the Text prompter window', event.payload);
                outputWindowAlive = false;
                outputReady = false;
                outputWindow = null;
                pendingOutputMessages.length = 0;
                const session = ndiSessions.get('text');
                if (session?.frameSource === 'prompt') void stopNdiNativeSession('text', session);
            });
            return outputWindowHandle;
        },
        isTextOutputOpen() {
            return outputWindowAlive;
        },
        onImageOutputMessage(listener) {
            if (!isMainWindow || typeof listener !== 'function') return () => {};
            imageOutputListeners.add(listener);
            return () => imageOutputListeners.delete(listener);
        },
        listenForImageCommands(listener) {
            if (!isImageOutput || typeof listener !== 'function') return () => {};
            imageCommandListeners.add(listener);
            return () => imageCommandListeners.delete(listener);
        },
        sendImageMessage,
        sendToImageOutput,
        openImageOutput(url, { title = 'EC Lyrics Image Prompter', width = 1920, height = 1080 } = {}) {
            if (currentWindow.label !== 'main') return null;
            if (!imageChannel) {
                console.error('eclyrics: BroadcastChannel is unavailable for Image Lyrics output');
                return null;
            }
            if (imageOutputWindowAlive && imageOutputWindow) {
                void imageOutputWindow.setFocus();
                return imageOutputHandle;
            }

            imageOutputReady = false;
            imageOutputWindowAlive = true;
            const appUrl = new URL(url, document.baseURI);
            try {
                imageOutputWindow = new tauri.webviewWindow.WebviewWindow(IMAGE_OUTPUT_LABEL, {
                    url: `${appUrl.pathname}${appUrl.search}${appUrl.hash}`,
                    title,
                    width,
                    height,
                    backgroundThrottling: 'disabled',
                    center: true,
                    resizable: true,
                });
                imageOutputWindow.once('tauri://destroyed', () => {
                    imageOutputWindowAlive = false;
                    imageOutputReady = false;
                    imageOutputWindow = null;
                    pendingImageOutputMessages.length = 0;
                    const session = ndiSessions.get('image');
                    if (session?.frameSource === 'prompt') void stopNdiNativeSession('image', session);
                });
                imageOutputWindow.once('tauri://error', (event) => {
                    console.error('eclyrics: could not create the Image Lyrics prompter window', event.payload);
                    imageOutputWindowAlive = false;
                    imageOutputReady = false;
                    imageOutputWindow = null;
                    pendingImageOutputMessages.length = 0;
                    const session = ndiSessions.get('image');
                    if (session?.frameSource === 'prompt') void stopNdiNativeSession('image', session);
                });
            } catch (error) {
                console.error('eclyrics: could not create the Image Lyrics prompter window', error);
                imageOutputWindowAlive = false;
                imageOutputReady = false;
                imageOutputWindow = null;
                return null;
            }
            return imageOutputHandle;
        },
        isImageOutputOpen() {
            return imageOutputWindowAlive;
        },
        onVideoOutputMessage(listener) {
            if (currentWindow.label !== 'main' || typeof listener !== 'function') return () => {};
            videoOutputListeners.add(listener);
            return () => videoOutputListeners.delete(listener);
        },
        listenForVideoCommands(listener) {
            if (!isVideoOutput || typeof listener !== 'function') return () => {};
            videoCommandListeners.add(listener);
            return () => videoCommandListeners.delete(listener);
        },
        sendVideoMessage,
        sendToVideoOutput,
        openVideoOutput(url, { title = 'EC Lyrics Video Prompter', width = 1920, height = 1080 } = {}) {
            if (currentWindow.label !== 'main') return null;
            if (!videoChannel) {
                console.error('eclyrics: BroadcastChannel is unavailable for Video Lyrics output');
                return null;
            }
            if (videoOutputWindowAlive && videoOutputWindow) {
                void videoOutputWindow.setFocus();
                return videoOutputHandle;
            }

            videoOutputReady = false;
            videoOutputWindowAlive = true;
            const appUrl = new URL(url, document.baseURI);
            try {
                videoOutputWindow = new tauri.webviewWindow.WebviewWindow(VIDEO_OUTPUT_LABEL, {
                    url: `${appUrl.pathname}${appUrl.search}${appUrl.hash}`,
                    title,
                    width,
                    height,
                    backgroundThrottling: 'disabled',
                    center: true,
                    resizable: true,
                });
                videoOutputWindow.once('tauri://destroyed', () => {
                    videoOutputWindowAlive = false;
                    videoOutputReady = false;
                    videoOutputWindow = null;
                    pendingVideoOutputMessage = null;
                    const session = ndiSessions.get('video');
                    if (session?.frameSource === 'prompt') void stopNdiNativeSession('video', session);
                });
                videoOutputWindow.once('tauri://error', (event) => {
                    console.error('eclyrics: could not create the Video Lyrics prompter window', event.payload);
                    videoOutputWindowAlive = false;
                    videoOutputReady = false;
                    videoOutputWindow = null;
                    pendingVideoOutputMessage = null;
                    const session = ndiSessions.get('video');
                    if (session?.frameSource === 'prompt') void stopNdiNativeSession('video', session);
                });
            } catch (error) {
                console.error('eclyrics: could not create the Video Lyrics prompter window', error);
                videoOutputWindowAlive = false;
                videoOutputReady = false;
                videoOutputWindow = null;
                pendingVideoOutputMessage = null;
                return null;
            }
            return videoOutputHandle;
        },
        isVideoOutputOpen() {
            return videoOutputWindowAlive;
        },
        async listOutputMonitors() {
            return tauri.window.availableMonitors();
        },
        async moveOutputToMonitor(kind, monitorIndex) {
            const output = ({ text: outputWindow, image: imageOutputWindow, video: videoOutputWindow })[kind];
            if (!output) throw new Error('Open the prompt window before choosing a display.');
            const monitors = await tauri.window.availableMonitors();
            const monitor = monitors[monitorIndex];
            if (!monitor) throw new Error('That display is no longer available. Refresh the display list and try again.');
            await output.setFullscreen(false);
            await output.setPosition(new tauri.window.PhysicalPosition(monitor.position.x, monitor.position.y));
            await output.setSize(new tauri.window.PhysicalSize(monitor.size.width, monitor.size.height));
            await output.setFullscreen(true);
        },
        focusControlWindow() {
            return currentWindow.setFocus();
        },
        startNdiOutput(kind, sourceName, frameSource = 'prompt') {
            return startNdiSession(kind, sourceName, frameSource);
        },
        stopNdiOutput(kind) {
            return stopNdiSession(kind);
        },
        prepareNdiFrameSession(kindOrSessionId, maybeSessionId) {
            if (isMainWindow) {
                const kind = kindOrSessionId;
                const sessionId = maybeSessionId;
                const session = ndiSessions.get(kind);
                if (!['text', 'image', 'video'].includes(kind)
                    || typeof sessionId !== 'string' || !sessionId
                    || session?.sessionId !== sessionId || session.frameSource !== 'controller') return false;
                setNdiFrameSession(kind, sessionId);
                return true;
            }
            if (!outputKind || typeof kindOrSessionId !== 'string' || !kindOrSessionId) return false;
            setNdiFrameSession(outputKind, kindOrSessionId);
            return true;
        },
        releaseNdiFrameBuffer(kindOrSessionId, maybeSessionId) {
            const kind = isMainWindow ? kindOrSessionId : outputKind;
            const sessionId = isMainWindow ? maybeSessionId : kindOrSessionId;
            if (!kind || typeof sessionId !== 'string' || !sessionId) return false;
            releaseNdiSharedBuffer(sessionId);
            if (activeNdiFrameSessionIds.get(kind) === sessionId) activeNdiFrameSessionIds.delete(kind);
            return true;
        },
        pushNdiFrame(kind, sessionId, pixels, dimensions) {
            return pushNdiFrame(kind, sessionId, pixels, dimensions);
        },
        reportNdiDiagnostics(snapshot) {
            return reportNdiDiagnostics(snapshot);
        },
        getNdiDiagnostics(kind, sessionId) {
            return getNdiDiagnostics(kind, sessionId);
        },
        startNdiProfiling(kind, sessionId) {
            return setNdiProfiling(kind, sessionId, true);
        },
        stopNdiProfiling(kind, sessionId) {
            return setNdiProfiling(kind, sessionId, false);
        },
        mountNdiDiagnosticsControls(kind, card, getSessionState) {
            return mountNdiDiagnosticsControls(kind, card, getSessionState);
        },
        openNdiRuntimePage() {
            return tauri.core.invoke('open_ndi_runtime_page');
        },
    };

    window.eclyricsTauriBridge = api;
})();
