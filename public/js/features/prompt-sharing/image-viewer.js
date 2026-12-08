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
    const VIEWER_CONNECT_TIMEOUT_MS = 15_000;
    let share = null;
    let socket = null;
    let connectionAttempt = 0;
    let activeConnectionInfo = null;
    let revision = -1;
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
        if (!TOKEN_PATTERN.test(token)) throw new Error('This Image prompt link is invalid.');

        let url;
        try {
            url = new URL(endpoint);
        } catch {
            throw new Error('This Image prompt link has an invalid helper address.');
        }
        if (url.protocol !== 'ws:' || !url.port || url.username || url.password
            || url.pathname !== '/' || url.search || url.hash || !isPrivateIpv4(url.hostname)) {
            throw new Error('This link must point to a private IPv4 helper address.');
        }
        return { token, endpoint: url.origin };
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
        revision = current.revision;
        speed = current.speed;
        scrollTop = current.scrollTop;
        playing = current.playing;

        if (current.blank) {
            showMessage('No image in the current block.');
        } else if (imageAssetId !== current.mediaAssetId) {
            imageAssetId = current.mediaAssetId;
            const nextImage = document.createElement('img');
            nextImage.alt = 'Shared image prompt';
            nextImage.draggable = false;
            nextImage.crossOrigin = 'anonymous';
            nextImage.referrerPolicy = 'no-referrer';
            nextImage.addEventListener('load', () => {
                if (image !== nextImage) return;
                renderScroll();
            }, { once: true });
            nextImage.addEventListener('error', () => {
                if (image !== nextImage) return;
                showMessage('This shared image could not be displayed.');
                showConnectionFailure('The shared image could not load. Check the browser’s local-network permission, then reconnect.');
            }, { once: true });
            nextImage.src = mediaUrl(current.mediaAssetId);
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
        setStatus('Disconnected from the helper. Reconnect to receive the current Image prompt.');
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
            if (message.type === 'prompt' && applyState(message.current)) {
                connectionInfo.phase = 'active';
                clearConnectionWatchdog(connectionInfo);
                return;
            }
            if (message.type === 'prompt') {
                showConnectionFailure('The helper sent an invalid Image prompt state.');
            } else if (message.type === 'full') {
                showConnectionFailure('Two viewers are already connected to this share.');
            } else if (message.type === 'unavailable') {
                showConnectionFailure('This share link has been revoked or the helper has stopped.');
            } else if (message.type === 'revoked') {
                showConnectionFailure('The controller revoked this Image prompt link.');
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

    function onHashChange() {
        const previous = socket;
        clearConnectionWatchdog(activeConnectionInfo);
        socket = null;
        ++connectionAttempt;
        activeConnectionInfo = null;
        previous?.close();
        stopAnimation();
        revision = -1;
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
            setStatus('The Image prompt link changed. Connect to receive the current prompt.');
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
    } catch (error) {
        setStatus(error.message, false);
    }
})();
