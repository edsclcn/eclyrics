(function () {
    const MAX_PROMPT_HTML_LENGTH = 100_000;
    const tauriBridge = window.eclyricsTauriBridge;
    const pages = {
        text: 'share-prompter.html',
        image: 'share-image-prompter.html',
        video: 'share-video-prompter.html',
    };
    const elements = {
        open: document.getElementById('send-prompter-btn'),
        dialog: document.getElementById('share-text-prompt-dialog'),
        close: document.getElementById('share-text-prompt-close'),
        backdrop: document.getElementById('share-text-prompt-backdrop'),
        copy: document.getElementById('share-text-prompt-copy'),
        revoke: document.getElementById('share-text-prompt-revoke'),
        link: document.getElementById('share-text-prompt-link'),
        status: document.getElementById('share-text-prompt-status'),
        externalSelected: document.getElementById('text-broadcast-select-display'),
        ndiSelected: document.getElementById('text-broadcast-select-ndi'),
        linkSelected: document.getElementById('text-broadcast-select-link'),
        apply: document.getElementById('text-broadcast-apply'),
        ndiStop: document.getElementById('text-broadcast-ndi-stop'),
        monitorWrap: document.getElementById('text-broadcast-monitor-wrap'),
        monitor: document.getElementById('text-broadcast-monitor'),
        ndiCard: document.getElementById('text-broadcast-ndi-card'),
        ndiName: document.getElementById('text-broadcast-ndi-name'),
        ndiStatus: document.getElementById('text-broadcast-ndi-status'),
        ndiRuntimeLink: document.getElementById('text-broadcast-ndi-runtime'),
    };

    let user = null;
    const rooms = new Map();
    let latestText = null;
    let ndiActive = false;
    let ndiSessionId = null;
    let ndiFrameExporter = null;
    let ndiFrameReady = false;
    let externalActive = false;
    let chooserStateTimer = 0;
    const ndiDiagnosticsControls = tauriBridge?.isTauri && tauriBridge.isWindows
        ? tauriBridge.mountNdiDiagnosticsControls('text', elements.ndiCard, () => ({ active: ndiActive, sessionId: ndiSessionId }))
        : null;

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
            sampledAt: Number.isFinite(sync.sampledAt) ? sync.sampledAt : Date.now(),
            seekVersion: Number.isSafeInteger(sync.seekVersion) ? sync.seekVersion : 0,
        };
    }

    function stateChanged(previous, next) {
        if (!previous) return true;
        const discreteFields = ['html', 'currentIndex', 'fs', 'cw', 'ls', 'lh', 'speed', 'playing', 'theme', 'seekVersion'];
        if (discreteFields.some((field) => previous[field] !== next[field])) return true;
        // The editor coalesces ordinary scrolling into a periodic position update.
        return previous.top !== next.top;
    }

    function setStatus(message, isError = false) {
        if (!elements.status) return;
        elements.status.textContent = message;
        elements.status.setAttribute('aria-live', isError ? 'assertive' : 'polite');
        elements.status.classList.toggle('is-error', isError);
    }

    function setNdiStatus(message, isError = false) {
        if (!elements.ndiStatus) return;
        elements.ndiStatus.textContent = message;
        elements.ndiStatus.classList.toggle('is-error', isError);
    }

    function liveNdiStatus(output) {
        const { width, height } = output || {};
        const resolution = Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0
            ? ` at ${width} × ${height}`
            : '';
        return `NDI feed is live${resolution}. Select it in vMix or another NDI receiver.`;
    }

    function updateNdiControls() {
        if (!elements.ndiCard) return;
        const desktop = Boolean(tauriBridge?.isTauri);
        const windowsSupported = Boolean(desktop && tauriBridge.isWindows);
        elements.ndiCard.hidden = !windowsSupported;
        elements.monitorWrap.hidden = !desktop;
        if (elements.ndiStop) elements.ndiStop.hidden = !ndiActive;
        if (windowsSupported) {
            if (!ndiActive && !elements.ndiStatus.textContent) setNdiStatus('Ready to send this prompt to an NDI receiver.');
        }
        ndiDiagnosticsControls?.refresh();
        refreshOutputSelections();
    }

    async function loadOutputMonitors() {
        if (!tauriBridge?.isTauri || !elements.monitor) return;
        const currentValue = elements.monitor.value;
        try {
            const monitors = await tauriBridge.listOutputMonitors();
            elements.monitor.replaceChildren(...monitors.map((monitor, index) => {
                const option = document.createElement('option');
                option.value = String(index);
                const name = monitor.name || `Display ${index + 1}`;
                option.textContent = `${name} (${monitor.size.width} × ${monitor.size.height})`;
                return option;
            }));
            if (monitors.length === 0) {
                const option = document.createElement('option');
                option.value = '';
                option.textContent = 'No displays found';
                elements.monitor.append(option);
            } else if (monitors.some((_, index) => String(index) === currentValue)) {
                elements.monitor.value = currentValue;
            }
        } catch {
            elements.monitor.replaceChildren();
            const option = document.createElement('option');
            option.value = '';
            option.textContent = 'Could not list displays';
            elements.monitor.append(option);
        }
    }

    async function openExternalDisplay() {
        if (!window.eclyricsEnsureTextOutput) throw new Error('Could not open the Text prompt. Try again.');
        await window.eclyricsEnsureTextOutput();
        if (tauriBridge?.isTauri && elements.monitor?.value) {
            const monitorIndex = Number(elements.monitor.value);
            if (!Number.isInteger(monitorIndex)) throw new Error('Choose an available display.');
            await new Promise(resolve => window.setTimeout(resolve, 180));
            await tauriBridge.moveOutputToMonitor('text', monitorIndex);
            await tauriBridge.focusControlWindow();
        }
        externalActive = true;
        window.eclyricsSetTextOutputExternal?.(true);
    }

    async function startNdiOutput() {
        if (ndiActive) return;
        if (!tauriBridge?.isTauri || !tauriBridge.isWindows) throw new Error('NDI is available in the Windows app.');
        if (!window.eclyricsPrepareTextNdiPreview) throw new Error('The Text preview is not ready for NDI.');
        await window.eclyricsPrepareTextNdiPreview();
        const stage = document.getElementById('preview-viewfinder-stage');
        const exporterApi = window.eclyricsNdiFrameExporter;
        if (!stage || !exporterApi?.create) throw new Error('The Text preview is not ready for NDI.');
        setNdiStatus('Starting NDI feed…');
        const output = await tauriBridge.startNdiOutput('text', elements.ndiName?.value.trim() || 'EC Lyrics - Text', 'controller');
        try {
            ndiActive = true;
            ndiSessionId = output.sessionId;
            ndiFrameReady = false;
            window.eclyricsSetTextNdiRendererActive?.(true);
            tauriBridge.prepareNdiFrameSession?.('text', output.sessionId);
            ndiFrameExporter = exporterApi.create({
                kind: 'text',
                stage,
                onError: error => {
                    if (ndiSessionId !== output.sessionId) return;
                    const message = error?.message || 'EC Lyrics could not render the Text preview for NDI.';
                    setNdiStatus(message, true);
                    void stopNdiOutput(message);
                },
            });
            ndiFrameExporter.start(async (pixels, dimensions) => {
                if (ndiSessionId !== output.sessionId) return;
                const result = await tauriBridge.pushNdiFrame('text', output.sessionId, pixels, dimensions);
                if (result === 'sent' && !ndiFrameReady) {
                    ndiFrameReady = true;
                    setNdiStatus(liveNdiStatus(output));
                } else if (result !== 'sent' && result !== 'droppedBusy') {
                    throw new Error('The Text preview frame was not accepted by NDI.');
                }
            });
            await tauriBridge.focusControlWindow();
            updateNdiControls();
        } catch (error) {
            await stopNdiOutput(error?.message || 'Could not start the Text NDI feed.');
            throw error;
        }
    }

    async function stopNdiOutput(errorMessage = '') {
        if (!ndiActive) return;
        const sessionId = ndiSessionId;
        const exporter = ndiFrameExporter;
        ndiFrameExporter = null;
        ndiFrameReady = false;
        await exporter?.stopAndWait?.().catch(() => {});
        await exporter?.destroy?.();
        if (sessionId) tauriBridge.releaseNdiFrameBuffer?.('text', sessionId);
        ndiActive = false;
        ndiSessionId = null;
        window.eclyricsSetTextNdiRendererActive?.(false);
        await tauriBridge.stopNdiOutput('text');
        setNdiStatus(errorMessage || 'NDI feed stopped.', Boolean(errorMessage));
        updateNdiControls();
    }

    async function applySelectedOutputs() {
        const hasSelection = elements.externalSelected.checked || elements.ndiSelected.checked || elements.linkSelected.checked;
        if (!hasSelection) { setStatus('Choose at least one output.'); return; }
        elements.apply.disabled = true;
        setStatus('Starting selected outputs…');
        try {
            if (elements.externalSelected.checked && !externalActive) await openExternalDisplay();
            if (elements.ndiSelected.checked && !ndiActive) await startNdiOutput();
            if (elements.linkSelected.checked && !rooms.get('text')?.ready) {
                window.eclyricsPrepareTextBroadcast?.();
                if (!latestText) throw new Error('Add lyrics to the preview before creating a Broadcast link.');
                await createTextShare();
                if (!rooms.get('text')?.ready) throw new Error('Could not create the Broadcast link. Try again.');
            }
            closeDialog();
        } catch (error) {
            setStatus(typeof error === 'string' ? error : error?.message || 'Could not start the selected outputs. Try again.', true);
        } finally {
            elements.apply.disabled = false;
            updateControls();
        }
    }

    window.addEventListener('eclyrics-ndi-output-closed', event => {
        const detail = event.detail;
        if (detail?.kind !== 'text' || !ndiSessionId || detail.sessionId !== ndiSessionId) return;
        const exporter = ndiFrameExporter;
        ndiFrameExporter = null;
        ndiFrameReady = false;
        void exporter?.stopAndWait?.().catch(() => {});
        void exporter?.destroy?.();
        tauriBridge.releaseNdiFrameBuffer?.('text', detail.sessionId);
        ndiActive = false;
        ndiSessionId = null;
        window.eclyricsSetTextNdiRendererActive?.(false);
        setNdiStatus(detail.message || 'NDI feed stopped because the Text prompt closed.', Boolean(detail.message));
        updateNdiControls();
    });

    function updateControls() {
        if (!elements.open || !elements.dialog) return;
        const textRoom = rooms.get('text');
        const activeText = Boolean(textRoom?.ready);
        elements.open.disabled = !user || window.eclyricsCanBroadcastText?.() === false;
        elements.copy.hidden = !activeText;
        elements.revoke.hidden = !activeText;
        elements.link.hidden = !activeText;
        elements.link.value = activeText ? createShareUrl(pages.text) : '';
        elements.apply.disabled = !user;
        updateNdiControls();
        refreshOutputSelections();
    }

    function notify(kind, message) {
        updateControls();
        document.dispatchEvent(new CustomEvent('eclyrics-prompt-share-changed', { detail: { kind, message } }));
    }

    function closeRoom(session, message = '') {
        if (!session || rooms.get(session.kind) !== session) return;
        rooms.delete(session.kind);
        session.host?.close();
        if (session.kind === 'text' && message) setStatus(message);
        notify(session.kind, message);
    }

    function closeAllRooms(message = '') {
        for (const session of rooms.values()) closeRoom(session, message);
    }

    async function ensureShare(kind) {
        if (!Object.hasOwn(pages, kind)) throw new Error('Choose a prompt to broadcast.');
        const owner = user;
        if (typeof owner?.getIdToken !== 'function') throw new Error('Sign in with Google before creating a Broadcast link.');
        if (rooms.has(kind)) throw new Error('A link for this prompt is already active. Revoke it before creating another one.');
        const endpoint = window.eclyricsPromptShareEndpoint;
        const transport = window.eclyricsPromptRTC;
        if (!endpoint || !transport) throw new Error('Broadcast links are temporarily unavailable.');

        const session = { kind, host: null, latest: null, ready: false };
        rooms.set(kind, session);
        notify(kind);
        try {
            const idToken = await owner.getIdToken();
            if (rooms.get(kind) !== session || user?.uid !== owner.uid) throw new Error('Broadcast was canceled.');
            const host = await transport.createHost({
                endpoint,
                idToken,
                onEnded: () => closeRoom(session, 'Broadcast ended. Create a new link to start again.'),
            });
            if (rooms.get(kind) !== session || user?.uid !== owner.uid) {
                host.close();
                throw new Error('Broadcast was canceled.');
            }
            session.host = host;
            notify(kind);
            return host.room;
        } catch (error) {
            closeRoom(session);
            throw error;
        }
    }

    function publishState(current) {
        const kind = current?.kind || 'text';
        const session = rooms.get(kind);
        if (!session?.host) throw new Error('The prompt link has ended.');
        session.host.publish(current);
        session.latest = current;
        if (!session.ready) {
            session.ready = true;
            notify(kind);
        }
    }

    function publishPrompterSync(sync, html) {
        const next = normalizePromptState(sync, html);
        if (!next) return;
        const firstText = !latestText;
        latestText = next;
        const session = rooms.get('text');
        if (session?.kind === 'text' && session.ready && stateChanged(session.latest, next)) {
            try { publishState(next); }
            catch { closeRoom(session, 'Broadcast ended. Create a new link to start again.'); }
        }
        if (firstText) updateControls();
    }

    async function createTextShare() {
        if (!latestText) window.eclyricsPrepareTextBroadcast?.();
        if (!latestText || rooms.has('text')) return;
        let token;
        setStatus('Creating Broadcast link…');
        try {
            token = await ensureShare('text');
            publishState(latestText);
            setStatus('Broadcast link ready. Keep EC Lyrics open while people are viewing.');
        } catch (error) {
            if (token) revoke(token);
            setStatus(error?.message || 'Could not create the Broadcast link. Try again.', true);
        }
    }

    async function uploadAsset(blob, role, mimeType, kind = 'video') {
        const session = rooms.get(kind);
        if (!session?.host || !['image', 'video'].includes(session.kind)) throw new Error('The prompt link has ended.');
        const maximum = role === 'font' ? 10 * 1024 * 1024 : 64 * 1024 * 1024;
        if (!['media', 'font'].includes(role) || !(blob instanceof Blob) || !blob.size || blob.size > maximum) {
            throw new Error('This file exceeds the Broadcast limit or is invalid.');
        }
        const result = await session.host.storeAsset(blob, role, mimeType);
        if (rooms.get(kind) !== session) throw new Error('The prompt link has ended.');
        return result;
    }

    function createShareUrl(viewerPage) {
        const kind = Object.keys(pages).find(key => pages[key] === viewerPage);
        const session = rooms.get(kind);
        if (!session?.ready) throw new Error('Create a link for this prompt first.');
        const baseOrigin = tauriBridge?.isTauri ? 'https://eclyrics.web.app' : window.location.origin;
        const url = new URL('/' + viewerPage, baseOrigin);
        url.hash = new URLSearchParams({ room: session.host.room, key: session.host.viewerKey }).toString();
        return url.href;
    }

    function getShareState(kind = 'text') {
        const room = rooms.get(kind);
        return {
            signedIn: Boolean(user),
            connected: Boolean(room?.host),
            creating: Boolean(room && !room.ready),
            ready: Boolean(room?.ready),
            shareToken: room?.host?.room || '',
            activeKind: room?.kind || null,
        };
    }

    function revoke(expectedToken, kind = 'text') {
        const session = expectedToken
            ? [...rooms.values()].find(current => current.host?.room === expectedToken)
            : rooms.get(kind);
        if (!session) return;
        closeRoom(session, 'Broadcast link revoked.');
    }

    function onAuth(nextUser) {
        nextUser = nextUser?.uid && !nextUser.isAnonymous ? nextUser : null;
        const changed = nextUser?.uid !== user?.uid;
        user = nextUser;
        if (changed) closeAllRooms();
        updateControls();
    }

    function closeDialog() {
        elements.dialog.hidden = true;
        if (chooserStateTimer) {
            window.clearInterval(chooserStateTimer);
            chooserStateTimer = 0;
        }
        elements.open.focus();
    }

    function setOutputChoice(input, active) {
        if (active) {
            input.checked = true;
            input.disabled = true;
        } else if (input.disabled) {
            input.checked = false;
            input.disabled = false;
        }
        input.nextElementSibling.textContent = active ? 'On' : 'Add';
    }

    function refreshOutputSelections() {
        if (elements.dialog.hidden) return;
        externalActive = Boolean(window.eclyricsIsTextOutputExternal?.());
        setOutputChoice(elements.externalSelected, externalActive);
        setOutputChoice(elements.ndiSelected, ndiActive);
        setOutputChoice(elements.linkSelected, Boolean(rooms.get('text')?.ready));
    }

    window.eclyricsPromptSharing = { ensureShare, publishState, uploadAsset, createShareUrl, getShareState, revoke, publishPrompterSync };

    document.addEventListener('eclyrics-auth-changed', event => onAuth(event.detail?.user));
    if (window.__eclyricsAuth?.ready) onAuth(window.__eclyricsAuth.user);
    window.addEventListener('pagehide', () => {
        closeAllRooms();
        if (chooserStateTimer) window.clearInterval(chooserStateTimer);
    });

    function openDialog() {
        if (!elements.open || !elements.dialog) return;
        elements.dialog.hidden = false;
        refreshOutputSelections();
        if (!chooserStateTimer) chooserStateTimer = window.setInterval(refreshOutputSelections, 500);
        void loadOutputMonitors();
        updateNdiControls();
        updateControls();
        const textRoom = rooms.get('text');
        if (textRoom) {
            setStatus(textRoom.ready ? 'Keep EC Lyrics open while people are viewing.' : 'Creating Broadcast link…');
        } else {
            setStatus(latestText ? '' : 'Choose where the current Text preview should go.');
        }
    }
    window.eclyricsOpenTextBroadcast = openDialog;
    if (!elements.open || !elements.dialog) return;
    elements.open.addEventListener('click', openDialog);
    elements.close?.addEventListener('click', closeDialog);
    elements.backdrop?.addEventListener('click', closeDialog);
    elements.dialog.addEventListener('keydown', event => {
        if (event.key === 'Escape') { event.preventDefault(); closeDialog(); }
    });
    elements.copy?.addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(elements.link.value);
            setStatus('Broadcast link copied.');
        } catch {
            elements.link.focus();
            elements.link.select();
            setStatus('Select and copy the link above.', true);
        }
    });
    elements.revoke?.addEventListener('click', () => revoke());
    elements.apply?.addEventListener('click', () => void applySelectedOutputs());
    elements.ndiStop?.addEventListener('click', () => void stopNdiOutput());
    [elements.externalSelected, elements.ndiSelected, elements.linkSelected].forEach(element => {
        element?.addEventListener('change', updateControls);
    });
    elements.ndiRuntimeLink?.addEventListener('click', (event) => {
        if (!tauriBridge?.isTauri) return;
        event.preventDefault();
        void tauriBridge.openNdiRuntimePage().catch(() => {
            setNdiStatus('Could not open the NDI page. Visit ndi.video in your browser.', true);
        });
    });
    updateControls();
    updateNdiControls();
})();
