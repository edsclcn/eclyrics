(function () {
    const renderer = window.eclyricsVideoStage, start = document.getElementById('video-prompter-start');
    const tauriBridge = window.eclyricsTauriBridge;
    const useNativeOutput = Boolean(tauriBridge?.isTauri && tauriBridge.isVideoOutput);
    function send(message) {
        if (useNativeOutput) tauriBridge.sendVideoMessage(message);
        else if (window.opener && !window.opener.closed) window.opener.postMessage({ channel: renderer.CHANNEL, ...message }, location.origin);
    }
    const stage = renderer.create(document.getElementById('video-prompter-stage'), (message, needsPlay = false) => { start.hidden = !needsPlay; send({ type: 'error', message }); });
    let ndiFrameExporter = null, ndiFrameSessionId = null, ndiFirstFrameSent = false;
    async function stopVideoNdiFrames(sessionId = ndiFrameSessionId) {
        if (!useNativeOutput || !sessionId || sessionId !== ndiFrameSessionId) return;
        const exporter = ndiFrameExporter;
        ndiFrameExporter = null;
        ndiFrameSessionId = null;
        ndiFirstFrameSent = false;
        await exporter?.stopAndWait?.().catch(() => {});
        await exporter?.destroy?.();
        tauriBridge.releaseNdiFrameBuffer?.(sessionId);
    }
    async function startVideoNdiFrames(sessionId) {
        if (!useNativeOutput || typeof sessionId !== 'string' || !sessionId) return;
        await stopVideoNdiFrames();
        try {
            tauriBridge.prepareNdiFrameSession?.(sessionId);
            const exporter = window.eclyricsNdiFrameExporter.create({
                kind: 'video',
                stage: document.getElementById('video-prompter-stage'),
                onError: error => {
                    if (ndiFrameSessionId !== sessionId) return;
                    send({
                        type: 'ndi-error',
                        sessionId,
                        message: error?.message || 'EC Lyrics could not render the Video prompt for NDI.',
                    });
                    void stopVideoNdiFrames(sessionId);
                },
            });
            ndiFrameExporter = exporter;
            ndiFrameSessionId = sessionId;
            ndiFirstFrameSent = false;
            exporter.start(async (pixels, dimensions) => {
                if (ndiFrameSessionId !== sessionId) return;
                const result = await tauriBridge.pushNdiFrame('video', sessionId, pixels, dimensions);
                if (result === 'sent' && !ndiFirstFrameSent) {
                    ndiFirstFrameSent = true;
                    send({ type: 'ndi-ready', sessionId });
                } else if (result !== 'sent' && result !== 'droppedBusy') {
                    throw new Error('The Video prompt frame was not accepted by NDI.');
                }
            });
        } catch (error) {
            send({
                type: 'ndi-error',
                sessionId,
                message: error?.message || 'EC Lyrics could not start the Video NDI output.',
            });
            await stopVideoNdiFrames(sessionId);
            tauriBridge.releaseNdiFrameBuffer?.(sessionId);
        }
    }
    function handleVideoNdiCommand(message) {
        if (!useNativeOutput || !message || typeof message !== 'object') return false;
        if (message.type === 'ndi-start') {
            void startVideoNdiFrames(message.sessionId);
            return true;
        }
        if (message.type === 'ndi-stop') {
            const sessionId = message.sessionId;
            void stopVideoNdiFrames(sessionId).finally(() => send({ type: 'ndi-stopped', sessionId }));
            return true;
        }
        return false;
    }
    let revision = -1, background = null;
    const pendingFonts = new Map(), pendingBackgrounds = new Map();
    function validEnvelope(payload) {
        if (!payload || payload.revision <= revision || typeof payload.settings?.fontFamily !== 'string') return false;
        // Validate every non-font field before decoding a new session font.
        if (!renderer.validate({ ...payload, settings: { ...payload.settings, fontFamily: 'Satoshi' } })) return false;
        const fonts = window.eclyricsVideoFonts, family = payload.settings.fontFamily;
        if (payload.font != null && (!fonts.validDescriptor(payload.font) || payload.font.family !== family)) return false;
        if (!fonts.allowedFamilies.includes(family) && payload.font == null && !pendingFonts.has(family)) return false;
        const descriptor = payload.background;
        if (descriptor != null && !(descriptor.blob instanceof Blob)) {
            try {
                const url = new URL(descriptor.url, location.href);
                const sameOrigin = url.origin === location.origin;
                const nativeBuiltIn = useNativeOutput && renderer.isAllowedTauriBuiltInVideoUrl?.(url);
                if ((!sameOrigin && !nativeBuiltIn) || !['http:', 'https:'].includes(url.protocol)) return false;
            } catch { return false; }
        }
        return true;
    }
    async function handleState(payload) {
        if (!validEnvelope(payload)) return;
        const fonts = window.eclyricsVideoFonts, family = payload.settings.fontFamily;
        if (payload.font != null && !pendingFonts.has(family)) {
            const loading = fonts.register(payload.font);
            pendingFonts.set(family, loading);
            loading.finally(() => { if (pendingFonts.get(family) === loading) pendingFonts.delete(family); }).catch(() => {});
        }
        const validation = (async () => {
            try {
                if (pendingFonts.has(family)) await pendingFonts.get(family);
                else await fonts.ensure(family);
                return renderer.validate(payload);
            } catch {
                send({ type: 'error', message: 'The custom font could not load.' });
                return null;
            }
        })();
        if (Object.hasOwn(payload, 'background')) pendingBackgrounds.set(payload.revision, { value: payload.background, validation });
        const state = await validation;
        if (!state || state.revision <= revision) { pendingBackgrounds.delete(payload.revision); return; }
        let nextBackground = background;
        // A cue without a media Blob can overtake initialization while its font decodes.
        const candidates = [...pendingBackgrounds].filter(([number]) => number <= state.revision).sort(([a], [b]) => b - a);
        for (const [, candidate] of candidates) {
            if (await candidate.validation) { nextBackground = candidate.value; break; }
        }
        if (state.revision <= revision) return;
        revision = state.revision; background = nextBackground;
        for (const number of pendingBackgrounds.keys()) if (number <= revision) pendingBackgrounds.delete(number);
        stage.invalidate();
        const applied = await stage.update({ ...state, background });
        if (applied && state.revision === revision) send({ type: 'ack', revision: state.revision });
    }
    if (useNativeOutput) {
        tauriBridge.listenForVideoCommands(message => {
            if (message?.type === 'ndi-start' || message?.type === 'ndi-stop') handleVideoNdiCommand(message);
            else if (message?.type === 'state') void handleState(message.payload);
        });
    } else {
        window.addEventListener('message', event => {
            if (event.origin !== location.origin || event.source !== window.opener || event.data?.channel !== renderer.CHANNEL || event.data.type !== 'state') return;
            void handleState(event.data.payload);
        });
    }
    start.onclick = async () => { try { await stage.play(); start.hidden = true; send({ type: 'playback-started' }); } catch { send({ type: 'error', message: 'Video playback could not start. Choose another background.' }); } };
    function getFullscreenElement() {
        return document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement || document.mozFullscreenElement;
    }
    function toggleFullscreen() {
        if (getFullscreenElement()) exitFullscreen();
        else requestFullscreen();
    }
    function requestFullscreen() {
        const root = document.documentElement;
        const action = root.requestFullscreen || root.webkitRequestFullscreen || root.mozRequestFullScreen || root.mozRequestFullscreen;
        action?.call(root)?.catch(() => {});
    }
    function exitFullscreen() {
        const action = document.exitFullscreen || document.webkitExitFullscreen || document.mozCancelFullScreen || document.mozCancelFullscreen;
        action?.call(document)?.catch(() => {});
    }
    document.addEventListener('keydown', event => {
        if (event.code === 'Escape' && !event.repeat && getFullscreenElement()) {
            event.preventDefault();
            exitFullscreen();
            return;
        }
        if ((event.code === 'KeyF' || event.code === 'F11') && !event.repeat && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
            event.preventDefault();
            toggleFullscreen();
            return;
        }
        if (event.ctrlKey || event.metaKey || event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key) || event.repeat) return;
        event.preventDefault();
        send({ type: 'advance', delta: event.key === 'ArrowDown' ? 1 : -1 });
    });
    window.addEventListener('pagehide', () => {
        void stopVideoNdiFrames();
        stage.destroy();
    });
    send({ type: 'ready' });
})();
