(function () {
    if (window.__TAURI_INTERNALS__) {
        document.getElementById('share-text-prompt-btn')?.remove();
        document.getElementById('share-text-prompt-dialog')?.remove();
        return;
    }

    const MAX_PROMPT_HTML_LENGTH = 100_000;
    const MAX_MEDIA_ASSET_LENGTH = 64 * 1024 * 1024;
    const MAX_FONT_ASSET_LENGTH = 10 * 1024 * 1024;
    const MEDIA_CHUNK_LENGTH = 128 * 1024;
    const MAX_SOCKET_BUFFERED_AMOUNT = 512 * 1024;
    const VIEWER_LIMIT = 2;
    const CONTROLLER_CONNECT_TIMEOUT_MS = 15_000;
    const EMPTY_PROMPT_STATE = {
        html: '',
        currentIndex: 0,
        top: 0,
        fs: 138,
        cw: 1444,
        ls: 'normal',
        lh: '1.2em',
        speed: 0.5,
        playing: false,
        theme: 'lyrics',
    };

    const elements = {
        open: document.getElementById('share-text-prompt-btn'),
        dialog: document.getElementById('share-text-prompt-dialog'),
        close: document.getElementById('share-text-prompt-close'),
        backdrop: document.getElementById('share-text-prompt-backdrop'),
        address: document.getElementById('share-text-prompt-address'),
        credential: document.getElementById('share-text-prompt-credential'),
        connect: document.getElementById('share-text-prompt-connect'),
        create: document.getElementById('share-text-prompt-create'),
        copy: document.getElementById('share-text-prompt-copy'),
        revoke: document.getElementById('share-text-prompt-revoke'),
        link: document.getElementById('share-text-prompt-link'),
        status: document.getElementById('share-text-prompt-status'),
    };

    const state = {
        user: null,
        latest: null,
        desired: null,
        lastSent: null,
        socket: null,
        connectionInfo: null,
        connected: false,
        hostAddress: '',
        wsEndpoint: '',
        shareToken: '',
        ownerUid: null,
        createPending: false,
        publishTimer: 0,
        activeKind: 'text',
        pendingUploads: new Map(),
        createWaiter: null,
    };

    function setStatus(message, isError = false) {
        if (!elements.status) return;
        elements.status.textContent = message;
        elements.status.setAttribute('aria-live', isError ? 'assertive' : 'polite');
        elements.status.classList.toggle('is-error', isError);
    }

    function clearControllerWatchdog(connectionInfo) {
        if (!connectionInfo?.watchdogTimer) return;
        window.clearTimeout(connectionInfo.watchdogTimer);
        connectionInfo.watchdogTimer = 0;
    }

    function boundedNumber(value, fallback, min, max) {
        const number = Number(value);
        return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
    }

    function boundedCssValue(value, pattern, fallback) {
        if (typeof value !== 'string' || value.length > 32 || !pattern.test(value)) return fallback;
        return value;
    }

    function normalizePromptState(sync, html) {
        if (!sync || typeof html !== 'string' || html.length > MAX_PROMPT_HTML_LENGTH) return null;
        if (sync.theme !== 'lyrics' && sync.theme !== 'bw') return null;

        return {
            html,
            currentIndex: Number.isInteger(sync.currentIndex) && sync.currentIndex >= 0 && sync.currentIndex <= 4_294_967_295
                ? sync.currentIndex
                : 0,
            top: boundedNumber(sync.top, 0, -100_000, 2_000),
            fs: boundedNumber(sync.fs, 138, 8, 500),
            cw: boundedNumber(sync.cw, 1444, 100, 1_920),
            ls: boundedCssValue(sync.ls, /^(?:normal|-?\d+(?:\.\d+)?px)$/, 'normal'),
            lh: boundedCssValue(sync.lh, /^\d+(?:\.\d+)?(?:px|em|%)$/, '1.2em'),
            speed: boundedNumber(sync.speed, 0.5, 0.1, 6.5),
            playing: sync.playing === true,
            theme: sync.theme,
        };
    }

    function stateChanged(previous, next) {
        if (!previous) return true;
        const discreteFields = ['html', 'currentIndex', 'fs', 'cw', 'ls', 'lh', 'speed', 'playing', 'theme'];
        if (discreteFields.some((field) => previous[field] !== next[field])) return true;
        return !next.playing && previous.top !== next.top;
    }

    function parsePrivateAddress(value) {
        const input = value.trim();
        if (!input) throw new Error('Enter the helper’s private address and port.');

        let parsed;
        try {
            parsed = new URL(`http://${input}`);
        } catch {
            throw new Error('Enter an address such as 192.168.1.50:8765.');
        }
        if (!parsed.port || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
            throw new Error('Enter only an address and port, such as 192.168.1.50:8765.');
        }
        const octets = parsed.hostname.split('.').map(Number);
        const isPrivateIpv4 = octets.length === 4
            && octets.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)
            && (octets[0] === 10
                || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
                || (octets[0] === 192 && octets[1] === 168));
        if (!isPrivateIpv4) throw new Error('Use the helper PC’s private IPv4 address on the same Wi-Fi.');

        return parsed.host;
    }

    function validCredential(value) {
        return /^[0-9a-f]{64}$/.test(value);
    }

    function isCurrentController() {
        return Boolean(state.user?.uid && state.ownerUid === state.user.uid);
    }

    function socketIsOpen() {
        return state.socket?.readyState === WebSocket.OPEN;
    }

    function sendMessage(message) {
        if (!socketIsOpen()) return false;
        return sendMessageOn(state.socket, message);
    }

    function sendMessageOn(connection, message) {
        if (connection?.readyState !== WebSocket.OPEN) return false;
        try {
            connection.send(JSON.stringify(message));
            return true;
        } catch {
            return false;
        }
    }

    function waitForUploadMessage(uploadId, type, timeoutMs = 30_000) {
        const pending = state.pendingUploads.get(uploadId);
        if (!pending) return Promise.reject(new Error('The media upload is no longer active.'));
        return new Promise((resolve, reject) => {
            const timer = window.setTimeout(() => {
                delete pending.waiters[type];
                reject(new Error('The helper did not respond to the media upload.'));
            }, timeoutMs);
            pending.waiters[type] = {
                resolve(message) { window.clearTimeout(timer); resolve(message); },
                reject(error) { window.clearTimeout(timer); reject(error); },
            };
        });
    }

    function settleUploadResponse(message) {
        const pending = state.pendingUploads.get(message.uploadId);
        if (!pending) return false;
        if (message.type === 'error') {
            const error = new Error(typeof message.message === 'string' ? message.message : 'The helper rejected the media upload.');
            Object.values(pending.waiters).forEach(waiter => waiter.reject(error));
            pending.waiters = {};
            return true;
        }
        const waiter = pending.waiters[message.type];
        if (!waiter) return false;
        delete pending.waiters[message.type];
        waiter.resolve(message);
        return true;
    }

    function rejectPendingUploads(message) {
        const error = new Error(message);
        state.pendingUploads.forEach(pending => {
            Object.values(pending.waiters).forEach(waiter => waiter.reject(error));
            pending.waiters = {};
        });
    }

    function randomUploadId() {
        const bytes = new Uint8Array(32);
        window.crypto.getRandomValues(bytes);
        return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    }

    async function waitForSocketBuffer(connection) {
        while (connection === state.socket && connection.readyState === WebSocket.OPEN
            && connection.bufferedAmount > MAX_SOCKET_BUFFERED_AMOUNT) {
            await new Promise(resolve => window.setTimeout(resolve, 8));
        }
        if (connection !== state.socket || connection.readyState !== WebSocket.OPEN) {
            throw new Error('The helper connection closed during media upload.');
        }
    }

    async function uploadAsset(blob, role, mimeType = blob?.type) {
        if (!state.user?.uid) throw new Error('Sign in before sharing media.');
        if (!state.connected || !state.shareToken) throw new Error('Connect to the helper and create a share link first.');
        if (!(blob instanceof Blob) || !['media', 'font'].includes(role)) throw new Error('Choose a valid media file.');
        const maximum = role === 'font' ? MAX_FONT_ASSET_LENGTH : MAX_MEDIA_ASSET_LENGTH;
        if (blob.size <= 0 || blob.size > maximum) {
            throw new Error(role === 'font'
                ? 'Shared custom fonts must be 10 MiB or smaller.'
                : 'Shared images and videos must be 64 MiB or smaller.');
        }
        mimeType = typeof mimeType === 'string' ? mimeType.split(';', 1)[0].trim().toLowerCase() : '';
        if (!mimeType || mimeType.length > 100) {
            throw new Error('This media file has no supported content type.');
        }

        const connection = state.socket;
        const uploadId = randomUploadId();
        const pending = { waiters: {} };
        state.pendingUploads.set(uploadId, pending);
        let ready = false;
        try {
            if (!sendMessageOn(connection, { type: 'begin_upload', uploadId, role, mimeType, length: blob.size })) {
                throw new Error('Could not start the media upload.');
            }
            const readyResponse = waitForUploadMessage(uploadId, 'asset_ready');
            const readyMessage = await readyResponse;
            ready = true;
            const chunkLength = Number.isInteger(readyMessage.chunkLength)
                ? Math.min(MEDIA_CHUNK_LENGTH, Math.max(1, readyMessage.chunkLength))
                : MEDIA_CHUNK_LENGTH;
            let sequence = 0;
            for (let offset = 0; offset < blob.size; offset += chunkLength) {
                await waitForSocketBuffer(connection);
                const chunk = new Uint8Array(await blob.slice(offset, offset + chunkLength).arrayBuffer());
                const frame = new Uint8Array(chunk.byteLength + 4);
                new DataView(frame.buffer).setUint32(0, sequence);
                frame.set(chunk, 4);
                connection.send(frame);
                sequence += 1;
            }
            await waitForSocketBuffer(connection);
            if (!sendMessageOn(connection, { type: 'commit_upload', uploadId })) {
                throw new Error('Could not finish the media upload.');
            }
            const committedResponse = waitForUploadMessage(uploadId, 'asset_committed', 60_000);
            return await committedResponse;
        } catch (error) {
            if (ready) sendMessageOn(connection, { type: 'abort_upload', uploadId });
            throw error;
        } finally {
            const current = state.pendingUploads.get(uploadId);
            if (current) {
                Object.values(current.waiters).forEach(waiter => waiter.reject(new Error('The media upload ended.')));
                state.pendingUploads.delete(uploadId);
            }
        }
    }

    function updateLink(token) {
        if (!elements.link) return;
        const page = state.activeKind === 'image'
            ? 'share-image-prompter.html'
            : state.activeKind === 'video' ? 'share-video-prompter.html' : 'share-prompter.html';
        const url = new URL(`/${page}`, window.location.origin);
        url.hash = new URLSearchParams({
            lan: token,
            endpoint: state.wsEndpoint,
        }).toString();
        elements.link.value = url.href;
        elements.link.hidden = false;
    }

    function updateControls() {
        if (!elements.open || !elements.dialog) return;
        const hasUser = Boolean(state.user?.uid);
        const isOwner = isCurrentController();
        elements.open.disabled = !hasUser;
        elements.connect.disabled = !hasUser || state.connected;
        elements.connect.hidden = state.connected;
        elements.create.hidden = Boolean(state.shareToken);
        elements.create.disabled = !hasUser || !state.connected || !state.latest || Boolean(state.shareToken) || state.createPending;
        elements.copy.hidden = !state.shareToken;
        elements.copy.disabled = !state.shareToken;
        elements.revoke.hidden = !state.shareToken;
        elements.revoke.disabled = !isOwner || !state.connected;
        elements.address.disabled = state.connected;
        elements.credential.disabled = state.connected;
        elements.link.hidden = !state.shareToken;
    }

    function setActiveShare(token, current) {
        if (!/^[0-9a-f]{64}$/.test(token)) return false;
        state.shareToken = token;
        state.ownerUid = state.user?.uid || null;
        const restored = current && typeof current === 'object' ? current : null;
        const isText = Boolean(restored && typeof restored.html === 'string');
        state.activeKind = isText ? 'text' : (typeof restored?.kind === 'string' ? restored.kind : 'text');
        state.lastSent = isText ? normalizePromptState(restored, restored.html) : restored;
        state.desired = isText ? (state.latest || state.lastSent) : (restored || state.latest);
        updateLink(token);
        updateControls();
        if (isText) {
            setStatus(`Link active until revoked or the helper stops · up to ${VIEWER_LIMIT} viewers can connect.`);
            queueLatestPrompt();
        }
        return true;
    }

    function clearActiveShare() {
        state.shareToken = '';
        state.ownerUid = null;
        state.lastSent = null;
        state.desired = state.latest;
        state.activeKind = 'text';
        if (elements.link) elements.link.value = '';
        updateControls();
    }

    function sendLatestPrompt() {
        state.publishTimer = 0;
        if (!state.shareToken || !state.connected || !isCurrentController() || !state.desired) return;
        if (!stateChanged(state.lastSent, state.desired)) return;
        if (!sendMessage({ type: 'update', current: state.desired })) {
            setStatus('The helper connection closed before the latest prompt could be sent.', true);
            return;
        }
        state.lastSent = state.desired;
    }

    function queueLatestPrompt() {
        if (!state.shareToken || !state.connected || !isCurrentController() || !state.desired) return;
        if (!stateChanged(state.lastSent, state.desired)) return;
        if (state.publishTimer) window.clearTimeout(state.publishTimer);
        state.publishTimer = window.setTimeout(sendLatestPrompt, 100);
    }

    function publishPrompterSync(sync, html) {
        const next = normalizePromptState(sync, html);
        if (!next) return;
        state.latest = next;
        if (state.shareToken && state.activeKind !== 'text') {
            updateControls();
            return;
        }
        if (stateChanged(state.desired, next)) state.desired = next;
        queueLatestPrompt();
        updateControls();
    }

    function handleHelperMessage(connection, event, connectionInfo) {
        if (state.socket !== connection) return;
        let message;
        try {
            message = JSON.parse(event.data);
        } catch {
            return;
        }

        if (typeof message.uploadId === 'string' && settleUploadResponse(message)) return;

        if (message.type === 'authenticated') {
            clearControllerWatchdog(connectionInfo);
            connectionInfo.phase = 'authenticated';
            state.connected = true;
            if (message.active === true && setActiveShare(message.token, message.current)) {
                setStatus('Reconnected to the active share. The link is still available.');
            } else {
                clearActiveShare();
                setStatus('Helper connected. Choose Create link to share the current Text prompt.');
            }
            updateControls();
            return;
        }
        if (message.type === 'created') {
            state.createPending = false;
            if (!setActiveShare(message.token, EMPTY_PROMPT_STATE)) {
                setStatus('The helper returned an invalid share token.', true);
                updateControls();
                state.createWaiter?.reject(new Error('The helper returned an invalid share token.'));
                state.createWaiter = null;
                return;
            }
            setStatus(`Link active until revoked or the helper stops · up to ${VIEWER_LIMIT} viewers can connect.`);
            updateControls();
            queueLatestPrompt();
            state.createWaiter?.resolve(message.token);
            state.createWaiter = null;
            return;
        }
        if (message.type === 'revoked') {
            clearActiveShare();
            setStatus('Share link revoked.');
            return;
        }
        if (message.type === 'error') {
            clearControllerWatchdog(connectionInfo);
            connectionInfo.failureReported = true;
            connectionInfo.failureMessagePromise = Promise.resolve(
                typeof message.message === 'string' ? message.message : 'The helper rejected the controller connection.',
            );
            state.createPending = false;
            setStatus(typeof message.message === 'string' ? message.message : 'The helper rejected the request.', true);
            updateControls();
            state.createWaiter?.reject(new Error(typeof message.message === 'string' ? message.message : 'The helper rejected the request.'));
            state.createWaiter = null;
        }
    }

    function reportControllerConnectionFailure(connection, connectionInfo, reason = 'connection') {
        if (connectionInfo.failureMessagePromise) return connectionInfo.failureMessagePromise;
        if (connectionInfo.failureReported) return Promise.resolve('The helper rejected the controller connection.');
        connectionInfo.failureReported = true;
        const diagnostics = window.eclyricsLocalNetworkAccess;
        const messagePromise = typeof diagnostics?.describeConnectionFailure === 'function'
            ? diagnostics.describeConnectionFailure({ phase: connectionInfo.phase, context: 'controller', reason })
            : Promise.resolve('Could not confirm the helper connection. Check the helper credential, address, network, and firewall.');
        connectionInfo.failureMessagePromise = Promise.resolve(messagePromise).then(message => {
            if (state.socket === connection && state.connectionInfo === connectionInfo && !state.connected) {
                setStatus(message, true);
            }
            return message;
        }).catch(() => {
            const message = 'Could not confirm the helper connection. Check the helper credential, address, network, and firewall.';
            if (state.socket === connection && state.connectionInfo === connectionInfo && !state.connected) {
                setStatus(message, true);
            }
            return message;
        });
        return connectionInfo.failureMessagePromise;
    }

    function startControllerWatchdog(connection, connectionInfo) {
        clearControllerWatchdog(connectionInfo);
        connectionInfo.watchdogTimer = window.setTimeout(() => {
            connectionInfo.watchdogTimer = 0;
            if (state.socket !== connection || state.connectionInfo !== connectionInfo || state.connected) return;

            connectionInfo.timedOut = true;
            state.createPending = false;
            updateControls();
            const failure = reportControllerConnectionFailure(connection, connectionInfo, 'timeout');
            if (typeof connectionInfo.cancelAuthenticationWait === 'function') {
                void failure.then(message => connectionInfo.cancelAuthenticationWait?.(message));
            }
            if (connection.readyState < WebSocket.CLOSING) connection.close();
        }, CONTROLLER_CONNECT_TIMEOUT_MS);
    }

    function connectToHelper(hostAddressValue, credentialValue) {
        if (!state.user) {
            setStatus('Sign in before creating a share link.', true);
            return null;
        }

        let hostAddress;
        try {
            hostAddress = parsePrivateAddress(hostAddressValue ?? elements.address?.value ?? '');
        } catch (error) {
            setStatus(error.message, true);
            return null;
        }
        const credential = String(credentialValue ?? elements.credential?.value ?? '').trim();
        if (!validCredential(credential)) {
            setStatus('Enter the 64-character credential shown when the helper starts.', true);
            return null;
        }

        rejectPendingUploads('The helper connection was replaced.');
        const previousConnection = state.socket;
        const previousConnectionInfo = state.connectionInfo;
        clearControllerWatchdog(previousConnectionInfo);
        previousConnectionInfo?.cancelAuthenticationWait?.('The helper connection was replaced.');
        previousConnection?.close();
        state.connected = false;
        state.hostAddress = hostAddress;
        state.wsEndpoint = `ws://${hostAddress}`;
        const connectionInfo = { phase: 'connecting', failureReported: false, failureMessagePromise: null };
        state.connectionInfo = connectionInfo;
        const diagnostics = window.eclyricsLocalNetworkAccess;
        const permissionProbe = typeof diagnostics?.queryPermissionState === 'function'
            ? diagnostics.queryPermissionState()
            : Promise.resolve('unknown');
        const connection = new WebSocket(`${state.wsEndpoint}/controller`);
        connectionInfo.connection = connection;
        state.socket = connection;
        startControllerWatchdog(connection, connectionInfo);
        updateControls();
        setStatus('Connecting to the helper… allow the browser’s local-network prompt if it appears.');

        void permissionProbe.then(permissionState => {
            if (permissionState === 'denied' && state.socket === connection
                && state.connectionInfo === connectionInfo && connectionInfo.phase === 'connecting') {
                setStatus(typeof diagnostics?.deniedMessage === 'function'
                    ? diagnostics.deniedMessage()
                    : 'Local network access is denied. Allow it in this page’s Site settings, then reload and reconnect.', true);
            }
        });

        connection.addEventListener('open', () => {
            if (state.socket !== connection) {
                connection.close();
                return;
            }
            connectionInfo.phase = 'opened';
            startControllerWatchdog(connection, connectionInfo);
            if (!sendMessage({ type: 'authenticate', credential })) {
                connection.close();
                setStatus('Could not send the helper credential. Retry the connection.', true);
            }
        });
        connection.addEventListener('message', (event) => handleHelperMessage(connection, event, connectionInfo));
        connection.addEventListener('close', () => {
            clearControllerWatchdog(connectionInfo);
            if (state.socket !== connection) return;
            const phase = connectionInfo.phase;
            rejectPendingUploads('The helper connection closed during media upload.');
            state.createWaiter?.reject(new Error('The helper connection closed before creating the share.'));
            state.createWaiter = null;
            state.connected = false;
            state.createPending = false;
            updateControls();
            if (phase === 'authenticated') {
                setStatus(state.shareToken
                    ? 'Helper disconnected. The existing link stays active until revoked or the helper stops; reconnect to manage it.'
                    : 'The helper disconnected after authentication. Reconnect to manage the current prompt.', true);
            } else {
                connectionInfo.phase = phase;
                void reportControllerConnectionFailure(connection, connectionInfo);
            }
        });
        connection.addEventListener('error', () => {
            clearControllerWatchdog(connectionInfo);
            if (state.socket === connection) {
                reportControllerConnectionFailure(connection, connectionInfo);
            }
        });
        return connection;
    }

    function connectAndWait(hostAddress, credential) {
        const connection = connectToHelper(hostAddress, credential);
        if (!connection) return Promise.reject(new Error('Could not connect to the sharing helper.'));
        const connectionInfo = state.connectionInfo?.connection === connection ? state.connectionInfo : null;
        return new Promise((resolve, reject) => {
            let settled = false;
            const cleanup = () => {
                if (connectionInfo) connectionInfo.cancelAuthenticationWait = null;
                connection.removeEventListener('message', onMessage);
                connection.removeEventListener('close', onClose);
                connection.removeEventListener('error', onError);
            };
            const resolveOnce = value => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(value);
            };
            const rejectOnce = error => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(error instanceof Error ? error : new Error(String(error)));
            };
            const rejectWithConnectionDiagnosis = fallback => {
                cleanup();
                if (!connectionInfo || connectionInfo.phase === 'authenticated') {
                    rejectOnce(fallback);
                    return;
                }
                void reportControllerConnectionFailure(connection, connectionInfo, connectionInfo.timedOut ? 'timeout' : 'connection').then(message => {
                    rejectOnce(message || fallback);
                });
            };
            if (connectionInfo) {
                connectionInfo.cancelAuthenticationWait = message => rejectOnce(message || 'The helper did not authenticate before the timeout.');
            }
            const onMessage = event => {
                let message;
                try { message = JSON.parse(event.data); } catch { return; }
                if (message.type === 'authenticated') {
                    resolveOnce(getShareState());
                } else if (message.type === 'error') {
                    rejectOnce(message.message || 'The helper rejected the connection.');
                }
            };
            const onClose = () => {
                rejectWithConnectionDiagnosis(connectionInfo?.timedOut
                    ? 'The helper did not authenticate before the timeout.'
                    : 'The helper connection closed before authentication.');
            };
            const onError = () => {
                rejectWithConnectionDiagnosis('The helper connection failed before authentication.');
            };
            connection.addEventListener('message', onMessage);
            connection.addEventListener('close', onClose);
            connection.addEventListener('error', onError);
        });
    }

    function createShare() {
        if (!state.user) {
            setStatus('Sign in before creating a share link.', true);
            return Promise.reject(new Error('Sign in before creating a share link.'));
        }
        if (!state.connected) {
            setStatus('Connect to the helper before creating a share link.', true);
            return Promise.reject(new Error('Connect to the helper before creating a share link.'));
        }
        if (!state.latest) {
            setStatus('Open the Text prompter with a lyric block before creating a link.', true);
            return Promise.reject(new Error('Open the Text prompter with a lyric block before creating a link.'));
        }
        if (state.shareToken) return Promise.resolve(state.shareToken);
        if (state.createWaiter) return state.createWaiter.promise;
        let resolveCreate;
        let rejectCreate;
        const promise = new Promise((resolve, reject) => { resolveCreate = resolve; rejectCreate = reject; });
        state.createWaiter = { resolve: resolveCreate, reject: rejectCreate, promise };
        state.createPending = true;
        updateControls();
        if (!sendMessage({ type: 'create' })) {
            state.createPending = false;
            updateControls();
            const error = new Error('Could not send the create request to the helper.');
            setStatus(error.message, true);
            state.createWaiter?.reject(error);
            state.createWaiter = null;
        }
        return promise;
    }

    async function ensureShare() {
        if (state.shareToken) return state.shareToken;
        if (!state.user?.uid) throw new Error('Sign in before creating a share link.');
        if (!state.connected) throw new Error('Connect to the helper before creating a share link.');
        if (state.createWaiter) return state.createWaiter.promise;
        let resolveCreate;
        let rejectCreate;
        const promise = new Promise((resolve, reject) => { resolveCreate = resolve; rejectCreate = reject; });
        state.createWaiter = { resolve: resolveCreate, reject: rejectCreate, promise };
        state.createPending = true;
        updateControls();
        if (!sendMessage({ type: 'create' })) {
            const error = new Error('Could not send the create request to the helper.');
            state.createPending = false;
            state.createWaiter = null;
            updateControls();
            throw error;
        }
        return promise;
    }

    function publishState(current) {
        if (!current || typeof current !== 'object' || !['image', 'video'].includes(current.kind)) {
            throw new Error('The shared prompt state is invalid.');
        }
        if (!state.user?.uid) throw new Error('Sign in before sharing a prompt.');
        if (!state.connected || !state.shareToken) throw new Error('Connect to the helper and create a share link first.');
        if (state.publishTimer) window.clearTimeout(state.publishTimer);
        state.publishTimer = 0;
        state.activeKind = current.kind;
        state.lastSent = current;
        state.desired = current;
        updateLink(state.shareToken);
        if (!sendMessage({ type: 'update', current })) {
            throw new Error('Could not send the prompt state to the helper.');
        }
        updateControls();
        return true;
    }

    function createShareUrl(viewerPage) {
        if (!state.shareToken || !state.wsEndpoint) throw new Error('Create a share link first.');
        const url = new URL(viewerPage, window.location.href);
        if (url.origin !== window.location.origin || !/^share-(?:prompter|image-prompter|video-prompter)\.html$/.test(url.pathname.split('/').pop())) {
            throw new Error('The share viewer page is invalid.');
        }
        url.hash = new URLSearchParams({
            lan: state.shareToken,
            endpoint: state.wsEndpoint,
        }).toString();
        return url.href;
    }

    function getMediaUrl(assetId) {
        if (!state.shareToken || !state.wsEndpoint || !/^[0-9a-f]{64}$/.test(assetId)) {
            throw new Error('The shared media address is invalid.');
        }
        const endpoint = new URL(state.wsEndpoint);
        endpoint.protocol = 'http:';
        endpoint.pathname = `/viewer/${state.shareToken}/media/${assetId}`;
        endpoint.search = '';
        endpoint.hash = '';
        return endpoint.href;
    }

    function getShareState() {
        return {
            connected: state.connected,
            signedIn: Boolean(state.user?.uid),
            shareToken: state.shareToken,
            activeKind: state.activeKind,
            wsEndpoint: state.wsEndpoint,
        };
    }

    async function copyLink() {
        if (!elements.link) return;
        try {
            await navigator.clipboard.writeText(elements.link.value);
            setStatus('Share link copied. Viewers do not need Google sign-in.');
        } catch {
            elements.link.focus();
            elements.link.select();
            setStatus('Copy was blocked. Select and copy the link above.', true);
        }
    }

    function revokeShare() {
        if (!state.shareToken || !state.connected || !isCurrentController()) return;
        if (elements.revoke) elements.revoke.disabled = true;
        if (!sendMessage({ type: 'revoke' })) {
            updateControls();
            setStatus('Could not send the revoke request. Reconnect to the helper and try again.', true);
            return;
        }
        setStatus('Revoking the share link…');
    }

    function closeDialog() {
        if (!elements.dialog) return;
        elements.dialog.hidden = true;
        elements.open?.focus();
    }

    function init() {
        document.addEventListener('eclyrics-auth-changed', (event) => {
            const nextUser = event.detail?.user && !event.detail.user.isAnonymous ? event.detail.user : null;
            state.user = nextUser;
            if (state.shareToken) state.ownerUid = nextUser?.uid || null;
            updateControls();
        });
        if (window.__eclyricsAuth?.ready) {
            state.user = window.__eclyricsAuth.user && !window.__eclyricsAuth.user.isAnonymous
                ? window.__eclyricsAuth.user
                : null;
            updateControls();
        }

        if (!elements.open || !elements.dialog) return;
        elements.open.addEventListener('click', () => {
            elements.dialog.hidden = false;
            if (state.connected) setStatus(state.shareToken
                ? `Link active until revoked or the helper stops · up to ${VIEWER_LIMIT} viewers can connect.`
                : 'Helper connected. Choose Create link to share the current Text prompt.');
        });
        elements.close.addEventListener('click', closeDialog);
        elements.backdrop.addEventListener('click', closeDialog);
        elements.connect.addEventListener('click', () => { connectToHelper(); });
        elements.create.addEventListener('click', () => { void createShare().catch(() => {}); });
        elements.copy.addEventListener('click', copyLink);
        elements.revoke.addEventListener('click', revokeShare);
        elements.open.disabled = true;
        elements.connect.disabled = true;
        elements.create.disabled = true;
        elements.address.autocomplete = 'off';
        elements.credential.autocomplete = 'off';
        elements.credential.spellcheck = false;

        window.addEventListener('online', queueLatestPrompt);
    }

    window.eclyricsPromptSharing = {
        init,
        publishPrompterSync,
        connect: connectToHelper,
        connectAndWait,
        createShare,
        ensureShare,
        publishState,
        uploadAsset,
        createShareUrl,
        getMediaUrl,
        getShareState,
        revoke: revokeShare,
        setStatus,
    };
    init();
})();
