(function () {
    'use strict';

    const renderer = window.eclyricsVideoStage;
    const fonts = window.eclyricsVideoFonts;
    const startButton = document.getElementById('video-prompter-start');
    const statusPanel = document.getElementById('video-share-status-panel');
    const statusText = document.getElementById('video-share-status');
    const connectButton = document.getElementById('video-share-connect');
    const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
    const FONT_FAMILY_PATTERN = /^ECVideoFont_[a-f0-9]{32}$/;
    const FONT_CATEGORIES = new Set(['Sans Serif', 'Serif', 'Cursive']);
    const VIEWER_CONNECT_TIMEOUT_MS = 15_000;
    const BUILT_IN_BACKGROUNDS = new Map([
        ['white-stars:2', 'assets/videos/white-stars.mp4?v=2'],
        ['blue-weightless:1', 'assets/videos/blue-weightless.mp4'],
        ['green-lense-glare:1', 'assets/videos/green-lense-glare.mp4'],
        ['orange-hexagons:1', 'assets/videos/orange-hexagons.mp4'],
        ['pink-hearts:1', 'assets/videos/pink-hearts.mp4'],
        ['purple-fiber:1', 'assets/videos/purple-fiber.mp4'],
        ['purple-lense-glare:1', 'assets/videos/purple-lense-glare.mp4'],
    ]);

    if (!renderer || !fonts || !startButton || !statusPanel || !statusText || !connectButton) return;

    let share = null;
    let socket = null;
    let connectionAttempt = 0;
    let activeConnectionInfo = null;
    let revision = -1;
    let updateGeneration = 0;
    let stage = null;
    let activeFontAssetId = null;
    let activeFontFamily = null;
    let desiredFontFamily = null;
    let registeredFonts = new Map();

    function clearConnectionWatchdog(connectionInfo) {
        if (!connectionInfo || connectionInfo.watchdogTimer == null) return;
        window.clearTimeout(connectionInfo.watchdogTimer);
        connectionInfo.watchdogTimer = null;
    }

    function startConnectionWatchdog(connection, connectionInfo) {
        clearConnectionWatchdog(connectionInfo);
        connectionInfo.watchdogTimer = window.setTimeout(() => {
            connectionInfo.watchdogTimer = null;
            if (socket !== connection || activeConnectionInfo !== connectionInfo
                || connectionAttempt !== connectionInfo.attempt || connectionInfo.phase === 'active') return;

            connectionInfo.timedOut = true;
            setStatus('Connection timed out. Checking local-network access…');
            void reportConnectionFailure(connection, connectionInfo, 'timeout');
            if (connection.readyState < WebSocket.CLOSING) connection.close();
        }, VIEWER_CONNECT_TIMEOUT_MS);
    }

    function isPrivateIpv4(host) {
        const parts = host.split('.').map(Number);
        return parts.length === 4
            && parts.every(part => Number.isInteger(part) && part >= 0 && part <= 255)
            && (parts[0] === 10
                || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
                || (parts[0] === 192 && parts[1] === 168));
    }

    function readShareLink() {
        const fragment = new URLSearchParams(location.hash.slice(1));
        const token = fragment.get('lan') || '';
        const endpoint = fragment.get('endpoint') || '';
        if (!TOKEN_PATTERN.test(token)) throw new Error('This Video prompt link is invalid.');

        let url;
        try {
            url = new URL(endpoint);
        } catch {
            throw new Error('This Video prompt link has an invalid helper address.');
        }
        if (url.protocol !== 'ws:' || !url.port || url.username || url.password
            || url.pathname !== '/' || url.search || url.hash || !isPrivateIpv4(url.hostname)) {
            throw new Error('This link must point to a private IPv4 helper address.');
        }
        return {
            token,
            endpoint: url.origin,
            mediaOrigin: `http://${url.host}`,
        };
    }

    function setStatus(message, showConnect = true) {
        statusText.textContent = message;
        statusPanel.hidden = false;
        connectButton.hidden = !showConnect;
        connectButton.disabled = false;
    }

    function mediaUrl(assetId) {
        const url = new URL(share.mediaOrigin);
        url.pathname = `/viewer/${share.token}/media/${assetId}`;
        return url.href;
    }

    function validBackground(current) {
        if (current.background == null) return { value: null, mediaAssetId: null };
        if (typeof current.background !== 'object') return null;
        if (current.background.kind === 'builtin') {
            const path = BUILT_IN_BACKGROUNDS.get(`${current.background.id}:${current.background.version}`);
            if (!path || current.mediaAssetId != null) return null;
            return {
                value: {
                    id: current.background.id,
                    version: current.background.version,
                    url: new URL(path, location.href).href,
                },
                mediaAssetId: null,
            };
        }
        if (current.background.kind !== 'custom' || !TOKEN_PATTERN.test(current.mediaAssetId || '')) return null;
        return {
            value: {
                id: `shared-${current.mediaAssetId}`,
                version: current.mediaAssetId,
                url: mediaUrl(current.mediaAssetId),
                shared: true,
            },
            mediaAssetId: current.mediaAssetId,
        };
    }

    function validateEnvelope(current) {
        if (Number.isSafeInteger(current?.revision) && current.revision <= revision) return { stale: true };
        if (!current || current.kind !== 'video'
            || !Number.isSafeInteger(current.revision) || current.revision <= revision
            || typeof current.text !== 'string' || current.text.length > 20_000
            || !Number.isFinite(current.effectiveFontSize) || current.effectiveFontSize < 0.01
            || !current.settings || typeof current.settings !== 'object'
            || !current.playback || typeof current.playback !== 'object'
            || !Number.isFinite(current.playback.currentTime) || current.playback.currentTime < 0
            || (current.playback.sentAt !== undefined && !Number.isFinite(current.playback.sentAt))
            || typeof current.playback.playing !== 'boolean'
            || !Number.isFinite(current.playback.playbackRate)
            || current.playback.playbackRate < 0.5 || current.playback.playbackRate > 2) return null;

        const background = validBackground(current);
        if (!background) return null;
        const fontAssetId = current.fontAssetId == null ? null : current.fontAssetId;
        if (fontAssetId !== null && !TOKEN_PATTERN.test(fontAssetId)) return null;
        let font = null;
        if (fontAssetId) {
            if (!current.font || current.settings.fontFamily !== current.font.family
                || !FONT_FAMILY_PATTERN.test(current.font.family)
                || typeof current.font.name !== 'string' || current.font.name.length < 1 || current.font.name.length > 100
                || !FONT_CATEGORIES.has(current.font.category)) return null;
            font = current.font;
        } else if (!fonts.allowedFamilies.includes(current.settings.fontFamily)) {
            return null;
        }

        const payload = {
            revision: current.revision,
            text: current.text,
            settings: current.settings,
            effectiveFontSize: current.effectiveFontSize,
            background: background.value,
        };
        const checkPayload = fontAssetId
            ? { ...payload, settings: { ...payload.settings, fontFamily: 'Satoshi' } }
            : payload;
        return renderer.validate(checkPayload) ? { payload, background, fontAssetId, font } : null;
    }

    async function ensureFont(assetId, descriptor) {
        const registry = registeredFonts;
        if (registry.has(assetId)) return registry.get(assetId);
        const task = (async () => {
            const response = await fetch(mediaUrl(assetId), { mode: 'cors', cache: 'no-store' });
            if (!response.ok) throw new Error(`The shared custom font could not be loaded (${response.status}).`);
            const blob = await response.blob();
            if (!blob.size || blob.size > fonts.MAX_BYTES) throw new Error('The shared custom font exceeds the 10 MiB limit.');
            return fonts.register({ ...descriptor, blob });
        })();
        registry.set(assetId, task);
        try {
            return await task;
        } catch (error) {
            registry.delete(assetId);
            throw error;
        }
    }

    async function applyState(current) {
        const envelope = validateEnvelope(current);
        if (!envelope) return false;
        if (envelope.stale) return true;
        const generation = ++updateGeneration;
        desiredFontFamily = envelope.font?.family || null;
        if (envelope.fontAssetId) {
            try {
                await ensureFont(envelope.fontAssetId, envelope.font);
            } catch (error) {
                if (generation !== updateGeneration) return true;
                if (generation === updateGeneration) setStatus(error.message || 'The shared custom font could not load.', false);
                return false;
            }
        }
        if (generation !== updateGeneration || current.revision <= revision) return true;
        const payload = envelope.payload;
        if (envelope.fontAssetId) payload.settings = { ...payload.settings, fontFamily: envelope.font.family };
        if (!renderer.validate(payload)) return false;
        const applied = await stage.update(payload);
        if (generation !== updateGeneration || current.revision <= revision) return true;
        if (!applied) return false;
        const playback = { ...current.playback, sentAt: Number.isFinite(current.playback.sentAt) ? current.playback.sentAt : Date.now() };
        stage.syncPlayback(playback);
        const nextFontAssetId = envelope.fontAssetId || null;
        const nextFontFamily = envelope.font?.family || null;
        if (activeFontFamily && activeFontFamily !== nextFontFamily) {
            fonts.release(activeFontFamily);
            if (activeFontAssetId) registeredFonts.delete(activeFontAssetId);
        }
        activeFontAssetId = nextFontAssetId;
        activeFontFamily = nextFontFamily;
        revision = current.revision;
        startButton.hidden = true;
        statusPanel.hidden = true;
        return true;
    }

    function resetViewerForNewLink() {
        ++updateGeneration;
        const previous = socket;
        clearConnectionWatchdog(activeConnectionInfo);
        socket = null;
        ++connectionAttempt;
        activeConnectionInfo = null;
        previous?.close();
        stage?.destroy();
        stage = null;
        startButton.hidden = true;
        revision = -1;

        const previousRegistry = registeredFonts;
        registeredFonts = new Map();
        const previousActiveFontFamily = activeFontFamily;
        activeFontAssetId = null;
        activeFontFamily = null;
        desiredFontFamily = null;
        if (previousActiveFontFamily) fonts.release(previousActiveFontFamily);
        previousRegistry.forEach(pending => {
            Promise.resolve(pending).then(font => {
                if (font?.family && font.family !== desiredFontFamily && font.family !== activeFontFamily) {
                    fonts.release(font.family);
                }
            }).catch(() => {});
        });
        share = null;
        window.eclyricsPromptShareMediaOrigin = '';
    }

    function showConnectionFailure(message) {
        clearConnectionWatchdog(activeConnectionInfo);
        if (socket) socket.close();
        socket = null;
        ++connectionAttempt;
        activeConnectionInfo = null;
        setStatus(message);
    }

    function reportConnectionFailure(connection, connectionInfo, reason = 'connection') {
        if (connectionInfo.failurePromise) return connectionInfo.failurePromise;
        const diagnostics = window.eclyricsLocalNetworkAccess;
        const messagePromise = typeof diagnostics?.describeConnectionFailure === 'function'
            ? diagnostics.describeConnectionFailure({ phase: connectionInfo.phase, context: 'viewer', reason })
            : Promise.resolve('Could not connect to the helper. Check that it is running, both devices are on the same Wi-Fi, and the firewall allows it.');
        connectionInfo.failurePromise = Promise.resolve(messagePromise).then(message => {
            if (socket === connection && activeConnectionInfo === connectionInfo
                && connectionAttempt === connectionInfo.attempt) showConnectionFailure(message);
            return message;
        }).catch(() => {
            if (socket === connection && activeConnectionInfo === connectionInfo
                && connectionAttempt === connectionInfo.attempt) {
                showConnectionFailure('Could not confirm local-network permission. Check the helper, same Wi-Fi, and firewall.');
            }
        });
        return connectionInfo.failurePromise;
    }

    function handleActiveDisconnect(connection, connectionInfo) {
        if (socket !== connection || activeConnectionInfo !== connectionInfo) return;
        clearConnectionWatchdog(connectionInfo);
        socket = null;
        activeConnectionInfo = null;
        ++connectionAttempt;
        setStatus('Disconnected from the helper. Reconnect to receive the current Video prompt.');
    }

    function connect() {
        if (socket && socket.readyState < WebSocket.CLOSING) return;
        if (!share) {
            try {
                share = readShareLink();
                window.eclyricsPromptShareMediaOrigin = share.mediaOrigin;
            } catch (error) {
                setStatus(error.message, false);
                return;
            }
        }
        if (!stage) createStage();
        setStatus('Connecting to the helper… allow the browser’s local-network prompt if it appears.');
        connectButton.disabled = true;
        const attempt = ++connectionAttempt;
        const connectionInfo = { attempt, phase: 'connecting', failurePromise: null };
        activeConnectionInfo = connectionInfo;
        const diagnostics = window.eclyricsLocalNetworkAccess;
        const permissionProbe = typeof diagnostics?.queryPermissionState === 'function'
            ? diagnostics.queryPermissionState()
            : Promise.resolve('unknown');
        const connection = new WebSocket(`${share.endpoint}/viewer/${share.token}/ws`);
        socket = connection;
        startConnectionWatchdog(connection, connectionInfo);
        void permissionProbe.then(permissionState => {
            if (permissionState === 'denied' && socket === connection
                && activeConnectionInfo === connectionInfo && connectionAttempt === attempt
                && connectionInfo.phase === 'connecting') {
                statusText.textContent = typeof diagnostics?.deniedMessage === 'function'
                    ? diagnostics.deniedMessage()
                    : 'Local network access is denied. Allow it in this page’s Site settings, then reload and reconnect.';
            }
        });
        connection.addEventListener('open', () => {
            if (socket !== connection) return;
            connectionInfo.phase = 'opened';
            startConnectionWatchdog(connection, connectionInfo);
        });
        connection.addEventListener('message', event => {
            if (socket !== connection) return;
            let message;
            try { message = JSON.parse(event.data); } catch { return; }
            if (message.type === 'prompt') {
                connectionInfo.phase = 'active';
                clearConnectionWatchdog(connectionInfo);
                void applyState(message.current).then(applied => {
                    if (!applied && socket === connection) showConnectionFailure('The helper sent an invalid Video prompt state.');
                });
            } else if (message.type === 'full') {
                showConnectionFailure('Two viewers are already connected to this share.');
            } else if (message.type === 'unavailable') {
                showConnectionFailure('This share link has been revoked or the helper has stopped.');
            } else if (message.type === 'revoked') {
                showConnectionFailure('The controller revoked this Video prompt link.');
            }
        });
        connection.addEventListener('close', () => {
            clearConnectionWatchdog(connectionInfo);
            if (socket !== connection) return;
            if (connectionInfo.phase === 'active') handleActiveDisconnect(connection, connectionInfo);
            else void reportConnectionFailure(connection, connectionInfo);
        });
        connection.addEventListener('error', () => {
            clearConnectionWatchdog(connectionInfo);
            if (socket !== connection) return;
            if (connectionInfo.phase === 'active') handleActiveDisconnect(connection, connectionInfo);
            else void reportConnectionFailure(connection, connectionInfo);
        });
    }

    function createStage() {
        stage = renderer.create(document.getElementById('video-prompter-stage'), (message, needsPlay = false) => {
            startButton.hidden = !needsPlay;
            if (!needsPlay) setStatus(message, false);
        });
    }

    function onHashChange() {
        resetViewerForNewLink();
        connectButton.textContent = 'Connect';
        try {
            share = readShareLink();
            window.eclyricsPromptShareMediaOrigin = share.mediaOrigin;
            createStage();
            setStatus('The Video prompt link changed. Connect to receive the current prompt.');
        } catch (error) {
            setStatus(error.message, false);
        }
    }

    startButton.addEventListener('click', async () => {
        try {
            await stage.play();
            startButton.hidden = true;
            statusPanel.hidden = true;
        } catch {
            setStatus('Video playback could not start. Click Start video background to try again.', false);
        }
    });
    connectButton.addEventListener('click', connect);
    window.addEventListener('hashchange', onHashChange);
    window.addEventListener('pagehide', () => {
        ++updateGeneration;
        clearConnectionWatchdog(activeConnectionInfo);
        ++connectionAttempt;
        activeConnectionInfo = null;
        socket?.close();
        socket = null;
        stage?.destroy();
        registeredFonts.clear();
    }, { once: true });
    createStage();
    try {
        share = readShareLink();
        window.eclyricsPromptShareMediaOrigin = share.mediaOrigin;
    } catch (error) {
        setStatus(error.message, false);
    }
})();
