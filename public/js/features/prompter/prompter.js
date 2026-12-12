const TOP_SPEED = 6.5;
const SPEED_CONTROL = 0.1;
const DEFAULT_SCROLL_SPEED = 0.5;
/** Logical stage size — fixed regardless of browser zoom or popup window resize. */
const STAGE_VW = 1920;
const STAGE_VH = 1080;
const DEFAULT_PROMPTER_WIDTH_PX = 1444;
const PROMPTER_READING_MARKER_STORAGE_KEY = 'eclyrics-prompter-reading-marker-ratio';
const PROMPTER_READING_MARKER_MIN = 0.1;
const PROMPTER_READING_MARKER_MAX = 0.9;
const PROMPTER_POSITION_SCAN_INTERVAL_MS = 90;
function clampPrompterReadingMarkerRatio(value) {
    return Math.max(PROMPTER_READING_MARKER_MIN, Math.min(PROMPTER_READING_MARKER_MAX, Number(value)));
}
function readPrompterReadingMarkerRatio() {
    try {
        const stored = localStorage.getItem(PROMPTER_READING_MARKER_STORAGE_KEY);
        if (stored !== null && stored.trim() !== '' && Number.isFinite(Number(stored))) {
            return clampPrompterReadingMarkerRatio(stored);
        }
    } catch (e) {
        /* Keep the default when storage is unavailable. */
    }
    return 0.5;
}
let prompterReadingMarkerRatio = readPrompterReadingMarkerRatio();
/** Manual scroll: fixed 100px per keypress (including hold key-repeat); not scaled by scroll speed. */
const KEYBOARD_ARROW_SCROLL_PX = 100;
const WHEEL_SCROLL_PX = 50;

function wheelScrollStepPx() {
    return WHEEL_SCROLL_PX;
}

function handleManualScrollShortcut(code) {
    const dir = code === 'ArrowUp' ? 1 : -1;
    applyPrompterScrollBy(dir * KEYBOARD_ARROW_SCROLL_PX);
}

function readPrompterFontSizePx() {
    const inline = parseFloat(prompterContent?.style?.fontSize);
    if (!Number.isNaN(inline) && inline > 0) return inline;
    const stored = parseFloat(sessionStorage.getItem('fontSize'));
    if (!Number.isNaN(stored) && stored > 0) return stored;
    return 138;
}

function readPrompterWidthPx() {
    const inline = parseFloat(prompterContent?.style?.width);
    if (!Number.isNaN(inline) && inline > 0) return inline;
    const stored = parseFloat(sessionStorage.getItem('prompterWidth'));
    if (!Number.isNaN(stored) && stored > 0) return stored;
    return DEFAULT_PROMPTER_WIDTH_PX;
}

function setPrompterFontSizePx(px) {
    const next = Math.max(8, Math.round(px));
    prompterContent.style.fontSize = `${next}px`;
    sessionStorage.setItem('fontSize', String(next));
    localStorage.setItem('eclyrics-prompter-fontSize', String(next));
    return next;
}

function setPrompterWidthPx(px) {
    const next = Math.round(px);
    prompterContent.style.width = `${next}px`;
    sessionStorage.setItem('prompterWidth', String(next));
    localStorage.setItem('eclyrics-prompter-width', String(next));
    return next;
}

/** Counter browser page zoom so stage metrics stay at logical 1920×1080 px. */
function applyBrowserZoomCompensation() {
    const scale = window.visualViewport?.scale;
    if (!scale || Math.abs(scale - 1) < 0.001) {
        document.documentElement.style.zoom = '';
        return;
    }
    document.documentElement.style.zoom = String(1 / scale);
}

function initPrompterViewportLock() {
    applyBrowserZoomCompensation();
    window.visualViewport?.addEventListener('resize', applyBrowserZoomCompensation);
    window.visualViewport?.addEventListener('scroll', applyBrowserZoomCompensation);
}

/** Sync font/width to localStorage so the main app preview can match the prompter window. */
function syncPreviewMetricsFromSession() {
    const fs = sessionStorage.getItem('fontSize');
    const w = sessionStorage.getItem('prompterWidth');
    if (fs) localStorage.setItem('eclyrics-prompter-fontSize', fs);
    if (w) localStorage.setItem('eclyrics-prompter-width', w);
}

let prompterBroadcastChannel = null;
try {
    prompterBroadcastChannel = new BroadcastChannel('eclyrics-prompter');
} catch (e) {
    prompterBroadcastChannel = null;
}

/** Cached visual metrics — refreshed on layout/block/theme changes, not every scroll frame. */
let cachedPrompterBroadcast = null;
let lastSemanticPosition = null;
let lastSemanticPositionScanAt = 0;

function refreshCachedPrompterBroadcast() {
    if (!prompterContent) return null;
    const fs = readPrompterFontSizePx();
    const cw = readPrompterWidthPx();
    const guard = typeof EclyricsPrompterSyncGuard !== 'undefined' ? EclyricsPrompterSyncGuard : null;
    const blockHtml = data && data[currentIndex] != null ? String(data[currentIndex]) : '';
    const cs = window.getComputedStyle(prompterContent);
    cachedPrompterBroadcast = {
        fs,
        cw,
        ls: cs.letterSpacing,
        lh: cs.lineHeight,
        theme: getPrompterThemeId(),
        lineupKey: lineupKey || null,
        currentIndex,
        contentFingerprint: guard ? guard.hashString(blockHtml) : null,
    };
    return cachedPrompterBroadcast;
}

function getPrompterThemeId() {
    return sessionStorage.getItem('prompterType') === 'LYRICS_PROMPTER' ? 'lyrics' : 'bw';
}

function getActiveSourceLine() {
    if (!prompterContainer || !prompterContent) return null;

    const stageRect = prompterContainer.getBoundingClientRect();
    const readingMarkerY = stageRect.top + stageRect.height * prompterReadingMarkerRatio;
    const sourceLines = prompterContent.querySelectorAll('[data-prompter-source-line]');

    for (const sourceLine of sourceLines) {
        const lineText = sourceLine.textContent.replace(/\s+/g, ' ').trim();
        if (!lineText) continue;

        const sourceLineIndex = Number(sourceLine.dataset.prompterSourceLine);
        if (!Number.isInteger(sourceLineIndex)) continue;

        for (const rect of sourceLine.getClientRects()) {
            if (rect.width <= 0 || rect.height <= 0) continue;
            if (rect.top <= readingMarkerY && readingMarkerY < rect.bottom) {
                return { lineText, sourceLineIndex };
            }
        }
    }

    return null;
}

function broadcastSemanticPosition(force = false) {
    if (!prompterBroadcastChannel || !prompterContent) return;

    const now = performance.now();
    if (!force && now - lastSemanticPositionScanAt < PROMPTER_POSITION_SCAN_INTERVAL_MS) return;
    lastSemanticPositionScanAt = now;

    const activeLine = getActiveSourceLine();
    const position = {
        type: 'eclyrics-prompter-position',
        lineupKey: lineupKey || null,
        blockIndex: currentIndex,
        sourceLineIndex: activeLine?.sourceLineIndex ?? null,
        lineText: activeLine?.lineText || '',
    };

    if (
        !force &&
        lastSemanticPosition &&
        lastSemanticPosition.lineupKey === position.lineupKey &&
        lastSemanticPosition.blockIndex === position.blockIndex &&
        lastSemanticPosition.sourceLineIndex === position.sourceLineIndex &&
        lastSemanticPosition.lineText === position.lineText
    ) {
        return;
    }

    lastSemanticPosition = position;
    prompterBroadcastChannel.postMessage(position);
}

let broadcastSeekVersion = 0;

function broadcastPrompterState(options = {}) {
    if (options.seek) broadcastSeekVersion++;
    if (!prompterBroadcastChannel || !prompterContent) return;
    broadcastSemanticPosition(options.scrollOnly !== true);
    const scrollOnly = options.scrollOnly === true;
    if (!scrollOnly || !cachedPrompterBroadcast) {
        refreshCachedPrompterBroadcast();
    }
    const contentH = prompterContent.offsetHeight;
    prompterBroadcastChannel.postMessage({
        type: 'eclyrics-prompter-sync',
        top: scrollPosition,
        sampledAt: Date.now(),
        seekVersion: broadcastSeekVersion,
        vw: STAGE_VW,
        vh: STAGE_VH,
        contentH,
        speed: scrollSpeed,
        playing: scrollingNow,
        ...(cachedPrompterBroadcast || {}),
    });
}

const prompterContainer = document.getElementById("bgPrompter");
const prompterContent = document.getElementById("prompter-content");
let lineupKey = getUrlParameter('title');
let data = null;
const tauriTextBridge = window.eclyricsTauriBridge?.isTauri && window.eclyricsTauriBridge.isTextOutput
    ? window.eclyricsTauriBridge
    : null;
let ndiFrameExporter = null;
let ndiFrameSessionId = null;
let ndiFirstFrameSent = false;

async function stopTextNdiFrames(sessionId = ndiFrameSessionId) {
    if (!tauriTextBridge || !sessionId || sessionId !== ndiFrameSessionId) return;
    const exporter = ndiFrameExporter;
    ndiFrameExporter = null;
    ndiFrameSessionId = null;
    ndiFirstFrameSent = false;
    await exporter?.stopAndWait?.().catch(() => {});
    await exporter?.destroy?.();
    tauriTextBridge.releaseNdiFrameBuffer?.(sessionId);
}

async function startTextNdiFrames(sessionId) {
    if (!tauriTextBridge || typeof sessionId !== 'string' || !sessionId) return;
    await stopTextNdiFrames();
    try {
        tauriTextBridge.prepareNdiFrameSession?.(sessionId);
        const exporter = window.eclyricsNdiFrameExporter.create({
            kind: 'text',
            stage: prompterContainer,
            onError: error => {
                if (ndiFrameSessionId !== sessionId) return;
                tauriTextBridge.sendTextMessage({
                    type: 'ndi-error',
                    sessionId,
                    message: error?.message || 'EC Lyrics could not render the Text prompt for NDI.',
                });
                void stopTextNdiFrames(sessionId);
            },
        });
        ndiFrameExporter = exporter;
        ndiFrameSessionId = sessionId;
        ndiFirstFrameSent = false;
        exporter.start(async (pixels, dimensions) => {
            if (ndiFrameSessionId !== sessionId) return;
            const result = await tauriTextBridge.pushNdiFrame('text', sessionId, pixels, dimensions);
            if (result === 'sent' && !ndiFirstFrameSent) {
                ndiFirstFrameSent = true;
                tauriTextBridge.sendTextMessage({ type: 'ndi-ready', sessionId });
            } else if (result !== 'sent' && result !== 'droppedBusy') {
                throw new Error('The Text prompt frame was not accepted by NDI.');
            }
        });
    } catch (error) {
        tauriTextBridge.sendTextMessage({
            type: 'ndi-error',
            sessionId,
            message: error?.message || 'EC Lyrics could not start the Text NDI output.',
        });
        await stopTextNdiFrames(sessionId);
        tauriTextBridge.releaseNdiFrameBuffer?.(sessionId);
    }
}

function handleTextNdiCommand(message) {
    if (!tauriTextBridge || !message || typeof message !== 'object') return false;
    if (message.type === 'ndi-start') {
        void startTextNdiFrames(message.sessionId);
        return true;
    }
    if (message.type === 'ndi-stop') {
        const sessionId = message.sessionId;
        void stopTextNdiFrames(sessionId).finally(() => {
            tauriTextBridge.sendTextMessage({ type: 'ndi-stopped', sessionId });
        });
        return true;
    }
    return false;
}

if (lineupKey && !tauriTextBridge) {
    const stored = localStorage.getItem(lineupKey);
    if (stored) {
        try {
            data = JSON.parse(stored);
        } catch (e) {
            data = null;
        }
    }
}
let currentIndex = parseInt(getUrlParameter('current'), 10);
if (Number.isNaN(currentIndex)) currentIndex = 0;

function getUrlParameter(name) {
    name = name.replace(/[\[]/, '\\[').replace(/[\]]/, '\\]');
    var regex = new RegExp('[\\?&]' + name + '=([^&#]*)');
    var results = regex.exec(location.search);
    return results === "null" ? '' : decodeURIComponent(results[1].replace(/\+/g, ' '));
}

window.onload = function () {
    var t = getUrlParameter('title');
    if (t) document.title = t;
    initPrompterViewportLock();
    broadcastPrompterState();
    setTimeout(tryInitialPrompterFullscreen, 150);
};

//Font size (default 138px matches 1920-wide stage; synced for main-app preview)
let fontSize = sessionStorage.getItem('fontSize');
if (fontSize) prompterContent.style.fontSize = fontSize + 'px';
else {
    setPrompterFontSizePx(138);
}
syncPreviewMetricsFromSession();

//Prompter width — fixed px, never viewport-relative
let prompterWidth = sessionStorage.getItem('prompterWidth');
if (prompterWidth) prompterContent.style.width = prompterWidth + 'px';
else {
    setPrompterWidthPx(DEFAULT_PROMPTER_WIDTH_PX);
}
syncPreviewMetricsFromSession();

//Scrolling
prompterContent.style.top = "0px";
let scrollingNow = false;
let animationLoop;
let lastScrollFrameTime = null;
let scrollPosition = 0;
let scrollSpeed = 0.5;
let pendingLoadBroadcastTimer = null;
let sourceLineSeekVersion = 0;
let pendingSourceLineSeek = null;
try {
    const savedSp = sessionStorage.getItem('eclyrics-prompter-scroll-speed');
    if (savedSp) {
        const n = parseFloat(savedSp);
        if (!Number.isNaN(n) && n > 0 && n <= TOP_SPEED) scrollSpeed = n;
    }
} catch (e) {
    /* ignore */
}

function persistScrollSpeed() {
    try {
        sessionStorage.setItem('eclyrics-prompter-scroll-speed', String(scrollSpeed));
    } catch (e) {
        /* ignore */
    }
}

/** scrollPosition 0 = top; negative = scrolled down.
 * Allow one full viewport of blank tail after the last line. */
function getScrollBounds() {
    const viewH = STAGE_VH;
    const contentH = prompterContent ? prompterContent.offsetHeight : 0;
    const minTop = -(Math.max(contentH, viewH));
    const maxTop = Math.max(0, viewH * prompterReadingMarkerRatio);
    return { min: minTop, max: maxTop };
}

function clampScrollPosition() {
    const { min, max } = getScrollBounds();
    if (scrollPosition > max) scrollPosition = max;
    if (scrollPosition < min) scrollPosition = min;
}

function applyScrollPosition() {
    clampScrollPosition();
    prompterContent.style.top = scrollPosition + 'px';
}

function scrollScript(timestamp) {
    if (!scrollingNow) return;
    if (lastScrollFrameTime !== null) {
        const elapsed = Math.max(0, Math.min(50, timestamp - lastScrollFrameTime));
        scrollPosition -= scrollSpeed * elapsed * 0.06;
    }
    lastScrollFrameTime = timestamp;
    applyScrollPosition();
    broadcastPrompterState({ scrollOnly: true });
    animationLoop = requestAnimationFrame(scrollScript);
}

function playPauseScroll() {
    if (scrollingNow) pauseScroll();
    else playScroll();
}

function playScroll() {
    if (scrollingNow) return;
    scrollingNow = true;
    lastScrollFrameTime = null;
    animationLoop = requestAnimationFrame(scrollScript);
}

function pauseScroll() {
    cancelAnimationFrame(animationLoop);
    lastScrollFrameTime = null;
    scrollingNow = false;
}

function cancelPendingLoadBroadcast() {
    if (pendingLoadBroadcastTimer === null) return;
    clearTimeout(pendingLoadBroadcastTimer);
    pendingLoadBroadcastTimer = null;
}

function deferLoadedTextBroadcast() {
    cancelPendingLoadBroadcast();
    pendingLoadBroadcastTimer = setTimeout(() => {
        pendingLoadBroadcastTimer = null;
        broadcastPrompterState();
    }, 50);
}

function hasSourceLineInBlock(blockMarkup, sourceLineIndex) {
    const block = document.createElement('div');
    block.innerHTML = String(blockMarkup);
    return [...block.querySelectorAll('[data-prompter-source-line]')].some((line) =>
        Number(line.dataset.prompterSourceLine) === sourceLineIndex && line.textContent.replace(/\s+/g, ' ').trim(),
    );
}

function seekSourceLineToReadingMarker(sourceLineIndex) {
    const sourceLine = [...prompterContent.querySelectorAll('[data-prompter-source-line]')].find((line) =>
        Number(line.dataset.prompterSourceLine) === sourceLineIndex && line.textContent.replace(/\s+/g, ' ').trim(),
    );
    const sourceLineRect = sourceLine && [...sourceLine.getClientRects()].find((rect) => rect.width > 0 && rect.height > 0);
    if (!sourceLineRect) return false;

    const stageRect = prompterContainer.getBoundingClientRect();
    const readingMarkerY = stageRect.top + stageRect.height * prompterReadingMarkerRatio;
    scrollPosition += readingMarkerY - sourceLineRect.top;
    applyScrollPosition();
    return true;
}

setText(currentIndex);

if (prompterBroadcastChannel) {
    prompterBroadcastChannel.addEventListener('message', event => {
        if (event.data?.type === 'eclyrics-prompter-position-request') broadcastSemanticPosition(true);
        if (event.data?.type === 'eclyrics-prompter-marker' && Number.isFinite(event.data.ratio)) {
            prompterReadingMarkerRatio = clampPrompterReadingMarkerRatio(event.data.ratio);
            try { localStorage.setItem(PROMPTER_READING_MARKER_STORAGE_KEY, String(prompterReadingMarkerRatio)); }
            catch (e) { /* Keep the updated position for this window. */ }
            broadcastSemanticPosition(true);
        }
    });
}

function setText(index, { broadcast = true } = {}) {
    const i = parseInt(index, 10);
    if (Number.isNaN(i)) return;
    sourceLineSeekVersion++;
    pendingSourceLineSeek = null;
    if (broadcast) cancelPendingLoadBroadcast();
    currentIndex = i;
    if (scrollingNow) pauseScroll();
    scrollPosition = 0;
    prompterContent.style.top = "0px";
    prompterContent.innerHTML = data && data[currentIndex] != null ? data[currentIndex] : '\nNo content. Close the window.';
    if (broadcast) broadcastPrompterState();
}

function applyRemoteScrollSpeed(next) {
    const n = typeof next === 'number' ? next : parseFloat(next);
    if (Number.isNaN(n)) return;
    const clamped = Math.min(TOP_SPEED, Math.max(0.1, n));
    scrollSpeed = clamped;
    persistScrollSpeed();
    broadcastPrompterState();
}

function getPrompterTargetOrigin() {
    return window.location.origin && window.location.origin !== 'null' ? window.location.origin : '*';
}

function notifyOpenerWorkspaceShortcut(id, extra = {}) {
    if (tauriTextBridge) {
        tauriTextBridge.sendTextMessage({ type: 'eclyrics-workspace-shortcut', id, ...extra });
        return;
    }
    if (!window.opener) return;
    try {
        window.opener.postMessage({ type: 'eclyrics-workspace-shortcut', id, ...extra }, getPrompterTargetOrigin());
    } catch (e) {
        /* ignore */
    }
}

/** Same dispatch table as handleGlobalPrompterShortcut in index.js — keeps state/broadcast aligned. */
function dispatchResolvedPrompterShortcut(resolved) {
    switch (resolved.id) {
        case 'send':
            notifyOpenerWorkspaceShortcut('send');
            break;
        case 'adjacentBlock':
            notifyOpenerWorkspaceShortcut('adjacentBlock', {
                delta: resolved.code === 'ArrowLeft' ? -1 : 1,
            });
            break;
        case 'manualScroll':
            handleManualScrollShortcut(resolved.code);
            break;
        case 'fontSize':
            handleMainKeys({ code: resolved.code, key: resolved.key, preventDefault() {} });
            break;
        default:
            handleMainKeys({ code: resolved.code, key: resolved.key, preventDefault() {} });
            break;
    }
}

function applyPrompterScrollBy(delta) {
    if (typeof delta !== 'number' || Number.isNaN(delta)) return;
    pauseScroll();
    scrollPosition = delta > 0 ? Math.min(0, scrollPosition + delta) : scrollPosition + delta;
    applyScrollPosition();
    broadcastPrompterState({ seek: true });
}

function applyPrompterScrollTop() {
    if (scrollingNow) return;
    scrollPosition = 0;
    applyScrollPosition();
    broadcastPrompterState({ seek: true });
}

function getPrompterShortcutsApi() {
    return typeof EclyricsPrompterShortcuts !== 'undefined' ? EclyricsPrompterShortcuts : null;
}

let adjacentBlockPressMatcher = null;

function handleLocalPrompterShortcut(event) {
    if (event.code === 'Escape' && !event.repeat && getFullscreenElement()) {
        event.preventDefault();
        exitFullscreen();
        return;
    }
    if ((event.code === 'KeyF' || event.code === 'F11') && !event.repeat && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        toggleFullscreen();
        return;
    }

    const sc = getPrompterShortcutsApi();
    if (!sc) return;
    const ctx = { prompterOpen: true };
    if (sc.shouldIgnorePrompterShortcut(event, ctx)) {
        adjacentBlockPressMatcher?.reset();
        return;
    }
    const resolved = sc.resolvePrompterShortcut(event);
    if (!resolved) return;
    if (resolved.id === 'adjacentBlock') {
        if (!adjacentBlockPressMatcher?.press(resolved.code, event.repeat)) {
            event.preventDefault();
            return;
        }
    } else {
        adjacentBlockPressMatcher?.reset();
    }
    event.preventDefault();
    dispatchResolvedPrompterShortcut(resolved);
}

function initPrompterKeyboardShortcuts() {
    const sc = getPrompterShortcutsApi();
    if (!sc) {
        console.error('[eclyrics] prompter-shortcuts.js must load before prompter.js');
        return;
    }
    sc.assertPrompterShortcutParity();
    adjacentBlockPressMatcher = sc.createDoublePressMatcher();
    document.addEventListener('keydown', handleLocalPrompterShortcut, true);
}

function handlePrompterControllerMessage(msg, source, fromTauri = false) {
    if (!msg || typeof msg !== 'object') return;
    const trustedTauriController = fromTauri && Boolean(tauriTextBridge);

    if (msg.type === 'ndi-start' || msg.type === 'ndi-stop') {
        if (trustedTauriController) handleTextNdiCommand(msg);
        return;
    }

    if (msg.type === 'eclyrics-prompter-key') {
        if (!trustedTauriController && (!window.opener || source !== window.opener)) return;
        const code = msg.code || '';
        const key = msg.key || '';
        const sc = getPrompterShortcutsApi();
        if (sc && !sc.assertRemotePrompterKeySupported(code)) return;
        const resolved = sc ? sc.resolvePrompterShortcut({ code, key }) : null;
        if (resolved) dispatchResolvedPrompterShortcut(resolved);
        return;
    }

    if (msg.type === 'eclyrics-prompter-control') {
        if (!trustedTauriController && (!window.opener || source !== window.opener)) return;
        switch (msg.action) {
            case 'playPause':
                playPauseScroll();
                broadcastPrompterState();
                break;
            case 'pauseOnly':
                pauseScroll();
                broadcastPrompterState();
                break;
            case 'prevBlock':
                if (data && currentIndex > 0) {
                    setText(currentIndex - 1);
                }
                break;
            case 'nextBlock':
                if (data && currentIndex < data.length - 1) {
                    setText(currentIndex + 1);
                }
                break;
            case 'setSpeed':
                applyRemoteScrollSpeed(msg.speed);
                break;
            case 'scrollTop':
                applyPrompterScrollTop();
                break;
            case 'scrollBy':
                applyPrompterScrollBy(msg.delta);
                break;
            case 'updateLineup': {
                if (!msg.lineupKey || msg.lineupKey !== lineupKey || !Array.isArray(msg.data)) break;
                data = msg.data;
                const pendingSeek = pendingSourceLineSeek;
                const pendingSeekStillValid = Boolean(
                    pendingSeek &&
                    pendingSeek.lineupKey === msg.lineupKey &&
                    pendingSeek.blockIndex === currentIndex &&
                    pendingSeek.blockIndex < data.length &&
                    data[pendingSeek.blockIndex] != null &&
                    (pendingSeek.sourceLineIndex === null ||
                        hasSourceLineInBlock(data[pendingSeek.blockIndex], pendingSeek.sourceLineIndex)),
                );
                if (pendingSeek && !pendingSeekStillValid) {
                    pendingSourceLineSeek = null;
                    sourceLineSeekVersion++;
                }
                if (!tauriTextBridge) {
                    try {
                        localStorage.setItem(lineupKey, JSON.stringify(data));
                    } catch (e) {
                        /* ignore */
                    }
                }
                if (data[currentIndex] != null) {
                    if (scrollingNow) pauseScroll();
                    prompterContent.innerHTML = data[currentIndex];
                    applyScrollPosition();
                    if (pendingLoadBroadcastTimer === null && !pendingSeekStillValid) broadcastPrompterState();
                }
                break;
            }
            case 'goToSourceLine': {
                if (
                    typeof msg.lineupKey !== 'string' || msg.lineupKey !== lineupKey ||
                    !Number.isInteger(msg.blockIndex) || msg.blockIndex < 0 ||
                    !Array.isArray(data) || msg.blockIndex >= data.length || data[msg.blockIndex] == null ||
                    (msg.sourceLineIndex !== null &&
                        (!Number.isInteger(msg.sourceLineIndex) || msg.sourceLineIndex < 0))
                ) break;

                if (
                    msg.sourceLineIndex !== null &&
                    !hasSourceLineInBlock(data[msg.blockIndex], msg.sourceLineIndex)
                ) break;

                cancelPendingLoadBroadcast();
                if (currentIndex !== msg.blockIndex) setText(msg.blockIndex, { broadcast: false });
                pauseScroll();
                const seekVersion = ++sourceLineSeekVersion;
                const seekTarget = {
                    lineupKey: msg.lineupKey,
                    blockIndex: msg.blockIndex,
                    sourceLineIndex: msg.sourceLineIndex,
                };
                pendingSourceLineSeek = seekTarget;
                requestAnimationFrame(() => {
                    if (
                        pendingSourceLineSeek !== seekTarget ||
                        seekVersion !== sourceLineSeekVersion ||
                        lineupKey !== msg.lineupKey ||
                        currentIndex !== msg.blockIndex ||
                        !Array.isArray(data) || data[msg.blockIndex] == null
                    ) return;
                    if (
                        msg.sourceLineIndex !== null &&
                        (!hasSourceLineInBlock(data[msg.blockIndex], msg.sourceLineIndex) ||
                            !seekSourceLineToReadingMarker(msg.sourceLineIndex))
                    ) {
                        pendingSourceLineSeek = null;
                        sourceLineSeekVersion++;
                        return;
                    }
                    applyScrollPosition();
                    pendingSourceLineSeek = null;
                    broadcastPrompterState({ seek: true });
                });
                break;
            }
            case 'toggleTheme':
                togglePrompterTheme();
                break;
            case 'requestSync':
                if (pendingLoadBroadcastTimer === null) broadcastPrompterState();
                break;
            default:
                break;
        }
        return;
    }

    if (msg.type !== 'eclyrics-prompter-load') return;
    if (!trustedTauriController && window.opener && source !== window.opener) return;
    const key = msg.lineupKey;
    const idx = parseInt(msg.currentIndex, 10);
    if (!key || Number.isNaN(idx)) return;
    if (trustedTauriController) {
        if (!Array.isArray(msg.data)) return;
        data = msg.data;
    } else {
        const raw = localStorage.getItem(key);
        if (!raw) return;
        try {
            data = JSON.parse(raw);
        } catch (e) {
            return;
        }
    }
    lineupKey = key;
    setText(idx, { broadcast: false });
    deferLoadedTextBroadcast();
    document.title = key;
    try {
        const u = new URL(window.location.href);
        u.searchParams.set('title', key);
        u.searchParams.set('current', String(idx));
        history.replaceState(null, '', u.pathname + u.search);
    } catch (e) {
        /* file:// or older browsers */
    }
}

window.addEventListener('message', (event) => {
    handlePrompterControllerMessage(event.data, event.source);
});
if (tauriTextBridge) {
    tauriTextBridge.listenForTextCommands((message) => {
        handlePrompterControllerMessage(message, null, true);
    });
    window.addEventListener('pagehide', () => void stopTextNdiFrames());
}

//Initial theme
if (sessionStorage.getItem('prompterType') === 'LYRICS_PROMPTER') {
    prompterContainer.classList.add('lyricsPrompter');
    prompterContainer.classList.remove('blackwhite');
} else {
    prompterContainer.classList.remove('lyricsPrompter');
    prompterContainer.classList.add('blackwhite');
}

//Full Screen
function getFullscreenElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement || document.mozFullscreenElement;
}

function toggleFullscreen() {
    if (getFullscreenElement()) exitFullscreen();
    else requestFullscreen();
}

function requestFullscreen() {
    const body = document.documentElement;
    const action = body.requestFullscreen || body.webkitRequestFullscreen || body.mozRequestFullScreen || body.mozRequestFullscreen;
    action?.call(body)?.catch(() => {});
}

function exitFullscreen() {
    const action = document.exitFullscreen || document.webkitExitFullscreen || document.mozCancelFullScreen || document.mozCancelFullscreen;
    action?.call(document)?.catch(() => {});
}

//Keyboard Shortcuts — remote only (see prompter-shortcuts.js in main app)
function togglePrompterTheme() {
    if (sessionStorage.getItem('prompterType') === 'LYRICS_PROMPTER') sessionStorage.setItem('prompterType', 'BLACK_AND_WHITE');
    else sessionStorage.setItem('prompterType', 'LYRICS_PROMPTER');
    prompterContainer.classList.toggle('lyricsPrompter');
    prompterContainer.classList.toggle('blackwhite');
    broadcastPrompterState();
}

function handleMainKeys(event) {
    const speedPreset = window.EclyricsPrompterShortcuts?.getScrollSpeedPreset(event.code);
    if (speedPreset !== null && speedPreset !== undefined) {
        event.preventDefault();
        scrollSpeed = speedPreset;
        persistScrollSpeed();
        broadcastPrompterState();
        return;
    }

    switch (event.code) {
        case 'Space':
            event.preventDefault();
            playPauseScroll();
            broadcastPrompterState();
            break;
        case 'KeyP':
            event.preventDefault();
            togglePrompterTheme();
            break;
        case 'BracketLeft':
            event.preventDefault();
            setPrompterFontSizePx(readPrompterFontSizePx() - 2);
            broadcastPrompterState();
            break;
        case 'BracketRight':
            event.preventDefault();
            setPrompterFontSizePx(readPrompterFontSizePx() + 2);
            broadcastPrompterState();
            break;
        case 'Minus':
            event.preventDefault();
            var currentWidthMinus = readPrompterWidthPx() - 50;
            if (currentWidthMinus >= STAGE_VW / 3) {
                setPrompterWidthPx(currentWidthMinus);
                broadcastPrompterState();
            }
            break;
        case 'Equal':
            event.preventDefault();
            var currentWidthEq = readPrompterWidthPx() + 50;
            if (currentWidthEq <= STAGE_VW) {
                setPrompterWidthPx(currentWidthEq);
                broadcastPrompterState();
            }
            break;
        case 'KeyT':
            event.preventDefault();
            applyPrompterScrollTop();
            break;
        case 'NumpadSubtract':
            event.preventDefault();
            if (scrollSpeed - SPEED_CONTROL > 0) scrollSpeed -= SPEED_CONTROL;
            else pauseScroll();
            persistScrollSpeed();
            broadcastPrompterState();
            break;
        case 'NumpadAdd':
            event.preventDefault();
            if (scrollSpeed + SPEED_CONTROL <= TOP_SPEED) scrollSpeed += SPEED_CONTROL;
            if (!scrollingNow) playScroll();
            persistScrollSpeed();
            broadcastPrompterState();
            break;
    }
}

//Scroll Wheel — plain wheel scrolls lyrics; Ctrl/meta wheel is browser zoom, not scroll.
var wheelListener = function (event) {
    if (event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    pauseScroll();
    const step = wheelScrollStepPx();
    applyPrompterScrollBy(event.deltaY < 0 ? step : -step);
    broadcastPrompterState();
};
document.addEventListener('wheel', wheelListener, { passive: false });

document.addEventListener('contextmenu', event => event.preventDefault());

initPrompterKeyboardShortcuts();

/** Try fullscreen once loaded (may be blocked without a direct user gesture on some browsers). */
function tryInitialPrompterFullscreen() {
    const root = document.documentElement;
    const req = root.requestFullscreen || root.webkitRequestFullscreen || root.webkitEnterFullscreen;
    if (req) {
        req.call(root).catch(() => {});
    }
}
