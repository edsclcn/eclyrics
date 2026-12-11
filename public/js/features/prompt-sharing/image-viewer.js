(() => {
    'use strict';

    const stage = document.getElementById('image-share-stage');
    const content = document.getElementById('image-share-content');
    const statusPanel = document.getElementById('image-share-status-panel');
    const statusText = document.getElementById('image-share-status');
    const connectButton = document.getElementById('image-share-connect');
    const STAGE_WIDTH = 1920;
    const STAGE_HEIGHT = 1080;
    const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
    const MAX_SCROLL_TOP = 10_000_000;
    const FIRST_ENDPOINT_CONNECT_TIMEOUT_MS = 12_000;
    const FALLBACK_ENDPOINT_CONNECT_TIMEOUT_MS = 2_000;
    const VIEWER_CONNECT_DEADLINE_MS = 45_000;
    const MAX_SHARE_ENDPOINTS = 16;
    let share = null;
    let socket = null;
    let connectionAttempt = 0;
    let activeConnectionInfo = null;
    let revision = -1;
    let lastState = null;
    let image = null;
    let imageAssetId = '';
    let scrollTop = 0;
    let speed = 0.5;
    let playing = false;
    let animationFrame = 0;
    let lastFrameTime = 0;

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
                throw new Error('This Image prompt link is invalid.');
            }
            return { room, viewerKey };
        }
        const token = fragment.get('lan') || '';
        const endpointValues = fragment.getAll('endpoint');
        if (!TOKEN_PATTERN.test(token)) throw new Error('This Image prompt link is invalid.');
        if (!endpointValues.length || endpointValues.length > MAX_SHARE_ENDPOINTS) {
            throw new Error('This Image prompt link is invalid. Ask the person sharing it to create a new link.');
        }
        const endpoints = [...new Set(endpointValues.map(value => {
            let url;
            try { url = new URL(value); } catch { return null; }
            if (url.protocol !== 'ws:' || !url.port || url.username || url.password
                || url.pathname !== '/' || url.search || url.hash || !isPrivateIpv4(url.hostname)) return null;
            return url.origin;
        }))];
        if (endpoints.some(endpoint => !endpoint)) {
            throw new Error('This Image prompt link is invalid. Ask the person sharing it to create a new link.');
        }
        return { token, endpoints, endpoint: endpoints[0] };
    }

    function setStatus(message, showConnect = true) {
        statusText.textContent = message;
        statusPanel.hidden = false;
        connectButton.hidden = !showConnect;
        connectButton.disabled = false;
    }

    function fitStage() {
        const scale = Math.min(window.innerWidth / STAGE_WIDTH, window.innerHeight / STAGE_HEIGHT);
        stage.style.transform = `scale(${scale || 1})`;
    }

    function maxScrollTop() {
        return Math.max(0, content.scrollHeight - STAGE_HEIGHT);
    }

    function renderScroll() {
        scrollTop = Math.min(maxScrollTop(), Math.max(0, scrollTop));
        content.style.transform = `translateY(${-scrollTop}px)`;
    }

    function showMessage(message) {
        image = null;
        imageAssetId = '';
        content.replaceChildren();
        const element = document.createElement('div');
        element.className = 'image-prompter-message';
        element.textContent = message;
        content.append(element);
        renderScroll();
    }

    function mediaUrl(assetId) {
        if (share.room) return socket?.mediaUrl(assetId) || null;
        const url = new URL(share.endpoint);
        url.protocol = 'http:';
        url.pathname = `/viewer/${share.token}/media/${assetId}`;
        return url.href;
    }

    function validState(current) {
        return current && current.kind === 'image'
            && TOKEN_PATTERN.test(current.mediaAssetId || '')
            && Number.isSafeInteger(current.revision) && current.revision > revision
            && Number.isInteger(current.currentIndex) && current.currentIndex >= 0 && current.currentIndex <= 4_294_967_295
            && Number.isFinite(current.scrollTop) && current.scrollTop >= 0 && current.scrollTop <= MAX_SCROLL_TOP
            && Number.isFinite(current.speed) && current.speed >= 0.1 && current.speed <= 6.5
            && typeof current.playing === 'boolean'
            && typeof current.blank === 'boolean';
    }

    function applyState(current) {
        if (!validState(current)) return false;
        const previous = lastState;
        const sameImage = !current.blank && previous?.mediaAssetId === current.mediaAssetId
            && !previous.blank && previous.currentIndex === current.currentIndex;
        const samePosition = sameImage && previous.seekVersion === current.seekVersion;
        const maxAnchorAge = 250;
        const sampleAge = Number.isFinite(current.sampledAt) ? Date.now() - current.sampledAt : -1;
        const age = sampleAge >= 0 && sampleAge <= maxAnchorAge ? sampleAge : 0;
        const target = current.scrollTop + (current.playing ? current.speed * age * 0.06 : 0);
        const latePause = !current.playing && samePosition
            && (previous.playing || previous.scrollTop === current.scrollTop)
            && scrollTop > target && scrollTop - target <= previous.speed * maxAnchorAge * 0.06;
        const minorDrift = current.playing && previous?.playing && samePosition
            && Math.abs(scrollTop - target) <= 2;
        if (!latePause && !minorDrift) {
            scrollTop = target;
            lastFrameTime = 0;
        }
        revision = current.revision;
        lastState = current;
        speed = current.speed;
        playing = current.playing;

        if (current.blank) {
            if (!previous?.blank) showMessage('No image in the current block.');
        } else if (imageAssetId !== current.mediaAssetId) {
            imageAssetId = current.mediaAssetId;
            const nextImage = document.createElement('img');
            nextImage.alt = 'Shared image prompt';
            nextImage.draggable = false;
            if (!share.room) nextImage.crossOrigin = 'anonymous';
            nextImage.referrerPolicy = 'no-referrer';
            nextImage.addEventListener('load', () => {
                if (image !== nextImage) return;
                renderScroll();
            }, { once: true });
            nextImage.addEventListener('error', () => {
                if (image !== nextImage) return;
                showMessage('This shared image could not be displayed.');
                showConnectionFailure('The shared image could not load. Ask the person sharing it to check their connection.');
            }, { once: true });
            const source = mediaUrl(current.mediaAssetId);
            if (!source) return false;
            nextImage.src = source;
            image = nextImage;
            content.replaceChildren(nextImage);
            renderScroll();
        } else {
            renderScroll();
        }

        if (playing) startAnimation();
        else stopAnimation();
        statusPanel.hidden = true;
        return true;
    }

    function startAnimation() {
        if (animationFrame) return;
        lastFrameTime = 0;
        animationFrame = requestAnimationFrame(tick);
    }

    function stopAnimation() {
        if (animationFrame) cancelAnimationFrame(animationFrame);
        animationFrame = 0;
        lastFrameTime = 0;
    }

    function tick(timestamp) {
        animationFrame = 0;
        if (!playing) return;
        if (image && !image.complete) {
            lastFrameTime = timestamp;
            animationFrame = requestAnimationFrame(tick);
            return;
        }
        if (lastFrameTime) scrollTop += speed * ((timestamp - lastFrameTime) / (1000 / 60));
        lastFrameTime = timestamp;
        renderScroll();
        if (scrollTop >= maxScrollTop()) {
            playing = false;
            lastFrameTime = 0;
            return;
        }
        animationFrame = requestAnimationFrame(tick);
    }

    function showConnectionFailure(message, { ended = false } = {}) {
        clearConnectionWatchdog(activeConnectionInfo);
        const connection = socket;
        socket = null;
        ++connectionAttempt;
        activeConnectionInfo = null;
        connection?.close();
        if (ended) {
            playing = false;
            stopAnimation();
            showMessage('');
        }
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
                share.endpoint = endpoint;
                if (applyState(message.current)) {
                    connectionInfo.phase = 'active';
                    clearConnectionWatchdog(connectionInfo);
                    if (!share.room) share.endpoints = [endpoint, ...share.endpoints.filter(candidate => candidate !== endpoint)];
                    return;
                }
                showConnectionFailure('The shared image could not be displayed. Ask the person sharing it to create a new link.');
            } else if (message.type === 'full') {
                showConnectionFailure('Two viewers are already connected to this link.');
            } else if (message.type === 'unavailable') {
                showConnectionFailure('This prompt link has ended or the sharing tab was closed.', { ended: Boolean(share.room) });
            } else if (message.type === 'revoked') {
                showConnectionFailure('The person sharing this image ended the link.', { ended: Boolean(share.room) });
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
            } catch (error) {
                setStatus(error.message, false);
                return;
            }
        }
        setStatus(share.room
            ? 'Connecting to the shared prompt…'
            : 'Connecting to the computer sharing this prompt… allow access if your browser asks.');
        connectButton.disabled = true;
        if (share.room) {
            // A new peer connection transfers the current image under a new Blob URL.
            stopAnimation();
            revision = -1;
            lastState = null;
            imageAssetId = '';
        }
        const deadlineAt = Date.now() + VIEWER_CONNECT_DEADLINE_MS;
        openEndpoint(++connectionAttempt, 0, deadlineAt);
    }

    function onHashChange() {
        const previous = socket;
        clearConnectionWatchdog(activeConnectionInfo);
        socket = null;
        ++connectionAttempt;
        activeConnectionInfo = null;
        previous?.close();
        stopAnimation();
        revision = -1;
        lastState = null;
        image?.removeAttribute?.('src');
        image = null;
        imageAssetId = '';
        scrollTop = 0;
        speed = 0.5;
        playing = false;
        content.replaceChildren();
        renderScroll();
        connectButton.textContent = 'Connect';

        try {
            share = readShareLink();
            if (share.room) connect();
            else setStatus('The Image prompt link changed. Connect to receive the current prompt.');
        } catch (error) {
            share = null;
            setStatus(error.message, false);
        }
    }

    connectButton.addEventListener('click', connect);
    window.addEventListener('hashchange', onHashChange);
    window.addEventListener('resize', fitStage);
    window.addEventListener('pagehide', () => {
        clearConnectionWatchdog(activeConnectionInfo);
        ++connectionAttempt;
        activeConnectionInfo = null;
        stopAnimation();
        socket?.close();
        socket = null;
    }, { once: true });
    fitStage();
    try {
        share = readShareLink();
        if (share.room) connect();
    } catch (error) {
        setStatus(error.message, false);
    }
})();
