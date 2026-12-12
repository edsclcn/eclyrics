(function () {
    const api = window.eclyricsVideoLyrics, renderer = window.eclyricsVideoStage;
    if (!api || !renderer) return;
    function isBackgroundPlaybackError(message) { return /background|video.*(?:playback|could not play|could not start)/i.test(message); }
    const previewHost = document.getElementById('video-lyrics-preview-stage');
    const stage = renderer.create(previewHost, message => {
        if (isBackgroundPlaybackError(message)) api.backgroundStatus?.(message, true);
        else api.status(message, true);
    });
    let popup = null, ready = false, revision = 0, syncRevision = 0, sentBackground = undefined, lastAcknowledged = -1, sentFont = undefined;
    const tauriBridge = window.eclyricsTauriBridge;
    const useNativeOutput = Boolean(tauriBridge?.isTauri);
    const shareButton = document.getElementById('video-lyrics-open');
    const shareDialog = document.getElementById('video-prompt-share-dialog');
    const shareElements = {
        close: document.getElementById('video-prompt-share-close'),
        backdrop: document.getElementById('video-prompt-share-backdrop'),
        copy: document.getElementById('video-prompt-share-copy'),
        revoke: document.getElementById('video-prompt-share-revoke'),
        link: document.getElementById('video-prompt-share-link'),
        status: document.getElementById('video-prompt-share-status'),
        externalSelected: document.getElementById('video-broadcast-select-display'),
        ndiSelected: document.getElementById('video-broadcast-select-ndi'),
        linkSelected: document.getElementById('video-broadcast-select-link'),
        apply: document.getElementById('video-broadcast-apply'),
        ndiStop: document.getElementById('video-broadcast-ndi-stop'),
        monitorWrap: document.getElementById('video-broadcast-monitor-wrap'),
        monitor: document.getElementById('video-broadcast-monitor'),
        ndiCard: document.getElementById('video-broadcast-ndi-card'),
        ndiName: document.getElementById('video-broadcast-ndi-name'),
        ndiStatus: document.getElementById('video-broadcast-ndi-status'),
        ndiRuntimeLink: document.getElementById('video-broadcast-ndi-runtime'),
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
    let pendingShareSnapshot = null;
    let sharePumpRunning = false;
    let sharePumpPromise = Promise.resolve();
    let shareLastSignature = '';
    let shareLastSentAt = 0;
    let shareLastError = '';
    let sharePlaybackTick = 0;
    let ndiActive = false, ndiSessionId = null, externalActive = false, chooserStateTimer = 0;
    let ndiFrameExporter = null, ndiFrameReady = false;
    const ndiDiagnosticsControls = useNativeOutput && tauriBridge.isWindows
        ? tauriBridge.mountNdiDiagnosticsControls('video', shareElements.ndiCard, () => ({ active: ndiActive, sessionId: ndiSessionId }))
        : null;

    function promptSharing() { return window.eclyricsPromptSharing; }
    function shareStatus(message, error = false) {
        if (!shareElements.status) return;
        shareElements.status.textContent = message;
        shareElements.status.setAttribute('aria-live', error ? 'assertive' : 'polite');
        shareElements.status.classList.toggle('is-error', error);
        shareElements.status.style.color = error ? 'var(--danger, #e11d48)' : '';
    }
    function liveNdiStatus(output) {
        const { width, height } = output || {};
        const resolution = Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0
            ? ` at ${width} × ${height}`
            : '';
        return `NDI feed is live${resolution}. Select it in vMix or another NDI receiver.`;
    }
    function resetShareAssets(token) {
        shareToken = token || '';
        shareAssets = { token: shareToken, media: new Map(), fonts: new Map() };
        shareLastSignature = '';
        shareLastSentAt = 0;
        pendingShareSnapshot = null;
    }
    function currentShareState() {
        const sharing = promptSharing();
        const remote = sharing?.getShareState?.('video');
        if (!remote?.shareToken && shareToken) {
            shareEnabled = false;
            resetShareAssets('');
            shareElements.link.value = '';
        }
        if (remote?.shareToken && remote.shareToken !== shareToken && remote.activeKind === 'video') {
            resetShareAssets(remote.shareToken);
            shareEnabled = true;
        }
        if (remote?.shareToken && remote.activeKind !== 'video') {
            shareEnabled = false;
            pendingShareSnapshot = null;
        }
        return { sharing, remote: remote || {} };
    }
    function updateShareControls() {
        if (!shareButton || !shareDialog) return;
        const { sharing, remote } = currentShareState();
        const activeVideo = remote.ready && remote.activeKind === 'video';
        shareButton.disabled = !shareSignedIn;
        shareElements.copy.hidden = !activeVideo;
        shareElements.revoke.hidden = !activeVideo;
        shareElements.link.hidden = !activeVideo;
        const link = activeVideo ? sharing.createShareUrl('share-video-prompter.html') : '';
        if (shareElements.link.value !== link) shareElements.link.value = link;
        updateBroadcastControls();
        refreshVideoOutputChoices();
    }
    function openShareDialog() {
        if (!shareDialog) return;
        shareDialog.hidden = false;
        if (!chooserStateTimer) chooserStateTimer = window.setInterval(refreshVideoOutputChoices, 500);
        void loadOutputMonitors();
        updateBroadcastControls();
        const { remote } = currentShareState();
        updateShareControls();
        refreshVideoOutputChoices();
        shareElements.apply.disabled = !shareSignedIn;
        if (remote.activeKind && remote.activeKind !== 'video') shareStatus('Revoke the active Broadcast link before creating another one.');
        else if (remote.ready) shareStatus('Keep EC Lyrics open while people are viewing.');
        else if (remote.creating) shareStatus('Creating Broadcast link…');
        else shareStatus('');
    }
    function closeShareDialog() {
        shareDialog.hidden = true;
        if (chooserStateTimer) { window.clearInterval(chooserStateTimer); chooserStateTimer = 0; }
        shareButton?.focus();
    }
    function setVideoOutputChoice(input, active) {
        if (active) {
            input.checked = true;
            input.disabled = true;
        } else if (input.disabled) {
            input.checked = false;
            input.disabled = false;
        }
        input.nextElementSibling.textContent = active ? 'On' : 'Add';
    }
    function isVideoPromptOpen() {
        return useNativeOutput ? tauriBridge.isVideoOutputOpen() : Boolean(popup && !popup.closed);
    }
    function refreshVideoOutputChoices() {
        if (!shareDialog || shareDialog.hidden) return;
        const textSyncExternal = Boolean(document.querySelector('[data-lyrics-sync-toggle]')?.checked && window.eclyricsIsTextOutputExternal?.());
        const promptOpen = externalActive || textSyncExternal ? isVideoPromptOpen() : false;
        if (externalActive && !promptOpen) externalActive = false;
        setVideoOutputChoice(shareElements.externalSelected, Boolean(promptOpen && (externalActive || textSyncExternal)));
        setVideoOutputChoice(shareElements.ndiSelected, ndiActive);
        const remote = currentShareState().remote;
        setVideoOutputChoice(shareElements.linkSelected, Boolean(remote.ready && remote.activeKind === 'video'));
    }

    function updateBroadcastControls() {
        const desktop = Boolean(useNativeOutput);
        const supported = Boolean(desktop && tauriBridge.isWindows);
        if (shareElements.ndiCard) shareElements.ndiCard.hidden = !supported;
        if (shareElements.monitorWrap) shareElements.monitorWrap.hidden = !desktop;
        if (!supported) { refreshVideoOutputChoices(); return; }
        if (shareElements.ndiStop) shareElements.ndiStop.hidden = !ndiActive;
        if (!ndiActive && !shareElements.ndiStatus.textContent) {
            shareElements.ndiStatus.textContent = 'Ready to send this prompt to an NDI receiver.';
        }
        ndiDiagnosticsControls?.refresh();
        refreshVideoOutputChoices();
    }

    async function loadOutputMonitors() {
        if (!useNativeOutput || !shareElements.monitor) return;
        const currentValue = shareElements.monitor.value;
        try {
            const monitors = await tauriBridge.listOutputMonitors();
            shareElements.monitor.replaceChildren(...monitors.map((monitor, index) => {
                const option = document.createElement('option');
                option.value = String(index);
                option.textContent = `${monitor.name || `Display ${index + 1}`} (${monitor.size.width} × ${monitor.size.height})`;
                return option;
            }));
            if (!monitors.length) {
                const option = document.createElement('option');
                option.value = '';
                option.textContent = 'No displays found';
                shareElements.monitor.append(option);
            } else if (monitors.some((_, index) => String(index) === currentValue)) {
                shareElements.monitor.value = currentValue;
            }
        } catch {
            shareElements.monitor.replaceChildren();
            const option = document.createElement('option');
            option.value = '';
            option.textContent = 'Could not list displays';
            shareElements.monitor.append(option);
        }
    }

    async function openExternalDisplay() {
        if (!popup || popup.closed) {
            const result = openOutputWindow();
            if (result?.ok === false) throw new Error('Could not open the Video prompt.');
        }
        if (useNativeOutput && shareElements.monitor?.value) {
            await new Promise(resolve => window.setTimeout(resolve, 180));
            await tauriBridge.moveOutputToMonitor('video', Number(shareElements.monitor.value));
            await tauriBridge.focusControlWindow();
        }
        externalActive = true;
    }

    async function startVideoNdiOutput() {
        if (ndiActive) return;
        if (!useNativeOutput || !tauriBridge.isWindows) throw new Error('NDI is available in the Windows app.');
        const exporterApi = window.eclyricsNdiFrameExporter;
        if (!previewHost?.querySelector('.video-stage-canvas') || !exporterApi?.create) {
            throw new Error('The Video Lyrics preview is not ready for NDI.');
        }
        let output = null;
        try {
            shareElements.ndiStatus.textContent = 'Starting NDI feed…';
            output = await tauriBridge.startNdiOutput('video', shareElements.ndiName?.value.trim() || 'EC Lyrics - Video', 'controller');
            if (!output?.sessionId) throw new Error('NDI could not start a Video frame session. Try again.');
            ndiActive = true;
            ndiSessionId = output.sessionId;
            ndiFrameReady = false;
            if (!tauriBridge.prepareNdiFrameSession?.('video', output.sessionId)) {
                throw new Error('The Video NDI frame session could not be prepared.');
            }
            ndiFrameExporter = exporterApi.create({
                kind: 'video',
                stage: previewHost,
                onError: error => {
                    if (ndiSessionId !== output.sessionId) return;
                    const message = error?.message || 'EC Lyrics could not render the Video Lyrics preview for NDI.';
                    shareElements.ndiStatus.textContent = message;
                    shareElements.ndiStatus.classList.add('is-error');
                    void stopVideoNdiOutput(message);
                },
            });
            ndiFrameExporter.start(async (pixels, dimensions) => {
                if (ndiSessionId !== output.sessionId) return;
                const result = await tauriBridge.pushNdiFrame('video', output.sessionId, pixels, dimensions);
                if (result === 'sent' && !ndiFrameReady) {
                    ndiFrameReady = true;
                    shareElements.ndiStatus.textContent = liveNdiStatus(output);
                    shareElements.ndiStatus.classList.remove('is-error');
                } else if (result !== 'sent' && result !== 'droppedBusy') {
                    throw new Error('The Video preview frame was not accepted by NDI.');
                }
            }, { fps: 30 });
            await tauriBridge.focusControlWindow();
            updateBroadcastControls();
        } catch (error) {
            const message = typeof error === 'string' ? error : error?.message || 'Could not start the NDI feed.';
            if (ndiSessionId && ndiSessionId === output?.sessionId) await stopVideoNdiOutput(message);
            else {
                shareElements.ndiStatus.textContent = message;
                shareElements.ndiStatus.classList.add('is-error');
            }
            throw error;
        }
    }

    async function stopVideoNdiOutput(errorMessage = '', sessionId = ndiSessionId, stopNative = true) {
        if (!sessionId || (ndiSessionId && ndiSessionId !== sessionId)) return;
        const exporter = ndiFrameExporter;
        ndiFrameExporter = null;
        ndiFrameReady = false;
        await exporter?.stopAndWait?.().catch(() => {});
        await exporter?.destroy?.().catch(() => {});
        tauriBridge.releaseNdiFrameBuffer?.('video', sessionId);
        ndiActive = false;
        ndiSessionId = null;
        let stopError = '';
        if (stopNative) {
            try { await tauriBridge.stopNdiOutput('video'); }
            catch (error) { stopError = error?.message || 'Could not stop the NDI feed cleanly.'; }
        }
        const message = errorMessage || stopError || 'NDI feed stopped.';
        shareElements.ndiStatus.textContent = message;
        shareElements.ndiStatus.classList.toggle('is-error', Boolean(errorMessage || stopError));
        updateBroadcastControls();
    }

    async function applyVideoBroadcastOutputs() {
        if (!shareElements.externalSelected.checked && !shareElements.ndiSelected.checked && !shareElements.linkSelected.checked) {
            shareStatus('Choose at least one output.');
            return;
        }
        shareElements.apply.disabled = true;
        shareStatus('Starting selected outputs…');
        try {
            if (shareElements.externalSelected.checked && !externalActive) await openExternalDisplay();
            if (shareElements.ndiSelected.checked && !ndiActive) await startVideoNdiOutput();
            if (shareElements.linkSelected.checked && !promptSharing()?.getShareState?.('video')?.ready) {
                await createVideoShare();
                if (!promptSharing()?.getShareState?.('video')?.ready) throw new Error('Could not create the Video Broadcast link. Try again.');
            }
            closeShareDialog();
        } catch (error) {
            shareStatus(typeof error === 'string' ? error : error?.message || 'Could not start the selected outputs. Try again.', true);
        } finally {
            shareElements.apply.disabled = !shareSignedIn;
            updateShareControls();
        }
    }

    window.addEventListener('eclyrics-ndi-output-closed', event => {
        const detail = event.detail;
        if (detail?.kind !== 'video' || !ndiSessionId || detail.sessionId !== ndiSessionId) return;
        void stopVideoNdiOutput(detail.message || '', detail.sessionId, false);
    });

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
        if (cache.has(blob)) return cache.get(blob);
        const token = shareToken;
        const response = await promptSharing().uploadAsset(blob, role, mimeType, 'video');
        if (!/^[0-9a-f]{64}$/.test(response?.assetId || '')) throw new Error('Could not add this media to the Broadcast.');
        if (shareToken !== token || !shareEnabled) throw new Error('The Broadcast link ended during media upload.');
        return response.assetId;
    }

    function isLatestShareSnapshot(signature, token) {
        const remote = promptSharing()?.getShareState?.('video');
        return shareLastSignature === signature && shareEnabled && shareToken === token
            && remote?.connected && remote.shareToken === token;
    }

    async function publishShareSnapshot(snapshot) {
        const { sharing, remote } = currentShareState();
        if (!sharing || !remote.shareToken || !shareEnabled || remote.activeKind !== 'video') return;
        if (shareAssets.token !== remote.shareToken) resetShareAssets(remote.shareToken);
        const token = remote.shareToken;
        const signature = shareSignature(snapshot);
        let background = null;
        let mediaAssetId = null;
        const source = snapshot.background;
        if (source) {
            const builtInPath = BUILT_IN_BACKGROUNDS.get(`${source.id}:${source.version}`);
            if (builtInPath) {
                background = { kind: 'builtin', id: source.id, version: source.version };
            } else {
                if (!(source.blob instanceof Blob)) throw new Error('This Video background cannot be added to the Broadcast. Select it again and retry.');
                if (!source.blob.size || source.blob.size > MAX_VIDEO_BYTES) throw new Error('Custom videos in a Broadcast must be 64 MiB or smaller. The local prompter still works.');
                const mimeType = backgroundMime(source);
                if (!mimeType) throw new Error('This custom video format cannot be added to the Broadcast. Use MP4, WebM, or Ogg video.');
                mediaAssetId = await uploadShareAsset('media', source.blob, mimeType);
                if (!isLatestShareSnapshot(signature, token)) return;
                background = { kind: 'custom', id: source.id, version: source.version || '1', name: source.name || 'Custom video' };
            }
        }

        let fontAssetId = null;
        let font = null;
        if (snapshot.font) {
            if (!(snapshot.font.blob instanceof Blob)) throw new Error('The selected custom font cannot be added to the Broadcast. Select it again and retry.');
            if (!snapshot.font.blob.size || snapshot.font.blob.size > 10 * 1024 * 1024) throw new Error('Custom fonts in a Broadcast must be 10 MiB or smaller.');
            const mimeType = snapshot.font.blob.type || 'application/octet-stream';
            fontAssetId = await uploadShareAsset('font', snapshot.font.blob, mimeType);
            if (!isLatestShareSnapshot(signature, token)) return;
            font = { family: snapshot.font.family, name: snapshot.font.name, category: snapshot.font.category };
        }

        if (!isLatestShareSnapshot(signature, token)) return;
        const latest = promptSharing()?.getShareState?.('video');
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
        shareAssets.media.clear();
        shareAssets.fonts.clear();
        if (mediaAssetId) shareAssets.media.set(source.blob, mediaAssetId);
        if (fontAssetId) shareAssets.fonts.set(snapshot.font.blob, fontAssetId);
        shareLastSentAt = Date.now();
        shareLastError = '';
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
                    shareLastError = error?.message || 'Could not update the Video Broadcast.';
                    shareStatus(shareLastError, true);
                }
            }
        })().finally(() => { sharePumpRunning = false; });
        return sharePumpPromise;
    }
    function queueVideoShare(preview, effectiveFontSize, force = false, seek = false) {
        const { remote } = currentShareState();
        if (!remote.shareToken || remote.activeKind !== 'video') return Promise.resolve();
        shareEnabled = true;
        if (remote.shareToken !== shareToken) resetShareAssets(remote.shareToken);
        const snapshot = makeShareSnapshot(preview, effectiveFontSize);
        if (seek) snapshot.playback.seek = true;
        const signature = shareSignature(snapshot);
        if (!force && signature === shareLastSignature
            && (!snapshot.playback.playing || Date.now() - shareLastSentAt < 250)) return Promise.resolve();
        shareLastSignature = signature;
        pendingShareSnapshot = snapshot;
        shareLastError = '';
        return startSharePump();
    }
    async function createVideoShare() {
        const sharing = promptSharing();
        if (!sharing || sharing.getShareState('video').activeKind) return;
        let token;
        shareStatus('Creating Broadcast link…');
        try {
            token = await sharing.ensureShare('video');
            const preview = payload(true);
            const effective = Number.parseFloat(document.querySelector('#video-lyrics-preview-stage .video-stage-lyric')?.style.fontSize) || preview.settings.fontSize;
            await queueVideoShare(preview, effective, true);
            if (shareLastError) throw new Error(shareLastError);
            const latest = sharing.getShareState('video');
            if (latest.shareToken !== token || !latest.ready) throw new Error('Could not create the Video Broadcast link. Try again.');
            shareStatus('Broadcast link ready. Keep EC Lyrics open while people are viewing.');
        } catch (error) {
            if (token) sharing.revoke(token, 'video');
            throw error;
        } finally {
            updateShareControls();
        }
    }
    async function copyVideoShareLink() {
        try { await navigator.clipboard.writeText(shareElements.link.value); shareStatus('Video Broadcast link copied. Viewers do not need Google sign-in.'); }
        catch { shareElements.link.focus(); shareElements.link.select(); shareStatus('Copy was blocked. Select and copy the link above.', true); }
    }
    function revokeVideoShare() {
        const sharing = promptSharing();
        const remote = sharing?.getShareState?.('video');
        if (!remote?.connected || remote.activeKind !== 'video' || !remote.shareToken) return;
        sharing.revoke(remote.shareToken, 'video');
    }
    function initVideoShare() {
        if (!shareButton || !shareDialog) return;
        shareButton.addEventListener('click', openShareDialog);
        shareElements.close?.addEventListener('click', closeShareDialog);
        shareElements.backdrop?.addEventListener('click', closeShareDialog);
        shareElements.copy?.addEventListener('click', () => void copyVideoShareLink());
        shareElements.revoke?.addEventListener('click', revokeVideoShare);
        shareElements.apply?.addEventListener('click', () => void applyVideoBroadcastOutputs());
        shareElements.ndiStop?.addEventListener('click', () => void stopVideoNdiOutput());
        [shareElements.externalSelected, shareElements.ndiSelected, shareElements.linkSelected].forEach(element => {
            element?.addEventListener('change', () => { shareElements.apply.disabled = !shareSignedIn; });
        });
        shareElements.ndiRuntimeLink?.addEventListener('click', event => {
            if (!useNativeOutput) return;
            event.preventDefault();
            void tauriBridge.openNdiRuntimePage().catch(() => {
                shareElements.ndiStatus.textContent = 'Could not open the NDI page. Visit ndi.video in your browser.';
                shareElements.ndiStatus.classList.add('is-error');
            });
        });
        shareDialog.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); closeShareDialog(); } });
        document.addEventListener('eclyrics-auth-changed', event => {
            const user = event.detail?.user;
            shareSignedIn = Boolean(user?.uid && !user.isAnonymous);
            updateShareControls();
        });
        document.addEventListener('eclyrics-prompt-share-changed', event => {
            updateShareControls();
            if (event.detail?.kind === 'video' && event.detail.message) shareStatus(event.detail.message);
        });
        if (window.__eclyricsAuth?.ready) {
            const user = window.__eclyricsAuth.user;
            shareSignedIn = Boolean(user?.uid && !user.isAnonymous);
        }
        shareButton.disabled = !shareSignedIn;
        if (shareElements.apply) shareElements.apply.disabled = !shareSignedIn;
        function sharePlayback(seek = false) {
            if (!shareEnabled) return;
            const preview = payload(true);
            const effective = Number.parseFloat(document.querySelector('#video-lyrics-preview-stage .video-stage-lyric')?.style.fontSize) || preview.settings.fontSize;
            void queueVideoShare(preview, effective, seek, seek);
        }
        function onPlaybackEvent(event) {
            if (event.target.classList?.contains('video-stage-video')) sharePlayback(event.type === 'seeked');
        }
        const playbackEvents = ['playing', 'pause', 'seeked'];
        for (const name of playbackEvents) previewHost?.addEventListener(name, onPlaybackEvent, true);
        window.addEventListener('pagehide', () => {
            for (const name of playbackEvents) previewHost?.removeEventListener(name, onPlaybackEvent, true);
        });
        sharePlaybackTick = window.setInterval(sharePlayback, 250);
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
            ? tauriBridge.openVideoOutput('video-prompter.html?v=20261210-desktop-video-library-fix')
            : window.open('video-prompter.html?v=20261017-video-position-controls', 'eclyricsVideoPrompter', 'popup,width=1280,height=720');
        api.status(popup ? 'Opening video prompter…' : useNativeOutput ? 'Could not open the video prompter.' : 'Allow popups to open the video prompter.', !popup);
        return popup ? { ok: true } : { ok: false, reason: useNativeOutput ? 'native-window-failed' : 'popup-blocked' };
    }
    api.openOutputWindow = openOutputWindow;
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
    const closedCheck = setInterval(() => {
        if (popup && !isVideoPromptOpen()) {
            popup = null;
            ready = false;
            externalActive = false;
            api.status('Video prompter closed.');
            updateShareControls();
        } else if (!shareDialog.hidden) refreshVideoOutputChoices();
    }, 1000);
    initVideoShare();
    window.addEventListener('pagehide', () => { clearInterval(closedCheck); clearInterval(sharePlaybackTick); if (chooserStateTimer) clearInterval(chooserStateTimer); void stopVideoNdiOutput(); stage.destroy(); });
})();
