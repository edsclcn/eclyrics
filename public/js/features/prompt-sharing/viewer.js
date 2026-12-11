(function () {
    const MAX_PROMPT_HTML_LENGTH = 100_000;
    const STAGE_WIDTH = 1_920;
    const STAGE_HEIGHT = 1_080;
    const FIRST_ENDPOINT_CONNECT_TIMEOUT_MS = 12_000;
    const FALLBACK_ENDPOINT_CONNECT_TIMEOUT_MS = 2_000;
    const VIEWER_CONNECT_DEADLINE_MS = 45_000;
    const MAX_SHARE_ENDPOINTS = 16;
    const VALID_COLOR_CLASSES = new Set(['r', 'g', 'b', 'y', 'v', 'f', 'z', 'n', 'i', 'u', 'lyricTitle']);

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

            if (tryNextEndpoint(connection, connectionInfo)) return;
            connectionInfo.timedOut = true;
            void reportConnectionFailure(connection, connectionInfo, 'timeout');
            if (connection.readyState < WebSocket.CLOSING) connection.close();
        }, Math.max(0, Math.min(connectionInfo.endpointDeadlineAt, connectionInfo.deadlineAt) - Date.now()));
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
            stopViewer('The shared prompt could not be displayed. Ask the person sharing it to create a new link.');
            return;
        }
        const previous = renderState?.current;
        const samePrompt = previous?.currentIndex === current.currentIndex && previous.html === current.html;
        if (!previous) document.title = 'Shared Text Prompt';
        if (previous?.html !== current.html) content.innerHTML = cleanMarkup(current.html);
        if (previous?.fs !== current.fs) content.style.fontSize = `${current.fs}px`;
        if (previous?.cw !== current.cw) content.style.width = `${current.cw}px`;
        if (previous?.ls !== current.ls) content.style.letterSpacing = current.ls;
        if (previous?.lh !== current.lh) content.style.lineHeight = current.lh;
        if (previous?.theme !== current.theme) {
            stage.classList.toggle('lyricsPrompter', current.theme === 'lyrics');
            stage.classList.toggle('blackwhite', current.theme === 'bw');
        }

        const maxAnchorAge = 250;
        const sampleAge = Number.isFinite(current.sampledAt) ? Date.now() - current.sampledAt : -1;
        const age = sampleAge >= 0 && sampleAge <= maxAnchorAge ? sampleAge : 0;
        const minTop = -Math.max(content.scrollHeight, STAGE_HEIGHT);
        let top = Math.max(minTop, current.top - (current.playing ? current.speed * age * 0.06 : 0));
        const renderedTop = Number.parseFloat(content.style.top);
        const sameLayout = samePrompt && previous.fs === current.fs && previous.cw === current.cw
            && previous.ls === current.ls && previous.lh === current.lh && previous.theme === current.theme;
        const samePosition = sameLayout && previous.seekVersion === current.seekVersion;
        const minorDrift = current.playing && previous?.playing && samePosition
            && previous.speed === current.speed && Math.abs(renderedTop - top) <= 2;
        // A pause can arrive after the viewer has passed the host's last position.
        const latePause = !current.playing && samePosition && (previous.playing || previous.top === current.top)
            && renderedTop < top && top - renderedTop <= previous.speed * maxAnchorAge * 0.06;
        if (minorDrift || latePause) top = Math.max(minTop, renderedTop);
        renderState = { current, baseTop: top, receivedAt: performance.now(), minTop };
        content.style.top = `${top}px`;
        hideStatus();

        if (!current.playing) stopAnimation();
        else if (!animationFrame) animationFrame = requestAnimationFrame(tickScroll);
    }

    function tickScroll(now) {
        if (!renderState?.current.playing) {
            animationFrame = 0;
            return;
        }
        const elapsed = Math.max(0, now - renderState.receivedAt);
        const maxTop = renderState.minTop;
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
        if (shareLink?.room) {
            const message = 'Could not connect. Keep the sharing tab open and check that both devices are on the same Wi-Fi.';
            connectionFailed(connection, message);
            return;
        }
        const diagnostics = window.eclyricsLocalNetworkAccess;
        const messagePromise = typeof diagnostics?.describeConnectionFailure === 'function'
            ? diagnostics.describeConnectionFailure({ phase: connectionInfo.phase, context: 'viewer', reason })
            : Promise.resolve('Could not connect to the computer sharing this prompt. Check that EC Lyrics Share is open and both computers use the same Wi-Fi.');
        connectionInfo.failurePromise = Promise.resolve(messagePromise).then(message => {
            if (activeConnectionInfo === connectionInfo && connectionAttempt === connectionInfo.attempt) {
                connectionFailed(connection, message);
            }
            return message;
        }).catch(() => {
            if (activeConnectionInfo === connectionInfo && connectionAttempt === connectionInfo.attempt) {
                connectionFailed(connection, 'Could not connect to the computer sharing this prompt. Check that EC Lyrics Share is open and both computers use the same Wi-Fi.');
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
        if (params.has('room') || params.has('key')) {
            const room = params.get('room') || '';
            const viewerKey = params.get('key') || '';
            if (params.getAll('room').length !== 1 || params.getAll('key').length !== 1
                || !/^[0-9a-f]{64}$/.test(room) || !/^[0-9a-f]{64}$/.test(viewerKey)) {
                throw new Error('This Text prompt link is invalid.');
            }
            return { room, viewerKey };
        }
        const token = params.get('lan') || '';
        if (!/^[0-9a-f]{64}$/.test(token)) throw new Error('This prompt link is invalid.');
        const endpointValues = params.getAll('endpoint');
        if (!endpointValues.length || endpointValues.length > MAX_SHARE_ENDPOINTS) {
            throw new Error('This prompt link is invalid. Ask the person sharing it to create a new link.');
        }
        const endpoints = [...new Set(endpointValues.map(privateWebSocketEndpoint))];
        if (endpoints.some(endpoint => !endpoint)) {
            throw new Error('This prompt link is invalid. Ask the person sharing it to create a new link.');
        }
        return { token, endpoints };
    }

    function tryNextEndpoint(connection, connectionInfo) {
        if (connectionInfo.advancing || socket !== connection) return true;
        if (shareLink.room) return false;
        const nextEndpointIndex = connectionInfo.endpointIndex + 1;
        if (nextEndpointIndex >= shareLink.endpoints.length || Date.now() >= connectionInfo.deadlineAt) return false;
        connectionInfo.advancing = true;
        clearConnectionWatchdog(connectionInfo);
        connecting = true;
        setStatus('Trying another connection…');
        if (connection.readyState < WebSocket.CLOSING) connection.close();
        openEndpoint(connectionInfo.attempt, nextEndpointIndex, connectionInfo.deadlineAt);
        return true;
    }

    function openEndpoint(attempt, endpointIndex, deadlineAt) {
        const endpoint = shareLink.endpoints?.[endpointIndex];
        const endpointTimeoutMs = shareLink.room ? VIEWER_CONNECT_DEADLINE_MS : endpointIndex === 0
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
            connection = shareLink.room
                ? window.eclyricsPromptRTC.connectViewer({
                    endpoint: window.eclyricsPromptShareEndpoint,
                    room: shareLink.room,
                    viewerKey: shareLink.viewerKey,
                })
                : new WebSocket(`${endpoint}/viewer/${encodeURIComponent(shareLink.token)}/ws`);
        } catch {
            showRetry('Could not connect to prompt sharing. Try again.');
            return;
        }
        socket = connection;
        startConnectionWatchdog(connection, connectionInfo);
        if (!shareLink.room) {
            const diagnostics = window.eclyricsLocalNetworkAccess;
            const permissionProbe = typeof diagnostics?.queryPermissionState === 'function'
                ? diagnostics.queryPermissionState('local')
                : Promise.resolve('unknown');
            void permissionProbe.then(permissionState => {
                if (permissionState === 'denied' && activeConnectionInfo === connectionInfo
                    && connectionAttempt === attempt && connectionInfo.phase === 'connecting') {
                    statusMessageEl.textContent = typeof diagnostics?.deniedMessage === 'function'
                        ? diagnostics.deniedMessage('local')
                        : 'Your browser blocked EC Lyrics from connecting to devices on this Wi-Fi. Allow access in site settings, then retry.';
                }
            });
        }
        connection.addEventListener('open', () => {
            if (socket !== connection) return;
            connectionInfo.phase = 'opened';
            if (shareLink.room) clearConnectionWatchdog(connectionInfo);
            else startConnectionWatchdog(connection, connectionInfo);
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
                if (!shareLink.room) shareLink.endpoints = [endpoint, ...shareLink.endpoints.filter(candidate => candidate !== endpoint)];
                applyRenderState(message.current);
            } else if (message.type === 'revoked') {
                stopViewer('This prompt link was revoked.');
            } else if (message.type === 'full') {
                if (shareLink.room) connectionFailed(connection, 'This prompt already has two viewers. Try again when a viewer leaves.');
                else stopViewer('This prompt already has two viewers.');
            } else if (message.type === 'unavailable') {
                stopViewer('This prompt link has ended or the sharing tab was closed.');
            }
        });
        connection.addEventListener('close', () => {
            clearConnectionWatchdog(connectionInfo);
            if (socket !== connection) return;
            if (connectionInfo.phase === 'active') {
                connectionFailed(connection, 'Connection lost. Check that the sharing tab is still open, then try again.');
            } else if (!tryNextEndpoint(connection, connectionInfo)) {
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
        const deadlineAt = Date.now() + VIEWER_CONNECT_DEADLINE_MS;
        connectButton.disabled = true;
        connectButton.textContent = 'Connecting…';
        setStatus(shareLink.room
            ? 'Connecting to the shared prompt…'
            : 'Connecting to the computer sharing this prompt… allow access if your browser asks.');
        openEndpoint(++connectionAttempt, 0, deadlineAt);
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
            if (shareLink.room) connect();
            else setStatus('The prompt link changed. Click Connect to prompt to receive the current lyrics.');
        } catch (error) {
            shareLink = null;
            connectButton.hidden = true;
            setStatus(error.message);
        }
    }

    window.addEventListener('hashchange', onHashChange);
    connectButton.addEventListener('click', connect);
    const initialParams = new URLSearchParams(window.location.hash.slice(1));
    if (initialParams.has('room') || initialParams.has('key')) connect();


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
