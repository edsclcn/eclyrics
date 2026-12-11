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
    const FIRST_ENDPOINT_CONNECT_TIMEOUT_MS = 12_000;
    const FALLBACK_ENDPOINT_CONNECT_TIMEOUT_MS = 2_000;
    const VIEWER_CONNECT_DEADLINE_MS = 45_000;
    const MAX_SHARE_ENDPOINTS = 16;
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
    let visualKey = null;
    let pendingVisualUpdate = null;
    let lastPlayback = null;
    const MAX_PLAYBACK_ANCHOR_AGE_MS = 1000;
    const MAX_PAUSE_OVERRUN_SECONDS = 0.35;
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

            if (tryNextEndpoint(connection, connectionInfo)) return;
            connectionInfo.timedOut = true;
            void reportConnectionFailure(connection, connectionInfo, 'timeout');
            if (connection.readyState < WebSocket.CLOSING) connection.close();
        }, Math.max(0, Math.min(connectionInfo.endpointDeadlineAt, connectionInfo.deadlineAt) - Date.now()));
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
        if (fragment.has('room') || fragment.has('key')) {
            const room = fragment.get('room') || '';
            const viewerKey = fragment.get('key') || '';
            if (fragment.getAll('room').length !== 1 || fragment.getAll('key').length !== 1
                || !/^[0-9a-f]{64}$/.test(room) || !/^[0-9a-f]{64}$/.test(viewerKey)) {
                throw new Error('This Video prompt link is invalid.');
            }
            return { room, viewerKey };
        }
        const token = fragment.get('lan') || '';
        const endpointValues = fragment.getAll('endpoint');
        if (!TOKEN_PATTERN.test(token)) throw new Error('This Video prompt link is invalid.');
        if (!endpointValues.length || endpointValues.length > MAX_SHARE_ENDPOINTS) {
            throw new Error('This Video prompt link is invalid. Ask the person sharing it to create a new link.');
        }
        const endpoints = [...new Set(endpointValues.map(value => {
            let url;
            try { url = new URL(value); } catch { return null; }
            if (url.protocol !== 'ws:' || !url.port || url.username || url.password
                || url.pathname !== '/' || url.search || url.hash || !isPrivateIpv4(url.hostname)) return null;
            return url.origin;
        }))];
        if (endpoints.some(endpoint => !endpoint)) {
            throw new Error('This Video prompt link is invalid. Ask the person sharing it to create a new link.');
        }
        return {
            token,
            endpoints,
            endpoint: endpoints[0],
            mediaOrigin: `http://${new URL(endpoints[0]).host}`,
        };
    }

    function setStatus(message, showConnect = true) {
        statusText.textContent = message;
        statusPanel.hidden = false;
        connectButton.hidden = !showConnect;
        connectButton.disabled = false;
    }

    function mediaUrl(assetId) {
        if (share.room) return socket?.mediaUrl(assetId) || null;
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
        const source = mediaUrl(current.mediaAssetId);
        if (!source) return null;
        return {
            value: {
                id: `shared-${current.mediaAssetId}`,
                version: current.mediaAssetId,
                url: source,
                ...(share.room ? { sharedAssetId: current.mediaAssetId } : {}),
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
            || (current.playback.seek !== undefined && typeof current.playback.seek !== 'boolean')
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
            const source = mediaUrl(assetId);
            if (!source) throw new Error('The shared custom font could not be loaded.');
            const response = await fetch(source, { mode: 'cors', cache: 'no-store' });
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

    function syncViewerPlayback(current, background) {
        const now = Date.now();
        const age = now - current.sentAt;
        const playback = {
            ...current,
            sentAt: age >= 0 && age <= MAX_PLAYBACK_ANCHOR_AGE_MS ? current.sentAt : now,
        };

        // A late pause may arrive after the viewer has played a little past its
        // target. Hold that frame, but honor larger corrections and source changes.
        if (!current.playing && !current.seek && lastPlayback?.background === background) {
            const local = stage.getPlaybackState?.();
            const overrun = local?.currentTime - current.currentTime;
            if (background && local?.playing && lastPlayback.playing
                && overrun > 0 && overrun <= MAX_PAUSE_OVERRUN_SECONDS) {
                playback.currentTime = local.currentTime;
            } else if (!lastPlayback.playing && lastPlayback.requestedTime === current.currentTime) {
                playback.currentTime = lastPlayback.appliedTime;
            }
        }
        stage.syncPlayback(playback);
        lastPlayback = {
            background, playing: current.playing,
            requestedTime: current.currentTime,
            appliedTime: playback.currentTime,
        };
    }

    async function applyState(current) {
        const envelope = validateEnvelope(current);
        if (!envelope) return false;
        if (envelope.stale) return true;
        const generation = ++updateGeneration;
        const payload = envelope.payload;
        const background = payload.background?.url || null;
        const nextVisualKey = JSON.stringify([
            payload.text, payload.settings, payload.effectiveFontSize, background, envelope.fontAssetId,
        ]);
        // Periodic playback anchors carry unchanged text, style and media.
        // Apply those immediately without reloading fonts or touching the stage DOM.
        if (pendingVisualUpdate === null && nextVisualKey === visualKey) {
            syncViewerPlayback(current.playback, background);
            revision = current.revision;
            statusPanel.hidden = true;
            return true;
        }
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
        if (envelope.fontAssetId) payload.settings = { ...payload.settings, fontFamily: envelope.font.family };
        if (!renderer.validate(payload)) return false;
        const update = stage.update(payload);
        pendingVisualUpdate = update;
        // Stage update starts selecting the background before awaiting fonts.
        // Give it the playback anchor now so a delayed font cannot delay pause.
        syncViewerPlayback(current.playback, background);
        let applied;
        try {
            applied = await update;
        } finally {
            if (pendingVisualUpdate === update) pendingVisualUpdate = null;
        }
        if (generation !== updateGeneration || current.revision <= revision) return true;
        if (!applied) return false;
        visualKey = nextVisualKey;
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
        visualKey = null;
        pendingVisualUpdate = null;
        lastPlayback = null;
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

    function showConnectionFailure(message, { ended = false } = {}) {
        clearConnectionWatchdog(activeConnectionInfo);
        const connection = socket;
        socket = null;
        ++connectionAttempt;
        activeConnectionInfo = null;
        connection?.close();
        if (ended) resetViewerForNewLink();
        setStatus(message, !ended);
    }

    function reportConnectionFailure(connection, connectionInfo, reason = 'connection') {
        if (connectionInfo.failurePromise) return connectionInfo.failurePromise;
        if (share?.room) {
            const message = 'Could not connect. Keep the sharing tab open and check that both devices are on the same Wi-Fi.';
            if (socket === connection) showConnectionFailure(message);
            return;
        }
        const diagnostics = window.eclyricsLocalNetworkAccess;
        const messagePromise = typeof diagnostics?.describeConnectionFailure === 'function'
            ? diagnostics.describeConnectionFailure({ phase: connectionInfo.phase, context: 'viewer', reason })
            : Promise.resolve('Could not connect to the computer sharing this prompt. Check that EC Lyrics Share is open and both computers use the same Wi-Fi.');
        connectionInfo.failurePromise = Promise.resolve(messagePromise).then(message => {
            if (socket === connection && activeConnectionInfo === connectionInfo
                && connectionAttempt === connectionInfo.attempt) showConnectionFailure(message);
            return message;
        }).catch(() => {
            if (socket === connection && activeConnectionInfo === connectionInfo
                && connectionAttempt === connectionInfo.attempt) {
                showConnectionFailure('Could not connect to the computer sharing this prompt. Check that EC Lyrics Share is open and both computers use the same Wi-Fi.');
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
        setStatus('Connection lost. Check that the sharing tab is still open, then try again.');
    }

    function tryNextEndpoint(connection, connectionInfo) {
        if (connectionInfo.advancing || socket !== connection) return true;
        if (share.room) return false;
        const nextEndpointIndex = connectionInfo.endpointIndex + 1;
        if (nextEndpointIndex >= share.endpoints.length || Date.now() >= connectionInfo.deadlineAt) return false;
        connectionInfo.advancing = true;
        clearConnectionWatchdog(connectionInfo);
        setStatus('Trying another connection…');
        if (connection.readyState < WebSocket.CLOSING) connection.close();
        openEndpoint(connectionInfo.attempt, nextEndpointIndex, connectionInfo.deadlineAt);
        return true;
    }

    function openEndpoint(attempt, endpointIndex, deadlineAt) {
        const endpoint = share.endpoints?.[endpointIndex];
        const endpointTimeoutMs = share.room ? VIEWER_CONNECT_DEADLINE_MS : endpointIndex === 0
            ? FIRST_ENDPOINT_CONNECT_TIMEOUT_MS
            : FALLBACK_ENDPOINT_CONNECT_TIMEOUT_MS;
        const connectionInfo = {
            attempt,
            endpointIndex,
            endpoint,
            deadlineAt,
            endpointDeadlineAt: Math.min(deadlineAt, Date.now() + endpointTimeoutMs),
            phase: 'connecting',
            failurePromise: null,
            advancing: false,
        };
        activeConnectionInfo = connectionInfo;
        let connection;
        try {
            connection = share.room
                ? window.eclyricsPromptRTC.connectViewer({
                    endpoint: window.eclyricsPromptShareEndpoint,
                    room: share.room,
                    viewerKey: share.viewerKey,
                })
                : new WebSocket(`${endpoint}/viewer/${share.token}/ws`);
        } catch {
            showConnectionFailure('Could not connect to prompt sharing. Try again.');
            return;
        }
        socket = connection;
        startConnectionWatchdog(connection, connectionInfo);
        if (!share.room) {
            const diagnostics = window.eclyricsLocalNetworkAccess;
            const permissionProbe = typeof diagnostics?.queryPermissionState === 'function'
                ? diagnostics.queryPermissionState('local')
                : Promise.resolve('unknown');
            void permissionProbe.then(permissionState => {
                if (permissionState === 'denied' && socket === connection
                    && activeConnectionInfo === connectionInfo && connectionAttempt === attempt
                    && connectionInfo.phase === 'connecting') {
                    statusText.textContent = typeof diagnostics?.deniedMessage === 'function'
                        ? diagnostics.deniedMessage('local')
                        : 'Your browser blocked EC Lyrics from connecting to devices on this Wi-Fi. Allow access in site settings, then retry.';
                }
            });
        }
        connection.addEventListener('open', () => {
            if (socket !== connection) return;
            connectionInfo.phase = 'opened';
            if (share.room) {
                clearConnectionWatchdog(connectionInfo);
                setStatus('Connected. Waiting for the shared prompt…', false);
            } else startConnectionWatchdog(connection, connectionInfo);
        });
        connection.addEventListener('message', event => {
            if (socket !== connection) return;
            let message;
            try { message = JSON.parse(event.data); } catch { return; }
            if (message.type === 'prompt') {
                connectionInfo.phase = 'active';
                clearConnectionWatchdog(connectionInfo);
                if (!share.room) {
                    share.endpoint = endpoint;
                    share.mediaOrigin = `http://${new URL(endpoint).host}`;
                    share.endpoints = [endpoint, ...share.endpoints.filter(candidate => candidate !== endpoint)];
                    window.eclyricsPromptShareMediaOrigin = share.mediaOrigin;
                }
                void applyState(message.current).then(applied => {
                    if (!applied && socket === connection) showConnectionFailure('The shared Video prompt could not be displayed. Ask the person sharing it to create a new link.');
                });
            } else if (message.type === 'full') {
                showConnectionFailure('Two viewers are already connected to this link.');
            } else if (message.type === 'unavailable') {
                showConnectionFailure('This prompt link has ended or the sharing tab was closed.', { ended: Boolean(share.room) });
            } else if (message.type === 'revoked') {
                showConnectionFailure('The person sharing this video ended the link.', { ended: Boolean(share.room) });
            }
        });
        connection.addEventListener('close', () => {
            clearConnectionWatchdog(connectionInfo);
            if (socket !== connection) return;
            if (connectionInfo.phase === 'active') handleActiveDisconnect(connection, connectionInfo);
            else if (!tryNextEndpoint(connection, connectionInfo)) {
                connectionInfo.timedOut = Date.now() >= connectionInfo.deadlineAt;
                void reportConnectionFailure(connection, connectionInfo, connectionInfo.timedOut ? 'timeout' : 'connection');
            }
        });
        connection.addEventListener('error', () => {
            clearConnectionWatchdog(connectionInfo);
            if (socket !== connection || connectionInfo.phase === 'active') return;
            if (!tryNextEndpoint(connection, connectionInfo)) {
                connectionInfo.timedOut = Date.now() >= connectionInfo.deadlineAt;
                void reportConnectionFailure(connection, connectionInfo, connectionInfo.timedOut ? 'timeout' : 'connection');
            }
        });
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
        if (share.room && revision !== -1) {
            const currentShare = share;
            resetViewerForNewLink();
            share = currentShare;
        }
        if (!stage) createStage();
        setStatus(share.room
            ? 'Connecting to the shared prompt…'
            : 'Connecting to the computer sharing this prompt… allow access if your browser asks.');
        connectButton.disabled = true;
        const deadlineAt = Date.now() + VIEWER_CONNECT_DEADLINE_MS;
        openEndpoint(++connectionAttempt, 0, deadlineAt);
    }

    function createStage() {
        stage = renderer.create(document.getElementById('video-prompter-stage'), (message, needsPlay = false) => {
            startButton.hidden = !needsPlay;
            if (!needsPlay) setStatus(message, false);
        }, (url, assetId) => Boolean(share?.room && socket?.mediaUrl(assetId) === url));
    }

    function onHashChange() {
        resetViewerForNewLink();
        connectButton.textContent = 'Connect';
        try {
            share = readShareLink();
            window.eclyricsPromptShareMediaOrigin = share.mediaOrigin;
            createStage();
            if (share.room) connect();
            else setStatus('The Video prompt link changed. Connect to receive the current prompt.');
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
        if (share.room) connect();
    } catch (error) {
        setStatus(error.message, false);
    }
})();
