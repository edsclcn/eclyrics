(function () {
    if (window.__TAURI_INTERNALS__) {
        document.getElementById('share-text-prompt-btn')?.remove();
        document.getElementById('share-text-prompt-dialog')?.remove();
        return;
    }

    const MAX_PROMPT_HTML_LENGTH = 100_000;
    const pages = {
        text: 'share-prompter.html',
        image: 'share-image-prompter.html',
        video: 'share-video-prompter.html',
    };
    const elements = {
        open: document.getElementById('share-text-prompt-btn'),
        dialog: document.getElementById('share-text-prompt-dialog'),
        close: document.getElementById('share-text-prompt-close'),
        backdrop: document.getElementById('share-text-prompt-backdrop'),
        create: document.getElementById('share-text-prompt-create'),
        copy: document.getElementById('share-text-prompt-copy'),
        revoke: document.getElementById('share-text-prompt-revoke'),
        link: document.getElementById('share-text-prompt-link'),
        status: document.getElementById('share-text-prompt-status'),
    };

    let user = null;
    const rooms = new Map();
    let latestText = null;
    let publishTimer = 0;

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

    function setStatus(message, isError = false) {
        if (!elements.status) return;
        elements.status.textContent = message;
        elements.status.setAttribute('aria-live', isError ? 'assertive' : 'polite');
        elements.status.classList.toggle('is-error', isError);
    }

    function updateControls() {
        if (!elements.open || !elements.dialog) return;
        const textRoom = rooms.get('text');
        const activeText = Boolean(textRoom?.ready);
        elements.open.disabled = !user;
        elements.create.hidden = activeText;
        elements.create.disabled = !user || !latestText || Boolean(textRoom);
        elements.copy.hidden = !activeText;
        elements.revoke.hidden = !activeText;
        elements.link.hidden = !activeText;
        elements.link.value = activeText ? createShareUrl(pages.text) : '';
    }

    function notify(kind, message) {
        updateControls();
        document.dispatchEvent(new CustomEvent('eclyrics-prompt-share-changed', { detail: { kind, message } }));
    }

    function closeRoom(session, message = '') {
        if (!session || rooms.get(session.kind) !== session) return;
        rooms.delete(session.kind);
        if (session.kind === 'text') {
            window.clearTimeout(publishTimer);
            publishTimer = 0;
        }
        session.host?.close();
        if (session.kind === 'text' && message) setStatus(message);
        notify(session.kind, message);
    }

    function closeAllRooms(message = '') {
        for (const session of rooms.values()) closeRoom(session, message);
    }

    async function ensureShare(kind) {
        if (!Object.hasOwn(pages, kind)) throw new Error('Choose a prompt to share.');
        const owner = user;
        if (typeof owner?.getIdToken !== 'function') throw new Error('Sign in with Google before sharing a prompt.');
        if (rooms.has(kind)) throw new Error('A link for this prompt is already active. Revoke it before creating another one.');
        const endpoint = window.eclyricsPromptShareEndpoint;
        const transport = window.eclyricsPromptRTC;
        if (!endpoint || !transport) throw new Error('Prompt sharing is temporarily unavailable.');

        const session = { kind, host: null, latest: null, ready: false };
        rooms.set(kind, session);
        notify(kind);
        try {
            const idToken = await owner.getIdToken();
            if (rooms.get(kind) !== session || user?.uid !== owner.uid) throw new Error('Sharing was canceled.');
            const host = await transport.createHost({
                endpoint,
                idToken,
                onEnded: () => closeRoom(session, 'Sharing ended. Create a new link to share again.'),
            });
            if (rooms.get(kind) !== session || user?.uid !== owner.uid) {
                host.close();
                throw new Error('Sharing was canceled.');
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
        if (session?.kind === 'text' && session.ready && !publishTimer && stateChanged(session.latest, next)) {
            publishTimer = window.setTimeout(() => {
                publishTimer = 0;
                if (rooms.get('text') !== session || !stateChanged(session.latest, latestText)) return;
                try { publishState(latestText); }
                catch { closeRoom(session, 'Sharing ended. Create a new link to share again.'); }
            }, 100);
        }
        if (firstText) updateControls();
    }

    async function createTextShare() {
        if (!latestText || rooms.has('text')) return;
        let token;
        setStatus('Creating link…');
        try {
            token = await ensureShare('text');
            publishState(latestText);
            setStatus('Link ready. Keep this tab open while people are viewing.');
        } catch (error) {
            if (token) revoke(token);
            setStatus(error?.message || 'Could not create the link. Try again.', true);
        }
    }

    async function uploadAsset(blob, role, mimeType, kind = 'video') {
        const session = rooms.get(kind);
        if (!session?.host || !['image', 'video'].includes(session.kind)) throw new Error('The prompt link has ended.');
        const maximum = role === 'font' ? 10 * 1024 * 1024 : 64 * 1024 * 1024;
        if (!['media', 'font'].includes(role) || !(blob instanceof Blob) || !blob.size || blob.size > maximum) {
            throw new Error('This file exceeds the sharing limit or is invalid.');
        }
        const result = await session.host.storeAsset(blob, role, mimeType);
        if (rooms.get(kind) !== session) throw new Error('The prompt link has ended.');
        return result;
    }

    function createShareUrl(viewerPage) {
        const kind = Object.keys(pages).find(key => pages[key] === viewerPage);
        const session = rooms.get(kind);
        if (!session?.ready) throw new Error('Create a link for this prompt first.');
        const url = new URL('/' + viewerPage, window.location.origin);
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
        closeRoom(session, 'Share link revoked.');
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
        elements.open.focus();
    }

    window.eclyricsPromptSharing = { ensureShare, publishState, uploadAsset, createShareUrl, getShareState, revoke, publishPrompterSync };

    document.addEventListener('eclyrics-auth-changed', event => onAuth(event.detail?.user));
    if (window.__eclyricsAuth?.ready) onAuth(window.__eclyricsAuth.user);
    window.addEventListener('pagehide', () => closeAllRooms());

    if (!elements.open || !elements.dialog) return;
    elements.open.addEventListener('click', () => {
        elements.dialog.hidden = false;
        updateControls();
        const textRoom = rooms.get('text');
        if (textRoom) {
            setStatus(textRoom.ready ? 'Keep this tab open while people are viewing.' : 'Creating link…');
        } else {
            setStatus(latestText ? '' : 'Open the Text prompter with lyrics before creating a link.');
        }
    });
    elements.close?.addEventListener('click', closeDialog);
    elements.backdrop?.addEventListener('click', closeDialog);
    elements.dialog.addEventListener('keydown', event => {
        if (event.key === 'Escape') { event.preventDefault(); closeDialog(); }
    });
    elements.create?.addEventListener('click', () => void createTextShare());
    elements.copy?.addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(elements.link.value);
            setStatus('Link copied.');
        } catch {
            elements.link.focus();
            elements.link.select();
            setStatus('Select and copy the link above.', true);
        }
    });
    elements.revoke?.addEventListener('click', () => revoke());
    updateControls();
})();
