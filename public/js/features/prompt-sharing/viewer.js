(function () {
    const MAX_PROMPT_HTML_LENGTH = 100_000;
    const STAGE_WIDTH = 1_920;
    const STAGE_HEIGHT = 1_080;
    const VIEWER_CONNECT_TIMEOUT_MS = 15_000;
    const VALID_COLOR_CLASSES = new Set(['r', 'g', 'b', 'y', 'v', 'f', 'z', 'n', 'i', 'u']);

    const statusEl = document.getElementById('share-prompt-status');
    const statusMessageEl = document.getElementById('share-prompt-status-message');
    const connectButton = document.getElementById('share-prompt-connect');
    const stage = document.getElementById('bgPrompter');
    const content = document.getElementById('prompter-content');
    let shareLink = null;
    let socket = null;
    let connectionAttempt = 0;
    let activeConnectionInfo = null;
    let animationFrame = 0;
    let renderState = null;
    let terminal = false;
    let connecting = false;

    function clearConnectionWatchdog(connectionInfo) {
        if (!connectionInfo || connectionInfo.watchdogTimer == null) return;
        window.clearTimeout(connectionInfo.watchdogTimer);
        connectionInfo.watchdogTimer = null;
    }

    function startConnectionWatchdog(connection, connectionInfo) {
        clearConnectionWatchdog(connectionInfo);
        connectionInfo.watchdogTimer = window.setTimeout(() => {
            connectionInfo.watchdogTimer = null;
            if (terminal || socket !== connection || activeConnectionInfo !== connectionInfo
                || connectionAttempt !== connectionInfo.attempt || connectionInfo.phase === 'active') return;

            connectionInfo.timedOut = true;
            showRetry('Connection timed out. Checking local-network access…');
            void reportConnectionFailure(connection, connectionInfo, 'timeout');
            if (connection.readyState < WebSocket.CLOSING) connection.close();
        }, VIEWER_CONNECT_TIMEOUT_MS);
    }

    function setStatus(message) {
        if (!statusEl) return;
        statusMessageEl.textContent = message;
        statusEl.hidden = false;
    }

    function hideStatus() {
        if (statusEl) statusEl.hidden = true;
    }

    function showRetry(message) {
        connecting = false;
        setStatus(message);
        connectButton.textContent = 'Retry connection';
        connectButton.disabled = false;
        connectButton.hidden = false;
    }

    function cleanMarkup(markup) {
        if (typeof markup !== 'string' || markup.length > MAX_PROMPT_HTML_LENGTH) return '';
        const parsed = new DOMParser().parseFromString(`<body>${markup}</body>`, 'text/html');
        const output = document.createElement('div');

        function appendSafeChildren(source, target) {
            for (const node of [...source.childNodes]) {
                if (node.nodeType === Node.TEXT_NODE) {
                    target.append(document.createTextNode(node.textContent || ''));
                    continue;
                }
                if (node.nodeType !== Node.ELEMENT_NODE) continue;
                const tag = node.tagName.toUpperCase();
                if (['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'SVG', 'MATH'].includes(tag)) continue;
                if (!['SPAN', 'EM', 'BR'].includes(tag)) {
                    appendSafeChildren(node, target);
                    continue;
                }

                const safeNode = document.createElement(tag.toLowerCase());
                if (tag === 'SPAN') {
                    const classes = [...node.classList].filter((name) => VALID_COLOR_CLASSES.has(name));
                    if (classes.length) safeNode.className = classes.join(' ');
                    const sourceLine = node.getAttribute('data-prompter-source-line');
                    if (sourceLine && /^\d{1,6}$/.test(sourceLine)) {
                        safeNode.setAttribute('data-prompter-source-line', sourceLine);
                    }
                }
                if (tag !== 'BR') appendSafeChildren(node, safeNode);
                target.append(safeNode);
            }
        }

        appendSafeChildren(parsed.body, output);
        return output.innerHTML;
    }

    function validState(current) {
        return current &&
            typeof current.html === 'string' && current.html.length <= MAX_PROMPT_HTML_LENGTH &&
            Number.isInteger(current.currentIndex) && current.currentIndex >= 0 && current.currentIndex <= 4_294_967_295 &&
            Number.isFinite(current.top) && current.top >= -100_000 && current.top <= 2_000 &&
            Number.isFinite(current.fs) && current.fs >= 8 && current.fs <= 500 &&
            Number.isFinite(current.cw) && current.cw >= 100 && current.cw <= STAGE_WIDTH &&
            typeof current.ls === 'string' && current.ls.length <= 32 && /^(?:normal|-?\d+(?:\.\d+)?px)$/.test(current.ls) &&
            typeof current.lh === 'string' && current.lh.length <= 32 && /^\d+(?:\.\d+)?(?:px|em|%)$/.test(current.lh) &&
            Number.isFinite(current.speed) && current.speed >= 0.1 && current.speed <= 6.5 &&
            typeof current.playing === 'boolean' &&
            (current.theme === 'lyrics' || current.theme === 'bw');
    }

    function stopAnimation() {
        if (animationFrame) cancelAnimationFrame(animationFrame);
        animationFrame = 0;
    }

    function applyRenderState(current) {
        if (!validState(current)) {
            stopViewer('The helper sent invalid prompt state. Ask the controller to reopen sharing.');
            return;
        }
        document.title = 'Shared Text Prompt';
        content.innerHTML = cleanMarkup(current.html);
        content.style.fontSize = `${current.fs}px`;
        content.style.width = `${current.cw}px`;
        content.style.letterSpacing = current.ls;
        content.style.lineHeight = current.lh;
        stage.classList.toggle('lyricsPrompter', current.theme === 'lyrics');
        stage.classList.toggle('blackwhite', current.theme === 'bw');
        renderState = {
            current,
            baseTop: current.top,
            receivedAt: performance.now(),
        };
        content.style.top = `${current.top}px`;
        hideStatus();

        stopAnimation();
        if (current.playing) animationFrame = requestAnimationFrame(tickScroll);
    }

    function tickScroll(now) {
        if (!renderState?.current.playing) {
            animationFrame = 0;
            return;
        }
        const elapsed = Math.max(0, now - renderState.receivedAt);
        const maxTop = -Math.max(content.scrollHeight, STAGE_HEIGHT);
        const nextTop = Math.max(maxTop, renderState.baseTop - renderState.current.speed * elapsed * 0.06);
        content.style.top = `${nextTop}px`;
        if (nextTop <= maxTop) {
            animationFrame = 0;
            return;
        }
        animationFrame = requestAnimationFrame(tickScroll);
    }

    function stopViewer(message) {
        if (terminal) return;
        terminal = true;
        connecting = false;
        clearConnectionWatchdog(activeConnectionInfo);
        setStatus(message);
        connectButton.hidden = true;
        stopAnimation();
        renderState = null;
        content.replaceChildren();
        const connection = socket;
        socket = null;
        if (connection && connection.readyState < WebSocket.CLOSING) connection.close();
    }

    function connectionFailed(connection, message) {
        if (terminal || socket !== connection) return;
        clearConnectionWatchdog(activeConnectionInfo);
        socket = null;
        activeConnectionInfo = null;
        connecting = false;
        stopAnimation();
        renderState = null;
        content.replaceChildren();
        showRetry(message);
        if (connection.readyState < WebSocket.CLOSING) connection.close();
    }

    function reportConnectionFailure(connection, connectionInfo, reason = 'connection') {
        if (connectionInfo.failurePromise) return connectionInfo.failurePromise;
        const diagnostics = window.eclyricsLocalNetworkAccess;
        const messagePromise = typeof diagnostics?.describeConnectionFailure === 'function'
            ? diagnostics.describeConnectionFailure({ phase: connectionInfo.phase, context: 'viewer', reason })
            : Promise.resolve('Could not connect to the controller PC. Check the helper, same Wi-Fi, and firewall.');
        connectionInfo.failurePromise = Promise.resolve(messagePromise).then(message => {
            if (activeConnectionInfo === connectionInfo && connectionAttempt === connectionInfo.attempt) {
                connectionFailed(connection, message);
            }
            return message;
        }).catch(() => {
            if (activeConnectionInfo === connectionInfo && connectionAttempt === connectionInfo.attempt) {
                connectionFailed(connection, 'Could not confirm local-network permission. Check the helper PC, same Wi-Fi, and firewall.');
            }
        });
        return connectionInfo.failurePromise;
    }

    function privateWebSocketEndpoint(value) {
        let url;
        try {
            url = new URL(value);
        } catch {
            return null;
        }
        if (url.protocol !== 'ws:' || !url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
            return null;
        }
        const octets = url.hostname.split('.').map(Number);
        const isPrivateIpv4 = octets.length === 4
            && octets.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)
            && (octets[0] === 10
                || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
                || (octets[0] === 192 && octets[1] === 168));
        return isPrivateIpv4 ? `${url.protocol}//${url.host}` : null;
    }

    function readShareLink() {
        const params = new URLSearchParams(window.location.hash.slice(1));
        const token = params.get('lan') || '';
        if (!/^[0-9a-f]{64}$/.test(token)) throw new Error('This prompt link is invalid.');
        const endpoint = privateWebSocketEndpoint(params.get('endpoint') || '');
        if (!endpoint) throw new Error('This prompt link has an invalid helper address. Ask the controller to create a new link.');
        return { token, endpoint };
    }

    function connect() {
        if (terminal || connecting || (socket && socket.readyState < WebSocket.CLOSING)) return;
        if (!shareLink) {
            try {
                shareLink = readShareLink();
            } catch (error) {
                setStatus(error.message);
                connectButton.hidden = true;
                return;
            }
        }

        connecting = true;
        connectButton.disabled = true;
        connectButton.textContent = 'Connecting…';
        setStatus('Connecting to the controller PC… allow the browser local-network prompt if it appears.');
        const attempt = ++connectionAttempt;
        const connectionInfo = { attempt, phase: 'connecting', failurePromise: null };
        activeConnectionInfo = connectionInfo;
        const diagnostics = window.eclyricsLocalNetworkAccess;
        const permissionProbe = typeof diagnostics?.queryPermissionState === 'function'
            ? diagnostics.queryPermissionState()
            : Promise.resolve('unknown');
        const connection = new WebSocket(`${shareLink.endpoint}/viewer/${encodeURIComponent(shareLink.token)}/ws`);
        socket = connection;
        startConnectionWatchdog(connection, connectionInfo);
        void permissionProbe.then(permissionState => {
            if (permissionState === 'denied' && activeConnectionInfo === connectionInfo
                && connectionAttempt === attempt && connectionInfo.phase === 'connecting') {
                statusMessageEl.textContent = typeof diagnostics?.deniedMessage === 'function'
                    ? diagnostics.deniedMessage()
                    : 'Local network access is denied. Allow it in this page’s Site settings, then reload and reconnect.';
            }
        });
        connection.addEventListener('open', () => {
            if (socket !== connection) return;
            connectionInfo.phase = 'opened';
            startConnectionWatchdog(connection, connectionInfo);
            connectButton.hidden = true;
            setStatus('Connected. Waiting for the shared prompt…');
        });
        connection.addEventListener('message', (event) => {
            if (socket !== connection) return;
            let message;
            try {
                message = JSON.parse(event.data);
            } catch {
                return;
            }
            if (message.type === 'prompt') {
                connecting = false;
                connectionInfo.phase = 'active';
                clearConnectionWatchdog(connectionInfo);
                applyRenderState(message.current);
            } else if (message.type === 'revoked') {
                stopViewer('This prompt link was revoked.');
            } else if (message.type === 'full') {
                stopViewer('This prompt already has two viewers.');
            } else if (message.type === 'unavailable') {
                stopViewer('This prompt link is unavailable or the helper restarted.');
            }
        });
        connection.addEventListener('close', () => {
            clearConnectionWatchdog(connectionInfo);
            if (socket !== connection) return;
            if (connectionInfo.phase === 'active') {
                connectionFailed(connection, 'Disconnected from the controller PC. Check the same Wi-Fi and retry.');
            } else {
                void reportConnectionFailure(connection, connectionInfo);
            }
        });
        connection.addEventListener('error', () => {
            clearConnectionWatchdog(connectionInfo);
            if (socket !== connection) return;
            if (connectionInfo.phase !== 'active') void reportConnectionFailure(connection, connectionInfo);
        });
    }

    function onHashChange() {
        const previous = socket;
        clearConnectionWatchdog(activeConnectionInfo);
        socket = null;
        ++connectionAttempt;
        activeConnectionInfo = null;
        previous?.close();
        connecting = false;
        terminal = false;
        stopAnimation();
        renderState = null;
        content.replaceChildren();
        content.style.removeProperty('fontSize');
        content.style.removeProperty('width');
        content.style.removeProperty('letterSpacing');
        content.style.removeProperty('lineHeight');
        content.style.top = '0px';
        stage.classList.remove('lyricsPrompter', 'blackwhite');
        connectButton.disabled = false;
        connectButton.textContent = 'Connect to prompt';

        try {
            shareLink = readShareLink();
            connectButton.hidden = false;
            setStatus('The prompt link changed. Click Connect to prompt to receive the current lyrics.');
        } catch (error) {
            shareLink = null;
            connectButton.hidden = true;
            setStatus(error.message);
        }
    }

    window.addEventListener('hashchange', onHashChange);
    connectButton.addEventListener('click', connect);

    window.addEventListener('pagehide', () => {
        terminal = true;
        clearConnectionWatchdog(activeConnectionInfo);
        ++connectionAttempt;
        activeConnectionInfo = null;
        stopAnimation();
        socket?.close();
        socket = null;
    }, { once: true });
})();
