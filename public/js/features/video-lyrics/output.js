(function () {
    const api = window.eclyricsVideoLyrics, renderer = window.eclyricsVideoStage;
    if (!api || !renderer) return;
    function isBackgroundPlaybackError(message) { return /background|video.*(?:playback|could not play|could not start)/i.test(message); }
    const stage = renderer.create(document.getElementById('video-lyrics-preview-stage'), message => {
        if (isBackgroundPlaybackError(message)) api.backgroundStatus?.(message, true);
        else api.status(message, true);
    });
    let popup = null, ready = false, revision = 0, syncRevision = 0, sentBackground = undefined, lastAcknowledged = -1, sentFont = undefined;
    const tauriBridge = window.eclyricsTauriBridge;
    const useNativeOutput = Boolean(tauriBridge?.isTauri);
    const shareButton = document.getElementById('video-lyrics-share');
    const shareDialog = document.getElementById('video-prompt-share-dialog');
    const shareElements = {
        close: document.getElementById('video-prompt-share-close'),
        backdrop: document.getElementById('video-prompt-share-backdrop'),
        address: document.getElementById('video-prompt-share-address'),
        credential: document.getElementById('video-prompt-share-credential'),
        connect: document.getElementById('video-prompt-share-connect'),
        create: document.getElementById('video-prompt-share-create'),
        copy: document.getElementById('video-prompt-share-copy'),
        revoke: document.getElementById('video-prompt-share-revoke'),
        link: document.getElementById('video-prompt-share-link'),
        status: document.getElementById('video-prompt-share-status'),
    };
    const MAX_VIDEO_BYTES = 64 * 1024 * 1024;
    const VIDEO_MIME_TYPES = new Set(['video/mp4', 'video/ogg', 'video/quicktime', 'video/webm']);
    const BUILT_IN_BACKGROUNDS = new Map([
        ['white-stars:2', 'assets/videos/white-stars.mp4?v=2'],
        ['blue-weightless:1', 'assets/videos/blue-weightless.mp4'],
        ['green-lense-glare:1', 'assets/videos/green-lense-glare.mp4'],
        ['orange-hexagons:1', 'assets/videos/orange-hexagons.mp4'],
        ['pink-hearts:1', 'assets/videos/pink-hearts.mp4'],
        ['purple-fiber:1', 'assets/videos/purple-fiber.mp4'],
        ['purple-lense-glare:1', 'assets/videos/purple-lense-glare.mp4'],
    ]);
    let shareSignedIn = false;
    let shareEnabled = false;
    let shareToken = '';
    let shareRevision = Date.now();
    let shareAssets = { token: '', media: new Map(), fonts: new Map() };
    let lastPublishedSharePayload = null;
    let pendingShareSnapshot = null;
    let sharePumpRunning = false;
    let sharePumpPromise = Promise.resolve();
    let shareLastSignature = '';
    let shareLastSentAt = 0;
    let shareLastError = '';
    let sharePoll = 0;
    let sharePlaybackTick = 0;

    function promptSharing() { return window.eclyricsPromptSharing; }
    function shareStatus(message, error = false) {
        if (!shareElements.status) return;
        shareElements.status.textContent = message;
        shareElements.status.setAttribute('aria-live', error ? 'assertive' : 'polite');
        shareElements.status.classList.toggle('is-error', error);
        shareElements.status.style.color = error ? 'var(--danger, #e11d48)' : '';
    }
    function resetShareAssets(token) {
        shareToken = token || '';
        shareAssets = { token: shareToken, media: new Map(), fonts: new Map() };
        lastPublishedSharePayload = null;
        shareLastSignature = '';
        shareLastSentAt = 0;
        pendingShareSnapshot = null;
    }
    function currentShareState() {
        const sharing = promptSharing();
        const remote = sharing?.getShareState?.();
        if (!remote?.shareToken && shareToken) {
            shareEnabled = false;
            resetShareAssets('');
        }
        if (remote?.shareToken && remote.shareToken !== shareToken && remote.activeKind === 'video') {
            resetShareAssets(remote.shareToken);
            shareEnabled = true;
        }
        if (remote?.shareToken && remote.activeKind !== 'text' && remote.activeKind !== 'video') {
            shareEnabled = false;
            pendingShareSnapshot = null;
        }
        return { sharing, remote: remote || {} };
    }
    function updateShareControls() {
        if (!shareButton || !shareDialog || useNativeOutput) return;
        const { sharing, remote } = currentShareState();
        const activeVideo = Boolean(remote.shareToken && remote.activeKind === 'video');
        const activeOther = Boolean(remote.shareToken && !activeVideo);
        if (activeVideo) shareEnabled = true;
        shareButton.disabled = !shareSignedIn;
        shareElements.connect.hidden = Boolean(remote.connected);
        shareElements.connect.disabled = !shareSignedIn || Boolean(remote.connected);
        shareElements.address.disabled = Boolean(remote.connected);
        shareElements.credential.disabled = Boolean(remote.connected);
        shareElements.create.hidden = !remote.connected || Boolean(remote.shareToken);
        shareElements.create.disabled = !shareSignedIn || !remote.connected || Boolean(remote.shareToken);
        shareElements.copy.hidden = !activeVideo;
        shareElements.copy.disabled = !activeVideo;
        shareElements.revoke.hidden = !activeVideo;
        shareElements.revoke.disabled = !activeVideo || !remote.connected;
        shareElements.link.hidden = !activeVideo;
        if (activeVideo && sharing) {
            try { shareElements.link.value = sharing.createShareUrl('share-video-prompter.html'); }
            catch { shareElements.link.value = ''; shareElements.link.hidden = true; }
        }
        if (activeOther && shareDialog.hidden === false) {
            shareElements.create.hidden = true;
        }
    }
    function openShareDialog() {
        if (!shareDialog) return;
        shareDialog.hidden = false;
        updateShareControls();
        const { remote } = currentShareState();
        if (!shareSignedIn) shareStatus('Sign in with Google before sharing a Video prompt.', true);
        else if (remote.shareToken && remote.activeKind !== 'video') {
            shareStatus(`The helper already has an active ${remote.activeKind || 'prompt'} share. Revoke it in that prompt’s dialog before starting a Video share.`, true);
        } else if (remote.shareToken) shareStatus('Video link active until revoked or the helper stops · up to two viewers can connect.');
        else if (remote.connected) shareStatus('Helper connected. Choose Create link to share the current Video prompt.');
        else shareStatus('Run the helper on this PC, enter its private address and one-time credential, then connect.');
    }
    function closeShareDialog() { shareDialog.hidden = true; shareButton?.focus(); }

    function backgroundMime(background) {
        const declared = String(background?.blob?.type || '').split(';', 1)[0].trim().toLowerCase();
        if (VIDEO_MIME_TYPES.has(declared)) return declared;
        const extension = String(background?.name || '').toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
        return ({ mp4: 'video/mp4', ogg: 'video/ogg', ogv: 'video/ogg', mov: 'video/quicktime', webm: 'video/webm' })[extension] || '';
    }
    function makeShareSnapshot(preview, effectiveFontSize) {
        const playback = stage.getPlaybackState();
        const font = window.eclyricsVideoFonts?.descriptor(preview.settings.fontFamily) || null;
        return {
            text: preview.text,
            settings: { ...preview.settings },
            effectiveFontSize,
            background: preview.background || null,
            font,
            playback: {
                currentTime: Number.isFinite(playback.currentTime) ? Math.max(0, playback.currentTime) : 0,
                sentAt: Date.now(),
                playing: playback.playing === true,
                playbackRate: Number.isFinite(preview.settings.playbackRate) ? preview.settings.playbackRate : 1,
            },
        };
    }
    function shareSignature(snapshot) {
        return JSON.stringify({
            text: snapshot.text,
            settings: snapshot.settings,
            effectiveFontSize: snapshot.effectiveFontSize,
            backgroundId: snapshot.background?.id || '',
            backgroundVersion: snapshot.background?.version || '',
            fontFamily: snapshot.settings.fontFamily,
            playing: snapshot.playback.playing,
            playbackRate: snapshot.playback.playbackRate,
        });
    }
    async function uploadShareAsset(role, blob, mimeType) {
        const cache = role === 'font' ? shareAssets.fonts : shareAssets.media;
        if (cache.has(blob)) return { assetId: cache.get(blob), uploaded: false };
        const token = shareToken;
        const response = await promptSharing().uploadAsset(blob, role, mimeType);
        if (!/^[0-9a-f]{64}$/.test(response?.assetId || '')) throw new Error('The helper returned an invalid media address.');
        if (shareToken !== token || !shareEnabled) throw new Error('The share ended during media upload.');
        cache.set(blob, response.assetId);
        return { assetId: response.assetId, uploaded: true };
    }

    function isLatestShareSnapshot(signature, token) {
        const remote = promptSharing()?.getShareState?.();
        return shareLastSignature === signature && shareEnabled && shareToken === token
            && remote?.connected && remote.shareToken === token;
    }

    function cleanupStaleShareAssets(snapshot, token, staleAssets) {
        if (!staleAssets.length || !shareEnabled || shareToken !== token) return;
        const remote = promptSharing()?.getShareState?.();
        if (!remote?.connected || remote.shareToken !== token) return;
        staleAssets.forEach(({ role, blob }) => {
            (role === 'font' ? shareAssets.fonts : shareAssets.media).delete(blob);
        });
        if (!lastPublishedSharePayload) {
            const settings = { ...snapshot.settings };
            if (!window.eclyricsVideoFonts.allowedFamilies.includes(settings.fontFamily)) settings.fontFamily = 'Satoshi';
            lastPublishedSharePayload = {
                kind: 'video',
                revision: Math.max(Date.now(), shareRevision + 1),
                text: snapshot.text,
                settings,
                effectiveFontSize: settings.fontSize,
                background: null,
                mediaAssetId: null,
                font: null,
                fontAssetId: null,
                playback: snapshot.playback,
            };
        }
        promptSharing().publishState(lastPublishedSharePayload);
        shareRevision = Math.max(shareRevision, lastPublishedSharePayload.revision);
    }

    function retainOnlyCurrentAsset(cache, blob) {
        const assetId = blob instanceof Blob ? cache.get(blob) : null;
        cache.clear();
        if (assetId) cache.set(blob, assetId);
    }

    async function publishShareSnapshot(snapshot) {
        const { sharing, remote } = currentShareState();
        if (!sharing || !remote.shareToken || (!shareEnabled && remote.activeKind !== 'video')) return;
        if (remote.activeKind !== 'video' && remote.activeKind !== 'text') return;
        if (shareAssets.token !== remote.shareToken) resetShareAssets(remote.shareToken);
        const token = remote.shareToken;
        const signature = shareSignature(snapshot);
        const staleAssets = [];
        let background = null;
        let mediaAssetId = null;
        const source = snapshot.background;
        if (source) {
            const builtInPath = BUILT_IN_BACKGROUNDS.get(`${source.id}:${source.version}`);
            if (builtInPath) {
                background = { kind: 'builtin', id: source.id, version: source.version };
            } else {
                if (!(source.blob instanceof Blob)) throw new Error('This Video background cannot be shared. Select it again and retry.');
                if (!source.blob.size || source.blob.size > MAX_VIDEO_BYTES) throw new Error('Shared custom videos must be 64 MiB or smaller. The local prompter still works.');
                const mimeType = backgroundMime(source);
                if (!mimeType) throw new Error('This custom video format cannot be shared. Use MP4, WebM, or Ogg video.');
                shareStatus('Uploading the custom Video background to the local helper…');
                const uploaded = await uploadShareAsset('media', source.blob, mimeType);
                mediaAssetId = uploaded.assetId;
                if (uploaded.uploaded) staleAssets.push({ role: 'media', blob: source.blob });
                if (!isLatestShareSnapshot(signature, token)) { cleanupStaleShareAssets(snapshot, token, staleAssets); return; }
                background = { kind: 'custom', id: source.id, version: source.version || '1', name: source.name || 'Custom video' };
            }
        }

        let fontAssetId = null;
        let font = null;
        if (snapshot.font) {
            if (!(snapshot.font.blob instanceof Blob)) throw new Error('The selected custom font cannot be shared. Select it again and retry.');
            if (!snapshot.font.blob.size || snapshot.font.blob.size > 10 * 1024 * 1024) throw new Error('Shared custom fonts must be 10 MiB or smaller.');
            const mimeType = snapshot.font.blob.type || 'application/octet-stream';
            shareStatus('Uploading the selected custom font to the local helper…');
            const uploaded = await uploadShareAsset('font', snapshot.font.blob, mimeType);
            fontAssetId = uploaded.assetId;
            if (uploaded.uploaded) staleAssets.push({ role: 'font', blob: snapshot.font.blob });
            if (!isLatestShareSnapshot(signature, token)) { cleanupStaleShareAssets(snapshot, token, staleAssets); return; }
            font = { family: snapshot.font.family, name: snapshot.font.name, category: snapshot.font.category };
        }

        if (!isLatestShareSnapshot(signature, token)) { cleanupStaleShareAssets(snapshot, token, staleAssets); return; }
        const latest = promptSharing()?.getShareState?.();
        if (!latest?.connected || latest.shareToken !== token) return;
        shareRevision = Math.max(Date.now(), shareRevision + 1);
        const nextState = {
            kind: 'video',
            revision: shareRevision,
            text: snapshot.text,
            settings: snapshot.settings,
            effectiveFontSize: snapshot.effectiveFontSize,
            background,
            mediaAssetId,
            font,
            fontAssetId,
            playback: snapshot.playback,
        };
        sharing.publishState(nextState);
        lastPublishedSharePayload = nextState;
        retainOnlyCurrentAsset(shareAssets.media, background?.kind === 'custom' ? source?.blob : null);
        retainOnlyCurrentAsset(shareAssets.fonts, fontAssetId ? snapshot.font?.blob : null);
        shareLastSentAt = Date.now();
        shareLastError = '';
        shareStatus('Video link active until revoked or the helper stops · up to two viewers can connect.');
        updateShareControls();
    }
    function startSharePump() {
        if (sharePumpRunning) return sharePumpPromise;
        sharePumpRunning = true;
        sharePumpPromise = (async () => {
            while (pendingShareSnapshot) {
                const current = pendingShareSnapshot;
                pendingShareSnapshot = null;
                try { await publishShareSnapshot(current); }
                catch (error) {
                    shareLastError = error?.message || 'Could not update the Video share.';
                    shareStatus(shareLastError, true);
                }
            }
        })().finally(() => { sharePumpRunning = false; });
        return sharePumpPromise;
    }
    function queueVideoShare(preview, effectiveFontSize, force = false) {
        if (useNativeOutput) return Promise.resolve();
        const { remote } = currentShareState();
        if (!remote.shareToken || (remote.activeKind !== 'video' && !shareEnabled)) return Promise.resolve();
        if (remote.activeKind === 'video') shareEnabled = true;
        if (remote.shareToken !== shareToken) resetShareAssets(remote.shareToken);
        const snapshot = makeShareSnapshot(preview, effectiveFontSize);
        const signature = shareSignature(snapshot);
        if (!force && signature === shareLastSignature
            && (!snapshot.playback.playing || Date.now() - shareLastSentAt < 250)) return Promise.resolve();
        shareLastSignature = signature;
        pendingShareSnapshot = snapshot;
        shareLastError = '';
        return startSharePump();
    }
    async function connectVideoShare() {
        const sharing = promptSharing();
        if (!sharing) { shareStatus('Video sharing is not available in this app build.', true); return; }
        shareElements.connect.disabled = true;
        shareStatus('Connecting to the helper… allow the browser’s local-network prompt if it appears.');
        try {
            await sharing.connectAndWait(shareElements.address.value, shareElements.credential.value);
            const remote = sharing.getShareState();
            updateShareControls();
            if (remote.shareToken && remote.activeKind === 'video') {
                resetShareAssets(remote.shareToken);
                shareEnabled = true;
                shareStatus('Reconnected to the active Video share. The link is still available.');
                const preview = payload(true);
                const effective = Number.parseFloat(document.querySelector('#video-lyrics-preview-stage .video-stage-lyric')?.style.fontSize) || preview.settings.fontSize;
                await queueVideoShare(preview, effective, true);
            } else if (remote.shareToken) {
                shareStatus(`The helper already has an active ${remote.activeKind || 'prompt'} share. Revoke it in that prompt’s dialog before starting a Video share.`, true);
            } else {
                shareStatus('Helper connected. Choose Create link to share the current Video prompt.');
            }
        } catch (error) {
            shareStatus(error?.message || 'Could not connect to the helper. Check its address, credential, and browser local-network permission.', true);
        }
        updateShareControls();
    }
    async function createVideoShare() {
        const sharing = promptSharing();
        const remote = sharing?.getShareState?.();
        if (!sharing || !remote?.connected) { shareStatus('Connect to the helper before creating a link.', true); return; }
        if (remote.shareToken && remote.activeKind !== 'video') {
            shareStatus(`The helper already has an active ${remote.activeKind || 'prompt'} share. Revoke it in that prompt’s dialog first.`, true);
            return;
        }
        let createdToken = '';
        try {
            if (!remote.shareToken) createdToken = await sharing.ensureShare();
            const current = sharing.getShareState();
            if (current.shareToken !== (createdToken || remote.shareToken)) throw new Error('The helper share changed before the Video prompt could be sent.');
            resetShareAssets(current.shareToken);
            shareEnabled = true;
            const preview = payload(true);
            const effective = Number.parseFloat(document.querySelector('#video-lyrics-preview-stage .video-stage-lyric')?.style.fontSize) || preview.settings.fontSize;
            await queueVideoShare(preview, effective, true);
            if (shareLastError) throw new Error(shareLastError);
            const latest = sharing.getShareState();
            if (latest.activeKind !== 'video' || !latest.shareToken) throw new Error('The helper did not accept the Video prompt.');
            shareElements.link.value = sharing.createShareUrl('share-video-prompter.html');
            shareElements.link.hidden = false;
            shareStatus(createdToken ? 'Video link created. Copy it to share with up to two viewers.' : 'Video prompt updated for the active share link.');
        } catch (error) {
            if (createdToken) {
                sharing.revoke();
                shareEnabled = false;
                resetShareAssets('');
            }
            shareStatus(error?.message || 'Could not create the Video share. Check the helper connection and try again.', true);
        }
        updateShareControls();
    }
    async function copyVideoShareLink() {
        try { await navigator.clipboard.writeText(shareElements.link.value); shareStatus('Video share link copied. Viewers do not need Google sign-in.'); }
        catch { shareElements.link.focus(); shareElements.link.select(); shareStatus('Copy was blocked. Select and copy the link above.', true); }
    }
    function revokeVideoShare() {
        const sharing = promptSharing();
        const remote = sharing?.getShareState?.();
        if (!remote?.connected || remote.activeKind !== 'video' || !remote.shareToken) return;
        shareEnabled = false;
        pendingShareSnapshot = null;
        sharing.revoke();
        shareStatus('Revoking the Video link…');
        const startedAt = Date.now();
        const confirm = () => {
            const current = sharing.getShareState();
            updateShareControls();
            if (!current.shareToken) {
                resetShareAssets('');
                shareEnabled = false;
                shareStatus('Video share link revoked.');
            } else if (Date.now() - startedAt < 5000) window.setTimeout(confirm, 150);
            else shareStatus('Revoke request sent. Viewers disconnect when the helper confirms it.');
        };
        window.setTimeout(confirm, 150);
    }
    function initVideoShare() {
        if (!shareButton || !shareDialog) return;
        if (useNativeOutput) { shareButton.remove(); shareDialog.remove(); return; }
        shareButton.addEventListener('click', openShareDialog);
        shareElements.close?.addEventListener('click', closeShareDialog);
        shareElements.backdrop?.addEventListener('click', closeShareDialog);
        shareElements.connect?.addEventListener('click', () => void connectVideoShare());
        shareElements.create?.addEventListener('click', () => void createVideoShare());
        shareElements.copy?.addEventListener('click', () => void copyVideoShareLink());
        shareElements.revoke?.addEventListener('click', revokeVideoShare);
        shareDialog.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); closeShareDialog(); } });
        document.addEventListener('eclyrics-auth-changed', event => {
            const user = event.detail?.user;
            shareSignedIn = Boolean(user?.uid && !user.isAnonymous);
            updateShareControls();
        });
        if (window.__eclyricsAuth?.ready) {
            const user = window.__eclyricsAuth.user;
            shareSignedIn = Boolean(user?.uid && !user.isAnonymous);
        }
        shareButton.disabled = !shareSignedIn;
        sharePoll = window.setInterval(() => {
            if (!shareDialog.hidden) updateShareControls();
        }, 500);
        sharePlaybackTick = window.setInterval(() => {
            if (!shareEnabled) {
                const remote = promptSharing()?.getShareState?.();
                if (remote?.shareToken && remote.activeKind === 'video') {
                    resetShareAssets(remote.shareToken);
                    shareEnabled = true;
                }
            }
            if (!shareEnabled) return;
            const preview = payload(true);
            const effective = Number.parseFloat(document.querySelector('#video-lyrics-preview-stage .video-stage-lyric')?.style.fontSize) || preview.settings.fontSize;
            void queueVideoShare(preview, effective);
        }, 250);
    }
    function payload(includeBackground) {
        const state = api.getState();
        const value = { revision: ++revision, text: state.outputBlanked ? '' : state.live?.text || '', settings: { ...state.settings } };
        if (includeBackground) value.background = state.background;
        return value;
    }
    async function sync() {
        const currentSync = ++syncRevision;
        const preview = payload(true);
        if (!await stage.update(preview) || currentSync !== syncRevision) return;
        const effectiveFontSize = Number.parseFloat(document.querySelector('#video-lyrics-preview-stage .video-stage-lyric')?.style.fontSize) || preview.settings.fontSize;
        void queueVideoShare(preview, effectiveFontSize);
        if (!popup || popup.closed || !ready) return;
        const includeBackground = sentBackground !== preview.background;
        const output = { ...preview };
        output.effectiveFontSize = effectiveFontSize;
        if (sentFont !== preview.settings.fontFamily) output.font = window.eclyricsVideoFonts?.descriptor(preview.settings.fontFamily);
        sentFont = preview.settings.fontFamily;
        if (!includeBackground) delete output.background;
        if (useNativeOutput) popup.postMessage({ type: 'state', payload: output });
        else popup.postMessage({ channel: renderer.CHANNEL, type: 'state', payload: output }, location.origin);
        sentBackground = preview.background;
    }
    api.subscribe(sync); sync();
    function openOutputWindow() {
        void window.eclyricsVideoBackgrounds?.ensureDefault?.();
        if (popup && !popup.closed) { popup.focus(); sync(); return { ok: true }; }
        ready = false; sentFont = undefined; sentBackground = undefined; lastAcknowledged = -1;
        popup = useNativeOutput
            ? tauriBridge.openVideoOutput('video-prompter.html?v=20261208-tauri-video-output')
            : window.open('video-prompter.html?v=20261017-video-position-controls', 'eclyricsVideoPrompter', 'popup,width=1280,height=720');
        api.status(popup ? 'Opening video prompter…' : useNativeOutput ? 'Could not open the video prompter.' : 'Allow popups to open the video prompter.', !popup);
        return popup ? { ok: true } : { ok: false, reason: useNativeOutput ? 'native-window-failed' : 'popup-blocked' };
    }
    api.openOutputWindow = openOutputWindow;
    api.panel.addEventListener('video-lyrics-open', openOutputWindow);
    function handleOutputMessage(message) {
        if (!message || typeof message !== 'object') return;
        if (message.type === 'ready') { ready = true; sentFont = undefined; sentBackground = undefined; api.status('Video prompter connected.'); sync(); }
        else if (message.type === 'ack' && Number.isSafeInteger(message.revision) && message.revision > lastAcknowledged && message.revision <= revision) lastAcknowledged = message.revision;
        else if (message.type === 'error' && typeof message.message === 'string') {
            const error = message.message.slice(0, 300);
            if (isBackgroundPlaybackError(error)) api.backgroundStatus?.(error, true);
            else api.status(error, true);
        }
        else if (message.type === 'playback-started') api.backgroundStatus?.('', false);
        else if (message.type === 'advance' && [1, -1].includes(message.delta)) api.advance(message.delta);
    }
    if (useNativeOutput) tauriBridge.onVideoOutputMessage(handleOutputMessage);
    else window.addEventListener('message', event => {
        if (event.origin !== location.origin || event.source !== popup || event.data?.channel !== renderer.CHANNEL) return;
        handleOutputMessage(event.data);
    });
    const closedCheck = setInterval(() => { if (popup?.closed) { popup = null; ready = false; api.status('Video prompter closed.'); } }, 1000);
    initVideoShare();
    window.addEventListener('pagehide', () => { clearInterval(closedCheck); clearInterval(sharePoll); clearInterval(sharePlaybackTick); stage.destroy(); });
})();
