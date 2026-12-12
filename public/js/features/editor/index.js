/** Initial lyric blocks when a tab is created (add inserts one at a time). */
const INITIAL_BLOCK_COUNT = 3;
/** Hard wrap: row 1 holds blocks 1–3, row 2 holds 4–6, etc. */
const MAX_BLOCKS_PER_ROW = 3;
const SESSION_ID = Math.random().toString().substring(2);
const PREVIEW_PROMPTER_SPEED_KEY = 'eclyrics-preview-prompter-speed';
const PREVIEW_STAGE_THEME_KEY = 'eclyrics-preview-stage-theme';

/* ─────────────────────────────────────────────────────────
 * PREVIEW PROMPTER DOCK — controls the opened prompter window
 *   (play, speed, blocks; global keyboard shortcuts via prompter-shortcuts.js)
 * ───────────────────────────────────────────────────────── */
const PREVIEW_PROMPTER = {
    speedMin: 0.1,
    speedMax: 6.5,
    speedStep: 0.1,
    defaultSpeed: 0.5,
};
/** Fixed manual scroll step for ArrowUp/ArrowDown (not scaled by scroll speed). */
const PREVIEW_KEYBOARD_SCROLL_PX = 100;
/** Fixed manual scroll step per mouse wheel tick in the preview strip (not scaled by scroll speed). */
const PREVIEW_WHEEL_SCROLL_PX = 50;
const PROMPTER_POPUP_W = 1920;
const PROMPTER_POPUP_H = 1080;
const DEFAULT_PROMPTER_WIDTH_PX = 1444;
const PROMPTER_BC_NAME = 'eclyrics-prompter';
const PROMPTER_POSITION_SCAN_INTERVAL_MS = 90;
/** Single reused popup name so Send never opens a second window while the first is open. */
const PROMPTER_WINDOW_NAME = 'eclyricsPrompter';

let tabCount = 0;
let prompterBroadcast = null;
let lastPrompterSync = null;
let lastPrompterPosition = null;
let lastPrompterSyncAt = 0;
let lastShareSyncAt = 0;
const SHARE_SCROLL_HEARTBEAT_MS = 1_000;
/** Tab id last sent to the prompter — lineup pushes are gated to this tab only. */
let prompterBoundTabId = null;
/** Slow backup interval for parity watchdog (ms). Primary path should sync via broadcasts. */
const PROMPTER_PARITY_BACKUP_MS = 5000;
/** @type {((drifts: object[]) => void) | null} */
let reportParityDrift = null;
let prompterParityWatchdog = 0;
let prompterPopupWindow = null;
let textNdiControllerActive = false;
let controllerPreviewScrollFrame = 0;
let controllerPreviewScrollAt = null;
let controllerPreviewResumeTimer = 0;
let controllerPositionScanAt = 0;
let lastControllerSemanticPosition = null;
let activeTabs = [];
let textNum = {};
/** One full-lyrics editor at a time; opening another block switches content. */
/** @type {{ blockTabId: string, sourceId: string, pane: HTMLElement, editor: HTMLTextAreaElement } | null} */
let blockEditorSession = null;
let activeBlockTabId = null;
/** @type {Record<string, ReturnType<typeof setTimeout>>} */
const prompterLineupSyncTimers = {};

/** Pasted text at or above this length in the add-lyrics dialog auto-fills the block. */
const BLOCK_SOURCE_AUTO_PASTE_MIN_CHARS = window.eclyricsEditorBlockSource?.AUTO_PASTE_MIN_CHARS || 50;

function defaultPrompterSync() {
    const fs = parseFloat(localStorage.getItem('eclyrics-prompter-fontSize'));
    const cw = parseFloat(localStorage.getItem('eclyrics-prompter-width'));
    const sp = parseFloat(localStorage.getItem(PREVIEW_PROMPTER_SPEED_KEY));
    const storedTheme = localStorage.getItem(PREVIEW_STAGE_THEME_KEY);
    const theme = storedTheme === 'bw' || storedTheme === 'lyrics' ? storedTheme : 'lyrics';
    return {
        type: 'eclyrics-prompter-sync',
        top: 0,
        vw: PROMPTER_POPUP_W,
        vh: PROMPTER_POPUP_H,
        fs: !Number.isNaN(fs) ? fs : 138,
        ls: theme === 'lyrics' ? '2.5px' : 'normal',
        lh: '1.2em',
        cw: !Number.isNaN(cw) ? cw : DEFAULT_PROMPTER_WIDTH_PX,
        speed: !Number.isNaN(sp) ? sp : PREVIEW_PROMPTER.defaultSpeed,
        playing: false,
        theme,
    };
}

/** Parse letter-spacing / similar values from prompter computed style. */
function parsePrompterCssPx(value, fallback = 0) {
    if (!value || value === 'normal') return fallback;
    const n = parseFloat(value);
    return Number.isNaN(n) ? fallback : n;
}

function getPreviewScaleFactor(wrap) {
    if (!wrap) return 1;
    /* Scale preview strip to fit; logical stage is always PROMPTER_POPUP_W (not window/zoom size). */
    return Math.max(0.04, wrap.clientWidth / PROMPTER_POPUP_W);
}

function applyPreviewStageTheme(theme) {
    const wp = document.querySelector('.workspace-preview');
    if (!wp || (theme !== 'lyrics' && theme !== 'bw')) return;
    if (wp.dataset.stageTheme === theme) return;
    wp.classList.remove('preview-stage--lyrics', 'preview-stage--bw');
    wp.classList.add(theme === 'lyrics' ? 'preview-stage--lyrics' : 'preview-stage--bw');
    wp.dataset.stageTheme = theme;
    window.eclyricsNdiFrameExporter?.refresh?.();
}

function getSyncGuardApi() {
    return typeof EclyricsPrompterSyncGuard !== 'undefined' ? EclyricsPrompterSyncGuard : null;
}

function readPreviewViewfinderMetrics() {
    const inner = document.getElementById('lyrics-preview-viewfinder');
    const guard = getSyncGuardApi();
    if (!inner || inner.classList.contains('preview-empty') || !guard) return null;
    return {
        top: guard.parsePx(inner.style.top, 0),
        fs: guard.parsePx(inner.style.fontSize, 0),
        cw: guard.parsePx(inner.style.width, 0),
    };
}

function getLiveBlockParityExpectation() {
    const guard = getSyncGuardApi();
    const liveTa = getLivePrompterTextarea();
    if (!guard || !liveTa) return null;

    const m = liveTa.id.match(/^textarea-(\d+)-(\d+)$/);
    if (!m) return null;

    const liveTabId = parseInt(m[1], 10);
    const raw = liveTa.value;
    const lineupBlock = raw.trim() ? `\n${formatText(raw)}` : '';
    return {
        lineupKey: getLineupKeyForTab(liveTabId),
        blockIndex: parseInt(m[2], 10) - 1,
        contentFingerprint: lineupBlock ? guard.hashString(lineupBlock) : null,
        tabId: liveTabId,
    };
}

function reconcilePrompterParity(drifts) {
    if (!drifts?.length) return;

    const needsVisual = drifts.some((d) => d.kind === 'visual');
    const needsContent = drifts.some((d) => d.kind === 'content' || d.kind === 'index');
    const needsStale = drifts.some((d) => d.kind === 'stale');

    if (needsVisual) applyViewfinderFromPrompterSync();

    if (needsContent) {
        const exp = getLiveBlockParityExpectation();
        const tabId = exp?.tabId ?? prompterBoundTabId;
        if (tabId != null) {
            pushLineupToOpenPrompter(tabId);
            const sync = lastPrompterSync;
            if (
                exp &&
                sync &&
                typeof sync.currentIndex === 'number' &&
                sync.currentIndex !== exp.blockIndex
            ) {
                sendPrompt(tabId, exp.blockIndex + 1, { openIfClosed: false, focusWindow: false });
            }
        }
    }

    if (needsStale && isPrompterWindowOpen()) {
        postPrompterControl({ action: 'requestSync' });
    }
}

function runPrompterParityCheck() {
    if (!isPrompterWindowOpen()) return;

    const guard = getSyncGuardApi();
    if (!guard || !lastPrompterSync) return;

    /** @type {import('../prompter/prompter-sync-guard').ParityDrift[]} */
    const drifts = [];

    const dom = readPreviewViewfinderMetrics();
    if (dom) drifts.push(...guard.diffVisualAgainstDom(lastPrompterSync, dom));

    const expected = getLiveBlockParityExpectation();
    if (expected?.contentFingerprint) {
        drifts.push(...guard.diffContentAgainstLive(lastPrompterSync, expected));
    }

    if (lastPrompterSyncAt > 0) {
        drifts.push(...guard.diffStaleSync(lastPrompterSyncAt));
    }

    if (!drifts.length) return;

    if (!reportParityDrift) reportParityDrift = guard.createThrottledReporter();
    reportParityDrift(drifts);
    reconcilePrompterParity(drifts);
}

function initPrompterParityGuard() {
    const guard = getSyncGuardApi();
    if (!guard) {
        console.error('[eclyrics] prompter-sync-guard.js must load before index.js');
        return;
    }

    if (prompterParityWatchdog) clearInterval(prompterParityWatchdog);
    prompterParityWatchdog = window.setInterval(() => {
        if (!isPrompterWindowOpen()) return;
        runPrompterParityCheck();
    }, PROMPTER_PARITY_BACKUP_MS);
}

function ingestPrompterSyncBroadcast(normalized) {
    if (!normalized || normalized.type !== 'eclyrics-prompter-sync') return;
    const prev = lastPrompterSync;
    const prevFingerprint = prev?.contentFingerprint;
    const prevIndex = prev?.currentIndex;
    /* Stage dimensions are logical (1920×1080), never follow browser zoom or popup resize. */
    normalized.vw = PROMPTER_POPUP_W;
    normalized.vh = PROMPTER_POPUP_H;
    lastPrompterSync = { ...(prev || {}), ...normalized };
    lastPrompterSyncAt = Date.now();

    const contentChanged =
        (typeof normalized.contentFingerprint === 'string' &&
            normalized.contentFingerprint !== prevFingerprint) ||
        (typeof normalized.currentIndex === 'number' && normalized.currentIndex !== prevIndex);

    const layoutChanged = previewSyncLayoutChanged(prev, normalized);
    const shareStateChanged = !prev || contentChanged || layoutChanged ||
        prev.speed !== normalized.speed || prev.playing !== normalized.playing ||
        prev.seekVersion !== normalized.seekVersion ||
        (normalized.playing !== true && prev.top !== normalized.top);

    if (!layoutChanged && !contentChanged && typeof normalized.top === 'number') {
        applyPreviewScrollTop(normalized.top);
    } else {
        applyViewfinderFromPrompterSync();
    }

    updatePreviewDockFromSync(normalized);

    if (shareStateChanged || (lastPrompterSync.playing && lastPrompterSyncAt - lastShareSyncAt >= SHARE_SCROLL_HEARTBEAT_MS)) {
        lastShareSyncAt = lastPrompterSyncAt;
        window.eclyricsPromptSharing?.publishPrompterSync(
            lastPrompterSync,
            getPrompterStageBlockHtml(),
        );
    }

    if (contentChanged && getLivePrompterTextarea()) {
        updateLiveViewfinder();
    }
    updatePreviewFutureLineOpacity();
    updatePreviewAdjacentBlockButtons();
}

function updatePreviewFutureLineOpacity() {
    const inner = document.getElementById('lyrics-preview-viewfinder');
    if (!inner) return;

    const position = lastPrompterPosition;
    const isCurrentPosition =
        Number.isInteger(position?.sourceLineIndex) &&
        position.lineupKey === lastPrompterSync?.lineupKey &&
        position.blockIndex === lastPrompterSync?.currentIndex;

    inner.querySelectorAll('[data-prompter-source-line]').forEach((line) => {
        const sourceLineIndex = Number(line.dataset.prompterSourceLine);
        line.classList.toggle(
            'is-future-source-line',
            isCurrentPosition && sourceLineIndex > position.sourceLineIndex,
        );
    });
}

function getPreviewScrollRange(contentH, viewH) {
    const ch = typeof contentH === 'number' && contentH > 0 ? contentH : 0;
    const vh = typeof viewH === 'number' && viewH > 0 ? viewH : PROMPTER_POPUP_H;
    return Math.max(ch, vh);
}

/** Block HTML from prompter lineup — matches #prompter-content exactly when stage is open. */
function getPrompterStageBlockHtml() {
    if ((!isPrompterWindowOpen() && !textNdiControllerActive) || !lastPrompterSync) return null;
    const key = lastPrompterSync.lineupKey;
    const idx = lastPrompterSync.currentIndex;
    if (typeof key !== 'string' || typeof idx !== 'number' || idx < 0) return null;
    if (window.eclyricsTauriBridge?.isTauri) {
        if (prompterBoundTabId == null || key !== getLineupKeyForTab(prompterBoundTabId)) return null;
        const textarea = document.getElementById(`textarea-${prompterBoundTabId}-${idx + 1}`);
        return textarea ? `\n${formatText(textarea.value)}` : null;
    }
    try {
        const raw = localStorage.getItem(key);
        if (!raw) return null;
        const blocks = JSON.parse(raw);
        if (!Array.isArray(blocks) || blocks[idx] == null) return null;
        return String(blocks[idx]);
    } catch (e) {
        return null;
    }
}

function previewSyncLayoutChanged(prev, next) {
    if (!next || typeof next !== 'object') return true;
    const keys = ['fs', 'cw', 'ls', 'lh', 'theme', 'contentFingerprint', 'currentIndex', 'lineupKey'];
    return keys.some((k) => next[k] !== undefined && prev?.[k] !== next[k]);
}

function applyPreviewScrollTop(top) {
    const inner = document.getElementById('lyrics-preview-viewfinder');
    if (!inner || inner.classList.contains('preview-empty')) return;
    inner.style.top = `${top}px`;
    updatePreviewScrollProgress();
}

function updatePreviewScrollProgress() {
    const track = document.getElementById('preview-scroll-progress');
    const fill = document.getElementById('preview-scroll-progress-fill');
    const inner = document.getElementById('lyrics-preview-viewfinder');
    if (!track || !fill || !inner) return;

    if (inner.classList.contains('preview-empty')) {
        fill.style.transform = 'scaleX(0)';
        track.setAttribute('aria-valuenow', '0');
        track.hidden = true;
        return;
    }

    const data = lastPrompterSync || defaultPrompterSync();
    const top = typeof data.top === 'number' ? data.top : 0;
    const viewH = data.vh || PROMPTER_POPUP_H;
    const measuredH = inner.offsetHeight || inner.scrollHeight;
    const contentH =
        typeof data.contentH === 'number' && data.contentH > 0 ? data.contentH : measuredH;
    const scrollRange = getPreviewScrollRange(contentH, viewH);
    const progress = scrollRange > 0 ? Math.min(1, Math.max(0, -top / scrollRange)) : 0;

    track.hidden = false;
    fill.style.transform = `scaleX(${progress})`;
    track.setAttribute('aria-valuenow', String(Math.round(progress * 100)));
}

function applyViewfinderFromPrompterSync() {
    const wrap = document.querySelector('.preview-viewfinder-16x9');
    const pan = document.getElementById('preview-viewfinder-pan');
    const inner = document.getElementById('lyrics-preview-viewfinder');
    if (!wrap || !pan || !inner) return;

    if (inner.classList.contains('preview-empty')) {
        inner.style.width = '';
        inner.style.fontSize = '';
        inner.style.letterSpacing = '';
        inner.style.lineHeight = '';
        inner.style.top = '';
        inner.style.left = '';
        inner.style.right = '';
        inner.style.transform = '';
        inner.style.position = '';
        pan.style.transform = '';
        pan.style.transformOrigin = '';
        updatePreviewScrollProgress();
        return;
    }

    const data = lastPrompterSync || defaultPrompterSync();
    const k = getPreviewScaleFactor(wrap);
    const top = typeof data.top === 'number' ? data.top : 0;
    const fs = data.fs || 138;
    const cw = data.cw || DEFAULT_PROMPTER_WIDTH_PX;
    const lsPx = parsePrompterCssPx(data.ls, data.theme === 'bw' ? 0 : 2.5);

    /* Match prompter pixel-for-pixel, then scale from viewport top-center. */
    inner.style.position = 'absolute';
    inner.style.left = '50%';
    inner.style.right = 'auto';
    inner.style.top = `${top}px`;
    inner.style.width = `${cw}px`;
    inner.style.fontSize = `${fs}px`;
    inner.style.lineHeight = data.lh || '1.2em';
    inner.style.letterSpacing = lsPx > 0 ? `${lsPx}px` : 'normal';
    inner.style.transform = 'translateX(-50%)';
    pan.style.transformOrigin = 'top center';
    pan.style.transform = `scale(${k})`;
    updatePreviewScrollProgress();
}

function getPrompterTargetOrigin() {
    return window.location.origin && window.location.origin !== 'null' ? window.location.origin : '*';
}

function postPrompterControl(payload) {
    if (isPrompterWindowOpen()) {
        try {
            prompterPopupWindow.postMessage({ type: 'eclyrics-prompter-control', ...payload }, getPrompterTargetOrigin());
            return true;
        } catch (e) {
            prompterPopupWindow = null;
        }
    }
    return textNdiControllerActive ? applyControllerPreviewControl(payload) : false;
}

function postPrompterKey(code, key) {
    if (isPrompterWindowOpen()) {
        try {
            prompterPopupWindow.postMessage(
                { type: 'eclyrics-prompter-key', code, key: key || '' },
                getPrompterTargetOrigin(),
            );
            return true;
        } catch (e) {
            prompterPopupWindow = null;
        }
    }
    return textNdiControllerActive ? applyControllerPreviewKey(code) : false;
}

function isTextStageActive() {
    return isPrompterWindowOpen() || textNdiControllerActive;
}

function publishControllerPreviewSync(force = false) {
    if (!textNdiControllerActive || isPrompterWindowOpen() || !lastPrompterSync) return;
    const now = Date.now();
    if (!force && now - lastShareSyncAt < SHARE_SCROLL_HEARTBEAT_MS) return;
    lastShareSyncAt = now;
    window.eclyricsPromptSharing?.publishPrompterSync(lastPrompterSync, getPrompterStageBlockHtml());
}

function publishControllerSemanticPosition(force = false) {
    if (!textNdiControllerActive || isPrompterWindowOpen() || !lastPrompterSync || !prompterBroadcast) return;
    const now = performance.now();
    if (!force && now - controllerPositionScanAt < PROMPTER_POSITION_SCAN_INTERVAL_MS) return;
    controllerPositionScanAt = now;

    const stage = document.getElementById('preview-viewfinder-stage');
    const content = document.getElementById('lyrics-preview-viewfinder');
    if (!stage || !content) return;
    const markerRatio = (() => {
        try {
            const storedValue = localStorage.getItem('eclyrics-prompter-reading-marker-ratio');
            const storedRatio = storedValue === null ? Number.NaN : Number(storedValue);
            return Number.isFinite(storedRatio) ? Math.min(0.9, Math.max(0.1, storedRatio)) : 0.5;
        } catch (_) {
            return 0.5;
        }
    })();
    const stageRect = stage.getBoundingClientRect();
    const markerY = stageRect.top + stageRect.height * markerRatio;
    let activeLine = null;
    for (const line of content.querySelectorAll('[data-prompter-source-line]')) {
        const lineText = line.textContent.replace(/\s+/g, ' ').trim();
        if (!lineText) continue;
        const sourceLineIndex = Number(line.dataset.prompterSourceLine);
        if (!Number.isInteger(sourceLineIndex)) continue;
        if ([...line.getClientRects()].some(rect => rect.width > 0 && rect.height > 0 && rect.top <= markerY && markerY < rect.bottom)) {
            activeLine = { sourceLineIndex, lineText };
            break;
        }
    }

    const position = {
        type: 'eclyrics-prompter-position',
        lineupKey: lastPrompterSync.lineupKey || null,
        blockIndex: lastPrompterSync.currentIndex,
        sourceLineIndex: activeLine?.sourceLineIndex ?? null,
        lineText: activeLine?.lineText || '',
    };
    if (!force && lastControllerSemanticPosition
        && lastControllerSemanticPosition.lineupKey === position.lineupKey
        && lastControllerSemanticPosition.blockIndex === position.blockIndex
        && lastControllerSemanticPosition.sourceLineIndex === position.sourceLineIndex
        && lastControllerSemanticPosition.lineText === position.lineText) return;

    lastControllerSemanticPosition = position;
    lastPrompterPosition = position;
    updatePreviewFutureLineOpacity();
    prompterBroadcast.postMessage(position);
}

function updateControllerPreviewState(patch = {}, { forceShare = true } = {}) {
    if (!lastPrompterSync) lastPrompterSync = defaultPrompterSync();
    lastPrompterSync = { ...lastPrompterSync, ...patch, sampledAt: Date.now() };
    lastPrompterSyncAt = lastPrompterSync.sampledAt;
    if (typeof patch.top === 'number') applyPreviewScrollTop(patch.top);
    else applyViewfinderFromPrompterSync();
    updatePreviewDockFromSync(lastPrompterSync);
    updatePreviewFutureLineOpacity();
    publishControllerPreviewSync(forceShare);
    publishControllerSemanticPosition(forceShare);
}

function clampControllerPreviewTop(top) {
    const inner = document.getElementById('lyrics-preview-viewfinder');
    const contentHeight = Math.max(inner?.scrollHeight || 0, Number(lastPrompterSync?.contentH) || 0, PROMPTER_POPUP_H);
    return Math.min(0, Math.max(-contentHeight, top));
}

function stopControllerPreviewScroll() {
    if (controllerPreviewScrollFrame) cancelAnimationFrame(controllerPreviewScrollFrame);
    controllerPreviewScrollFrame = 0;
    controllerPreviewScrollAt = null;
}

function startControllerPreviewScroll() {
    if (controllerPreviewScrollFrame || !textNdiControllerActive || isPrompterWindowOpen()) return;
    const tick = timestamp => {
        controllerPreviewScrollFrame = 0;
        if (!textNdiControllerActive || isPrompterWindowOpen() || lastPrompterSync?.playing !== true) {
            controllerPreviewScrollAt = null;
            return;
        }
        if (controllerPreviewScrollAt !== null) {
            const elapsed = Math.max(0, Math.min(50, timestamp - controllerPreviewScrollAt));
            updateControllerPreviewState({
                top: clampControllerPreviewTop((Number(lastPrompterSync.top) || 0) - (Number(lastPrompterSync.speed) || PREVIEW_PROMPTER.defaultSpeed) * elapsed * 0.06),
            }, { forceShare: false });
        }
        controllerPreviewScrollAt = timestamp;
        controllerPreviewScrollFrame = requestAnimationFrame(tick);
    };
    controllerPreviewScrollFrame = requestAnimationFrame(tick);
}

function watchControllerPreviewPromptClose() {
    if (controllerPreviewResumeTimer || !textNdiControllerActive) return;
    controllerPreviewResumeTimer = window.setInterval(() => {
        if (!textNdiControllerActive) {
            window.clearInterval(controllerPreviewResumeTimer);
            controllerPreviewResumeTimer = 0;
            return;
        }
        if (!isPrompterWindowOpen() && lastPrompterSync?.playing === true) startControllerPreviewScroll();
    }, 200);
}

function applyControllerPreviewControl(message) {
    if (!textNdiControllerActive || isPrompterWindowOpen() || !message || typeof message !== 'object') return false;
    switch (message.action) {
        case 'playPause':
            updateControllerPreviewState({ playing: lastPrompterSync?.playing !== true });
            if (lastPrompterSync.playing) startControllerPreviewScroll();
            else stopControllerPreviewScroll();
            return true;
        case 'pauseOnly':
            updateControllerPreviewState({ playing: false });
            stopControllerPreviewScroll();
            return true;
        case 'scrollBy':
            stopControllerPreviewScroll();
            updateControllerPreviewState({
                playing: false,
                top: clampControllerPreviewTop((Number(lastPrompterSync?.top) || 0) + (Number(message.delta) || 0)),
            });
            return true;
        case 'scrollTop':
            stopControllerPreviewScroll();
            updateControllerPreviewState({ playing: false, top: 0 });
            return true;
        case 'goToSourceLine': {
            if (
                message.lineupKey !== lastPrompterSync?.lineupKey ||
                message.blockIndex !== lastPrompterSync?.currentIndex ||
                !Number.isInteger(message.sourceLineIndex) || message.sourceLineIndex < 0
            ) return false;
            const stage = document.getElementById('preview-viewfinder-stage');
            const inner = document.getElementById('lyrics-preview-viewfinder');
            const sourceLine = [...(inner?.querySelectorAll('[data-prompter-source-line]') || [])].find(line =>
                Number(line.dataset.prompterSourceLine) === message.sourceLineIndex && line.textContent.replace(/\s+/g, ' ').trim(),
            );
            const sourceLineRect = sourceLine && [...sourceLine.getClientRects()].find(rect => rect.width > 0 && rect.height > 0);
            if (!stage || !sourceLineRect) return false;
            const scale = getPreviewScaleFactor(stage);
            const logicalLineY = (sourceLineRect.top - stage.getBoundingClientRect().top) / scale;
            let markerRatio = 0.5;
            try {
                const storedValue = localStorage.getItem('eclyrics-prompter-reading-marker-ratio');
                const storedRatio = storedValue === null ? Number.NaN : Number(storedValue);
                if (Number.isFinite(storedRatio)) markerRatio = Math.min(0.9, Math.max(0.1, storedRatio));
            } catch (_) {
                /* Keep the default marker position when storage is unavailable. */
            }
            stopControllerPreviewScroll();
            updateControllerPreviewState({
                playing: false,
                top: clampControllerPreviewTop(
                    (Number(lastPrompterSync.top) || 0) + PROMPTER_POPUP_H * markerRatio - logicalLineY,
                ),
                seekVersion: (Number(lastPrompterSync.seekVersion) || 0) + 1,
            });
            return true;
        }
        case 'setSpeed': {
            const speed = Number(message.speed);
            if (!Number.isFinite(speed)) return false;
            updateControllerPreviewState({ speed: Math.min(PREVIEW_PROMPTER.speedMax, Math.max(PREVIEW_PROMPTER.speedMin, speed)) });
            return true;
        }
        case 'toggleTheme':
            updateControllerPreviewState({ theme: lastPrompterSync?.theme === 'bw' ? 'lyrics' : 'bw' });
            return true;
        default:
            return false;
    }
}

function applyControllerPreviewKey(code) {
    if (!textNdiControllerActive || isPrompterWindowOpen()) return false;
    const state = lastPrompterSync || defaultPrompterSync();
    switch (code) {
        case 'Space': return applyControllerPreviewControl({ action: 'playPause' });
        case 'BracketLeft': updateControllerPreviewState({ fs: Math.max(8, (Number(state.fs) || 138) - 2) }); return true;
        case 'BracketRight': updateControllerPreviewState({ fs: Math.min(500, (Number(state.fs) || 138) + 2) }); return true;
        case 'Minus': updateControllerPreviewState({ cw: Math.max(PROMPTER_POPUP_W / 3, (Number(state.cw) || DEFAULT_PROMPTER_WIDTH_PX) - 50) }); return true;
        case 'Equal': updateControllerPreviewState({ cw: Math.min(PROMPTER_POPUP_W, (Number(state.cw) || DEFAULT_PROMPTER_WIDTH_PX) + 50) }); return true;
        case 'KeyT': return applyControllerPreviewControl({ action: 'scrollTop' });
        case 'KeyP': return applyControllerPreviewControl({ action: 'toggleTheme' });
        case 'NumpadSubtract': return applyControllerPreviewControl({ action: 'setSpeed', speed: (Number(state.speed) || PREVIEW_PROMPTER.defaultSpeed) - PREVIEW_PROMPTER.speedStep });
        case 'NumpadAdd':
            updateControllerPreviewState({ speed: Math.min(PREVIEW_PROMPTER.speedMax, (Number(state.speed) || PREVIEW_PROMPTER.defaultSpeed) + PREVIEW_PROMPTER.speedStep) });
            return applyControllerPreviewControl({ action: 'playPause' });
        default: return false;
    }
}

function initializeControllerTextPreview(tabId, textId) {
    const textarea = document.getElementById(`textarea-${tabId}-${textId}`);
    if (!textarea) return false;
    const guard = getSyncGuardApi();
    const html = `\n${formatText(textarea.value)}`;
    const base = lastPrompterSync || defaultPrompterSync();
    lastPrompterSync = {
        ...base,
        type: 'eclyrics-prompter-sync',
        lineupKey: getLineupKeyForTab(tabId),
        currentIndex: textId - 1,
        contentFingerprint: guard?.hashString?.(textarea.value) || null,
        sampledAt: Date.now(),
        top: 0,
        contentH: document.getElementById('lyrics-preview-viewfinder')?.scrollHeight || html.length,
        speed: getCurrentPrompterSpeedPreference(),
        playing: false,
        seekVersion: Number.isSafeInteger(base.seekVersion) ? base.seekVersion : 0,
    };
    lastPrompterSyncAt = lastPrompterSync.sampledAt;
    updatePreview();
    updatePreviewDockFromSync(lastPrompterSync);
    applyViewfinderFromPrompterSync();
    publishControllerSemanticPosition(true);
    return true;
}

window.eclyricsPrepareTextNdiPreview = () => {
    if (isPrompterWindowOpen()) return true;
    const textarea = getPrompterNavigationTextarea();
    const match = textarea?.id.match(/^textarea-(\d+)-(\d+)$/);
    if (!match) throw new Error('Choose a lyric block before starting NDI.');
    sendPrompt(parseInt(match[1], 10), parseInt(match[2], 10), {
        openIfClosed: false,
        controllerPreview: true,
        focusWindow: false,
    });
    return true;
};

window.eclyricsSetTextNdiRendererActive = active => {
    textNdiControllerActive = active === true;
    if (textNdiControllerActive) {
        watchControllerPreviewPromptClose();
    } else if (controllerPreviewResumeTimer) {
        window.clearInterval(controllerPreviewResumeTimer);
        controllerPreviewResumeTimer = 0;
    }
    if (textNdiControllerActive && !isPrompterWindowOpen()) {
        const liveTextarea = getLivePrompterTextarea();
        const match = liveTextarea?.id.match(/^textarea-(\d+)-(\d+)$/);
        if (match && (lastPrompterSync?.lineupKey !== getLineupKeyForTab(parseInt(match[1], 10))
            || lastPrompterSync?.currentIndex !== parseInt(match[2], 10) - 1)) {
            initializeControllerTextPreview(parseInt(match[1], 10), parseInt(match[2], 10));
        }
        if (lastPrompterSync?.playing) startControllerPreviewScroll();
        publishControllerSemanticPosition(true);
    } else {
        stopControllerPreviewScroll();
    }
    updatePreviewPrompterDock();
};

function isPrompterWindowOpen() {
    if (prompterPopupWindow && prompterPopupWindow.closed) {
        prompterPopupWindow = null;
        prompterBoundTabId = null;
    }
    return !!(prompterPopupWindow && !prompterPopupWindow.closed);
}

function getActivePrompterSpeed() {
    const fromSync = lastPrompterSync?.speed;
    if (typeof fromSync === 'number' && !Number.isNaN(fromSync)) return fromSync;
    return readSavedPreviewSpeed();
}

/* ─────────────────────────────────────────────────────────
 * DOCK HOLD-SCROLL — press-and-hold the ▲/▼ buttons to scroll continuously at scroll speed.
 *   ArrowUp/ArrowDown use a fixed 100px step per keypress (including OS key-repeat while held).
 *   Mouse wheel uses a fixed px step per tick.
 * ───────────────────────────────────────────────────────── */
/** px/sec per unit of scroll speed. Matches auto-scroll (play), which advances
 *  `scrollSpeed` px per animation frame (~60fps), i.e. scrollSpeed × 60 px/sec. */
const PREVIEW_HOLD_SCROLL_PX_PER_SPEED = 60;
/** dir: +1 scrolls toward the start (up), -1 toward the end (down). */
let previewHoldScroll = { raf: 0, dir: 0, lastTs: 0 };

function stopPreviewHoldScroll() {
    if (previewHoldScroll.raf) cancelAnimationFrame(previewHoldScroll.raf);
    previewHoldScroll = { raf: 0, dir: 0, lastTs: 0 };
}

function previewHoldScrollTick(ts) {
    if (!previewHoldScroll.dir) return;
    if (!isTextStageActive()) {
        stopPreviewHoldScroll();
        return;
    }
    const last = previewHoldScroll.lastTs || ts;
    const dtMs = Math.min(64, Math.max(0, ts - last));
    previewHoldScroll.lastTs = ts;
    const speed = getActivePrompterSpeed();
    const px = previewHoldScroll.dir * speed * PREVIEW_HOLD_SCROLL_PX_PER_SPEED * (dtMs / 1000);
    if (px !== 0) postPrompterControl({ action: 'scrollBy', delta: px });
    previewHoldScroll.raf = requestAnimationFrame(previewHoldScrollTick);
}

function startPreviewHoldScroll(dir) {
    if (!isTextStageActive()) return;
    if (previewHoldScroll.dir === dir && previewHoldScroll.raf) return;
    stopPreviewHoldScroll();
    previewHoldScroll.dir = dir;
    previewHoldScroll.lastTs = 0;
    previewHoldScroll.raf = requestAnimationFrame(previewHoldScrollTick);
}

/** Wire a dock arrow button to hold-to-scroll instead of a single step jump. */
function bindPreviewHoldScrollButton(btn, dir) {
    if (!btn) return;
    btn.addEventListener('pointerdown', (e) => {
        if (btn.disabled) return;
        e.preventDefault();
        if (e.pointerId != null && btn.setPointerCapture) {
            try {
                btn.setPointerCapture(e.pointerId);
            } catch (_) {
                /* ignore */
            }
        }
        startPreviewHoldScroll(dir);
    });
    btn.addEventListener('pointerup', stopPreviewHoldScroll);
    btn.addEventListener('pointercancel', stopPreviewHoldScroll);
    btn.addEventListener('lostpointercapture', stopPreviewHoldScroll);
    // Suppress the synthetic click so the button never performs a step jump.
    btn.addEventListener('click', (e) => e.preventDefault());
}

function updatePreviewPrompterDock() {
    const open = isTextStageActive();
    const dock = document.getElementById('preview-prompter-dock');
    const panel = document.getElementById('workspace-preview-panel');
    if (panel) {
        panel.tabIndex = 0;
    }
    if (dock) {
        dock.classList.toggle('is-inactive', !open);
    }
    [
        'preview-btn-play',
        'preview-btn-scroll-up',
        'preview-btn-scroll-down',
        'preview-btn-font-smaller',
        'preview-btn-font-larger',
        'preview-btn-width-narrow',
        'preview-btn-width-wider',
        'preview-btn-scroll-top',
        'preview-btn-theme',
        'preview-prompter-speed',
    ].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.disabled = !open;
    });
    updatePreviewAdjacentBlockButtons();
}

function updatePreviewDockFromSync(data) {
    if (!data || typeof data !== 'object') return;
    const speedEl = document.getElementById('preview-prompter-speed');
    const valEl = document.getElementById('preview-prompter-speed-val');
    const playBtn = document.getElementById('preview-btn-play');
    const themeBtn = document.getElementById('preview-btn-theme');
    if (typeof data.speed === 'number' && !Number.isNaN(data.speed) && speedEl) {
        const clamped = Math.min(
            PREVIEW_PROMPTER.speedMax,
            Math.max(PREVIEW_PROMPTER.speedMin, data.speed),
        );
        speedEl.value = String(clamped);
        if (valEl) valEl.textContent = clamped.toFixed(1);
        try {
            localStorage.setItem(PREVIEW_PROMPTER_SPEED_KEY, String(clamped));
        } catch (e) {
            /* ignore */
        }
    }
    if (playBtn && typeof data.playing === 'boolean') {
        playBtn.setAttribute('aria-pressed', data.playing ? 'true' : 'false');
        const icon = playBtn.querySelector('i');
        if (icon) icon.className = data.playing ? 'fa-solid fa-pause' : 'fa-solid fa-play';
    }
    if (data.theme === 'lyrics' || data.theme === 'bw') {
        try {
            localStorage.setItem(PREVIEW_STAGE_THEME_KEY, data.theme);
        } catch (e) {
            /* ignore */
        }
        applyPreviewStageTheme(data.theme);
    }
    if (themeBtn && (data.theme === 'lyrics' || data.theme === 'bw')) {
        themeBtn.setAttribute('aria-pressed', data.theme === 'lyrics' ? 'true' : 'false');
        const ti = themeBtn.querySelector('i');
        if (ti) {
            ti.className =
                data.theme === 'lyrics' ? 'fa-solid fa-palette' : 'fa-solid fa-circle-half-stroke';
        }
        themeBtn.title =
            data.theme === 'lyrics' ? 'Stage: blue lyrics (P) — click for black & white' : 'Stage: black & white (P) — click for blue lyrics';
    }
}

function readSavedPreviewSpeed() {
    const raw = localStorage.getItem(PREVIEW_PROMPTER_SPEED_KEY);
    const n = parseFloat(raw);
    if (!Number.isNaN(n) && n >= PREVIEW_PROMPTER.speedMin && n <= PREVIEW_PROMPTER.speedMax) return n;
    return PREVIEW_PROMPTER.defaultSpeed;
}

/** Prefer live prompter speed when open; otherwise slider / saved value. */
function getCurrentPrompterSpeedPreference() {
    if (isTextStageActive() && typeof lastPrompterSync?.speed === 'number' && !Number.isNaN(lastPrompterSync.speed)) {
        return Math.min(
            PREVIEW_PROMPTER.speedMax,
            Math.max(PREVIEW_PROMPTER.speedMin, lastPrompterSync.speed),
        );
    }
    const speedEl = document.getElementById('preview-prompter-speed');
    if (speedEl) {
        const n = parseFloat(speedEl.value);
        if (!Number.isNaN(n) && n >= PREVIEW_PROMPTER.speedMin && n <= PREVIEW_PROMPTER.speedMax) return n;
    }
    return readSavedPreviewSpeed();
}

function applySavedSpeedToSlider() {
    const v = readSavedPreviewSpeed();
    const speedEl = document.getElementById('preview-prompter-speed');
    const valEl = document.getElementById('preview-prompter-speed-val');
    if (speedEl) speedEl.value = String(v);
    if (valEl) valEl.textContent = v.toFixed(1);
}

function getPrompterShortcutsApi() {
    return typeof EclyricsPrompterShortcuts !== 'undefined' ? EclyricsPrompterShortcuts : null;
}

let adjacentBlockPressMatcher = null;

function isPreviewShortcutsDialogOpen() {
    const dlg = document.getElementById('preview-shortcuts-dialog');
    return dlg && !dlg.hidden;
}

/** Global prompter shortcuts (preview registry) — work everywhere except text fields and modals. */
function handleGlobalPrompterShortcut(event) {
    if (!document.getElementById("panel-text")?.classList.contains("is-active")) {
        adjacentBlockPressMatcher?.reset();
        return;
    }
    const sc = getPrompterShortcutsApi();
    if (!sc) return;

    const ctx = { prompterOpen: isTextStageActive() };
    if (sc.shouldIgnorePrompterShortcut(event, ctx)) {
        adjacentBlockPressMatcher?.reset();
        return;
    }

    const resolved = sc.resolvePrompterShortcut(event);
    if (!resolved) return;
    if (resolved.id !== 'adjacentBlock') adjacentBlockPressMatcher?.reset();

    event.preventDefault();

    switch (resolved.id) {
        case 'adjacentBlock':
            if (!adjacentBlockPressMatcher?.press(resolved.code, event.repeat)) return;
            goToAdjacentBlockAndSend(resolved.code === 'ArrowLeft' ? -1 : 1);
            break;
        case 'manualScroll':
            postPrompterControl({
                action: 'scrollBy',
                delta: (resolved.code === 'ArrowUp' ? 1 : -1) * PREVIEW_KEYBOARD_SCROLL_PX,
            });
            break;
        case 'fontSize':
            postPrompterKey(resolved.code, resolved.key);
            break;
        default:
            postPrompterKey(resolved.code, resolved.key);
            break;
    }
}

function initGlobalPrompterShortcuts() {
    const sc = getPrompterShortcutsApi();
    if (!sc) {
        console.error('[eclyrics] prompter-shortcuts.js must load before index.js');
        return;
    }
    sc.assertPrompterShortcutParity();
    adjacentBlockPressMatcher = sc.createDoublePressMatcher();
    sc.renderPreviewShortcutsList(document.getElementById('preview-shortcuts-dialog-list'));
    document.addEventListener('keydown', handleGlobalPrompterShortcut, true);
}

function getPrompterNavigationTextarea() {
    const liveTa = getLivePrompterTextarea();
    if (liveTa) return liveTa;
    return getSelectedTextareaForActiveTab();
}

function canNavigateAdjacentBlock(delta) {
    const ta = getPrompterNavigationTextarea();
    if (!ta) return false;
    const m = ta.id.match(/^textarea-(\d+)-(\d+)$/);
    if (!m) return false;
    const tabId = parseInt(m[1], 10);
    const textId = parseInt(m[2], 10) + delta;
    return !!document.getElementById(`textarea-${tabId}-${textId}`);
}

function updatePreviewAdjacentBlockButtons() {
    const prevBtn = document.getElementById('preview-btn-prev');
    const nextBtn = document.getElementById('preview-btn-next');
    if (prevBtn) prevBtn.disabled = !canNavigateAdjacentBlock(-1);
    if (nextBtn) nextBtn.disabled = !canNavigateAdjacentBlock(1);
}

function goToAdjacentBlockAndSend(delta) {
    const ta = getPrompterNavigationTextarea();
    if (!ta) return;
    const m = ta.id.match(/^textarea-(\d+)-(\d+)$/);
    if (!m) return;
    const tabId = parseInt(m[1], 10);
    const textId = parseInt(m[2], 10) + delta;
    const nextTa = document.getElementById(`textarea-${tabId}-${textId}`);
    if (!nextTa) return;
    if (getActiveTabId() !== tabId) showTabContent(tabId);
    selectTextarea(nextTa);
    sendPrompt(tabId, textId, { openIfClosed: false, focusWindow: false });
    updatePreviewAdjacentBlockButtons();
}

function openPreviewShortcutsDialog() {
    const dlg = document.getElementById('preview-shortcuts-dialog');
    const btn = document.getElementById('preview-shortcuts-help-btn');
    if (!dlg) return;
    dlg.hidden = false;
    dlg.setAttribute('aria-hidden', 'false');
    if (btn) btn.setAttribute('aria-expanded', 'true');
    document.getElementById('preview-shortcuts-dialog-close')?.focus();
}

function closePreviewShortcutsDialog() {
    const dlg = document.getElementById('preview-shortcuts-dialog');
    const btn = document.getElementById('preview-shortcuts-help-btn');
    if (!dlg) return;
    dlg.hidden = true;
    dlg.setAttribute('aria-hidden', 'true');
    if (btn) {
        btn.setAttribute('aria-expanded', 'false');
        btn.focus({ preventScroll: true });
    }
}

function initPreviewShortcutsDialog() {
    const helpBtn = document.getElementById('preview-shortcuts-help-btn');
    const backdrop = document.getElementById('preview-shortcuts-dialog-backdrop');
    const closeBtn = document.getElementById('preview-shortcuts-dialog-close');
    helpBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        openPreviewShortcutsDialog();
    });
    backdrop?.addEventListener('click', () => closePreviewShortcutsDialog());
    closeBtn?.addEventListener('click', () => closePreviewShortcutsDialog());
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape' || !isPreviewShortcutsDialogOpen()) return;
        e.preventDefault();
        closePreviewShortcutsDialog();
    });
}

function syncLiveBlockBadges() {
    document.querySelectorAll('#tab-content .textarea-cell').forEach((cell) => {
        const head = cell.querySelector('.textarea-cell-head');
        const existing = head?.querySelector('.textarea-cell-live-badge');
        if (cell.classList.contains('is-live')) {
            if (!existing && head) {
                const badge = document.createElement('span');
                badge.className = 'textarea-cell-live-badge';
                badge.textContent = 'LIVE';
                head.prepend(badge);
            }
            cell.setAttribute('aria-label', 'On stage — sent to prompter');
        } else {
            existing?.remove();
            cell.removeAttribute('aria-label');
        }
    });
}

function clearAllLiveBlocks() {
    document.querySelectorAll('#tab-content .textarea-cell.is-live').forEach((c) => {
        c.classList.remove('is-live');
    });
    syncLiveBlockBadges();
}

function getLivePrompterTextarea() {
    return document.querySelector('#tab-content .textarea-cell.is-live textarea');
}

function buildLineupForTab(tabId) {
    const blocks = [];
    for (let i = 1; ; i++) {
        const textarea = document.getElementById(`textarea-${tabId}-${i}`);
        if (!textarea) break;
        blocks.push('\n' + formatText(textarea.value));
    }
    return blocks;
}

function getLineupKeyForTab(tabId) {
    return `${SESSION_ID}-${tabId}`;
}

function buildTextLineupProjection(tabId) {
    const blocks = [];
    for (let textId = 1; ; textId++) {
        const textarea = document.getElementById(`textarea-${tabId}-${textId}`);
        if (!textarea) break;
        const source = window.eclyricsSmartQuotes?.normalizeSmartQuotes?.(textarea.value) || textarea.value;
        const lines = source.split(/\r?\n/).map((rawText, sourceLineIndex) => ({
            sourceLineIndex,
            text: rawText.replace(/§[rgbyvfznius]/g, '').replace(/\s+/g, ' ').trim(),
        })).filter((line) => line.text);
        blocks.push({
            blockIndex: textId - 1,
            title: lines[0]?.text || `Block ${textId}`,
            lines,
        });
    }
    return { lineupKey: getLineupKeyForTab(tabId), blocks };
}

function buildTextSongsProjection() {
    const activeTabId = getActiveTabId();
    const selectedTextarea = activeTabId == null ? null : textNum[activeTabId.toString()]?.[2];
    const selectedTextareaMatch = selectedTextarea?.id.match(/^textarea-(\d+)-(\d+)$/);
    const songs = [...document.querySelectorAll('#tabs-list .tab')].map((tab) => {
        const tabId = parseInt(tab.dataset.tabId, 10);
        return {
            ...buildTextLineupProjection(tabId),
            title: getTabLabel(tab) || `Tab ${tabId}`,
        };
    });
    return {
        activeLineupKey: activeTabId == null ? null : getLineupKeyForTab(activeTabId),
        activeBlockIndex: selectedTextareaMatch && parseInt(selectedTextareaMatch[1], 10) === activeTabId
            ? parseInt(selectedTextareaMatch[2], 10) - 1
            : null,
        songs,
    };
}

function publishTextLineupProjection() {
    document.dispatchEvent(new CustomEvent('eclyrics-text-lineup-updated', {
        detail: buildTextSongsProjection(),
    }));
}

window.eclyricsEditorPrompter = {
    getTextLineupProjection() {
        return buildTextSongsProjection();
    },
    getActiveLineup() {
        const tabId = getActiveTabId();
        return tabId == null ? null : buildTextLineupProjection(tabId);
    },
    getBoundLineupKey() {
        if (prompterBoundTabId == null || !isTextStageActive()) return null;
        return getLineupKeyForTab(prompterBoundTabId);
    },
    getBoundLineup() {
        if (prompterBoundTabId == null || !isTextStageActive()) return null;
        return buildTextLineupProjection(prompterBoundTabId);
    },
    navigateToSourceLine({ lineupKey, blockIndex, sourceLineIndex } = {}) {
        if (!isTextStageActive()) return false;
        if (
            typeof lineupKey !== 'string' ||
            !Number.isInteger(blockIndex) || blockIndex < 0 ||
            !Number.isInteger(sourceLineIndex)
        ) return false;

        const projection = buildTextSongsProjection();
        const song = projection.songs.find((entry) => entry.lineupKey === lineupKey);
        const block = song?.blocks.find((entry) => entry.blockIndex === blockIndex);
        if (!block?.lines.some((line) => line.sourceLineIndex === sourceLineIndex)) return false;

        const targetTab = [...document.querySelectorAll('#tabs-list .tab')].find((tab) => {
            const tabId = parseInt(tab.dataset.tabId, 10);
            return getLineupKeyForTab(tabId) === lineupKey;
        });
        if (!targetTab) return false;

        const tabId = parseInt(targetTab.dataset.tabId, 10);
        const currentPosition = lastPrompterSync;
        const targetBlockMarkup = buildLineupForTab(tabId)[blockIndex];
        const guard = getSyncGuardApi();
        const targetContentFingerprint =
            typeof targetBlockMarkup === 'string' && typeof guard?.hashString === 'function'
                ? guard.hashString(targetBlockMarkup)
                : null;
        const alreadyOnTarget =
            prompterBoundTabId === tabId &&
            currentPosition?.lineupKey === lineupKey &&
            currentPosition.currentIndex === blockIndex &&
            typeof currentPosition.contentFingerprint === 'string' &&
            typeof targetContentFingerprint === 'string' &&
            currentPosition.contentFingerprint === targetContentFingerprint;
        if (!alreadyOnTarget) {
            sendPrompt(tabId, blockIndex + 1, { openIfClosed: false, focusWindow: false });
        }

        return postPrompterControl({ action: 'goToSourceLine', lineupKey, blockIndex, sourceLineIndex });
    },
};

function schedulePrompterLineupSync(tabId) {
    const key = String(tabId);
    if (prompterLineupSyncTimers[key]) clearTimeout(prompterLineupSyncTimers[key]);
    prompterLineupSyncTimers[key] = setTimeout(() => {
        delete prompterLineupSyncTimers[key];
        pushLineupToOpenPrompter(tabId);
    }, 60);
}

function pushLineupToOpenPrompter(tabId) {
    if (!isPrompterWindowOpen()) return;
    if (prompterBoundTabId != null && tabId !== prompterBoundTabId) return;
    const lineupKey = getLineupKeyForTab(tabId);
    const data = buildLineupForTab(tabId);
    if (!window.eclyricsTauriBridge?.isTauri) {
        localStorage.setItem(lineupKey, JSON.stringify(data));
    }
    publishTextLineupProjection();
    postPrompterControl({ action: 'updateLineup', lineupKey, data });
}

function setLivePreviewHtml(vf, raw) {
    vf.className = '';
    vf.innerHTML = '\n' + formatText(raw);
}

function initPreviewViewfinderWheel() {
    const wheelZone = document.getElementById('preview-viewfinder-stage');
    if (!wheelZone) return;
    wheelZone.addEventListener(
        'wheel',
        (e) => {
            if (!isTextStageActive()) return;
            /* Do not capture Ctrl/meta + wheel — that is browser zoom, not a prompter control. */
            if (e.ctrlKey || e.metaKey) return;
            e.preventDefault();
            const delta = e.deltaY < 0 ? PREVIEW_WHEEL_SCROLL_PX : -PREVIEW_WHEEL_SCROLL_PX;
            postPrompterControl({ action: 'scrollBy', delta });
        },
        { passive: false },
    );
}

function initPreviewPrompterDock() {
    applySavedSpeedToSlider();
    updatePreviewPrompterDock();
    initPreviewShortcutsDialog();
    initPreviewViewfinderWheel();

    const playBtn = document.getElementById('preview-btn-play');
    const prevBtn = document.getElementById('preview-btn-prev');
    const nextBtn = document.getElementById('preview-btn-next');
    const scrollUpBtn = document.getElementById('preview-btn-scroll-up');
    const scrollDownBtn = document.getElementById('preview-btn-scroll-down');
    const fontSmBtn = document.getElementById('preview-btn-font-smaller');
    const fontLgBtn = document.getElementById('preview-btn-font-larger');
    const widthNarBtn = document.getElementById('preview-btn-width-narrow');
    const widthWidBtn = document.getElementById('preview-btn-width-wider');
    const scrollTopBtn = document.getElementById('preview-btn-scroll-top');
    const themeBtn = document.getElementById('preview-btn-theme');
    const speedEl = document.getElementById('preview-prompter-speed');
    const valEl = document.getElementById('preview-prompter-speed-val');

    if (playBtn) {
        playBtn.addEventListener('click', () => {
            if (playBtn.disabled) return;
            postPrompterControl({ action: 'playPause' });
        });
    }
    if (prevBtn) {
        prevBtn.addEventListener('click', () => {
            if (prevBtn.disabled) return;
            goToAdjacentBlockAndSend(-1);
        });
    }
    if (nextBtn) {
        nextBtn.addEventListener('click', () => {
            if (nextBtn.disabled) return;
            goToAdjacentBlockAndSend(1);
        });
    }
    bindPreviewHoldScrollButton(scrollUpBtn, 1);
    bindPreviewHoldScrollButton(scrollDownBtn, -1);
    if (fontSmBtn) {
        fontSmBtn.addEventListener('click', () => {
            if (fontSmBtn.disabled) return;
            postPrompterKey('BracketLeft', '[');
        });
    }
    if (fontLgBtn) {
        fontLgBtn.addEventListener('click', () => {
            if (fontLgBtn.disabled) return;
            postPrompterKey('BracketRight', ']');
        });
    }
    if (widthNarBtn) {
        widthNarBtn.addEventListener('click', () => {
            if (widthNarBtn.disabled) return;
            postPrompterKey('Minus', '-');
        });
    }
    if (widthWidBtn) {
        widthWidBtn.addEventListener('click', () => {
            if (widthWidBtn.disabled) return;
            postPrompterKey('Equal', '=');
        });
    }
    if (scrollTopBtn) {
        scrollTopBtn.addEventListener('click', () => {
            if (scrollTopBtn.disabled) return;
            postPrompterKey('KeyT', 't');
        });
    }
    if (themeBtn) {
        themeBtn.addEventListener('click', () => {
            if (themeBtn.disabled) return;
            postPrompterControl({ action: 'toggleTheme' });
        });
    }
    if (speedEl) {
        speedEl.addEventListener('input', () => {
            const v = parseFloat(speedEl.value);
            if (Number.isNaN(v)) return;
            if (valEl) valEl.textContent = v.toFixed(1);
            localStorage.setItem(PREVIEW_PROMPTER_SPEED_KEY, String(v));
            postPrompterControl({ action: 'setSpeed', speed: v });
        });
    }

    window.addEventListener('focus', () => updatePreviewPrompterDock());
    window.addEventListener('blur', stopPreviewHoldScroll);
    updatePreviewDockFromSync(lastPrompterSync || defaultPrompterSync());
}

function handlePrompterWorkspaceShortcutMessage(event) {
    if (!prompterPopupWindow || event.source !== prompterPopupWindow) return;
    const msg = event.data;
    if (!msg || msg.type !== 'eclyrics-workspace-shortcut') return;
    switch (msg.id) {
        case 'send':
            sendActiveBlockToPrompter();
            break;
        case 'adjacentBlock': {
            const delta = msg.delta === 1 ? 1 : msg.delta === -1 ? -1 : 0;
            if (delta) goToAdjacentBlockAndSend(delta);
            break;
        }
        default:
            break;
    }
}

function initPrompterBroadcast() {
    window.addEventListener('message', handlePrompterWorkspaceShortcutMessage);

    if (window.eclyricsTauriBridge?.isTauri) {
        window.eclyricsTauriBridge.onTextOutputMessage((message) => {
            handlePrompterWorkspaceShortcutMessage({ data: message, source: prompterPopupWindow });
        });
    }

    try {
        prompterBroadcast = new BroadcastChannel(PROMPTER_BC_NAME);
    } catch (e) {
        prompterBroadcast = null;
    }
    if (prompterBroadcast) {
        prompterBroadcast.onmessage = (ev) => {
            if (ev.data?.type === 'eclyrics-prompter-position') {
                const previousPosition = lastPrompterPosition;
                if (
                    ev.data.sourceLineIndex === null &&
                    Number.isInteger(previousPosition?.sourceLineIndex) &&
                    ev.data.lineupKey === previousPosition.lineupKey &&
                    ev.data.blockIndex === previousPosition.blockIndex
                ) {
                    return;
                }
                lastPrompterPosition = ev.data;
                updatePreviewFutureLineOpacity();
                return;
            }
            const guard = getSyncGuardApi();
            const normalized = guard ? guard.normalizeSyncPayload(ev.data) : ev.data;
            ingestPrompterSyncBroadcast(normalized);
        };
    }

    const wrap = document.querySelector('.preview-viewfinder-16x9');
    const slot = document.querySelector('.preview-viewfinder-slot');
    if (typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(() => applyViewfinderFromPrompterSync());
        if (wrap) ro.observe(wrap);
        if (slot) ro.observe(slot);
    }
}

function getActiveTabId() {
    const t = document.querySelector('#tabs-list .tab.active');
    return t ? parseInt(t.dataset.tabId, 10) : null;
}

const BLOCK_TITLE_MAX_LEN = 35;

function firstLineFromValue(text) {
    if (!text || !String(text).trim()) return '';
    const line = String(text).trim().split(/\r?\n/)[0].trim();
    return line.replace(/\s+/g, ' ');
}

function truncateTitle(s) {
    const t = String(s);
    if (t.length <= BLOCK_TITLE_MAX_LEN) return t;
    return `${t.slice(0, BLOCK_TITLE_MAX_LEN - 1)}…`;
}

function blockNumberFallbackLabel(textarea) {
    const m = textarea?.id.match(/^textarea-\d+-(\d+)$/);
    return m ? `BLOCK ${m[1]}` : 'BLOCK';
}

function getBlockTitleFull(textarea) {
    if (!textarea) return '—';
    if (!textarea.value.trim()) return blockNumberFallbackLabel(textarea);
    return firstLineFromValue(textarea.value) || blockNumberFallbackLabel(textarea);
}

function getBlockTitleDisplay(textarea) {
    return truncateTitle(getBlockTitleFull(textarea));
}

function updateBlockCellLabel(textarea) {
    const label = textarea.closest('.textarea-cell')?.querySelector('.textarea-cell-label');
    if (label) label.textContent = getBlockTitleDisplay(textarea);
}

function refreshAllBlockLabelsInTab(tabId) {
    document.querySelectorAll(`#tab-${tabId} textarea`).forEach((ta) => updateBlockCellLabel(ta));
}

function hasSendableContentInTab(tabId) {
    if (tabId == null) return false;
    return [...document.querySelectorAll(`#tab-${tabId} textarea`)].some((ta) => !isBlockEmpty(ta));
}
window.eclyricsCanBroadcastText = () => hasSendableContentInTab(getActiveTabId());

function updateActiveBlockToolbar() {
    const titleEl = document.getElementById('selected-block-title');
    const titleBtn = document.getElementById('selected-block-title-btn');
    const sendBtn = document.getElementById('send-prompter-btn');
    const canSend = hasSendableContentInTab(getActiveTabId());
    const sendTitle = canSend
        ? 'Choose where to broadcast the active lineup'
        : 'Add content to the active lineup before broadcasting';
    const ta = getSelectedTextareaForActiveTab();

    if (!ta || !document.body.contains(ta)) {
        if (titleEl) titleEl.textContent = '—';
        if (titleBtn) titleBtn.disabled = true;
        if (sendBtn) {
            sendBtn.disabled = !canSend;
            sendBtn.title = sendTitle;
        }
        updatePreviewAdjacentBlockButtons();
        return;
    }

    if (titleEl) {
        const full = getBlockTitleFull(ta);
        titleEl.textContent = full;
        titleEl.title = full;
    }
    if (titleBtn) titleBtn.disabled = false;

    if (sendBtn) {
        sendBtn.disabled = !canSend;
        sendBtn.title = sendTitle;
    }
    updatePreviewAdjacentBlockButtons();
}

function closeBlockTabsForTextarea(textareaId) {
    if (blockEditorSession?.sourceId === textareaId) closeBlockEditor();
}

function closeBlockTabsForSongTab(tabId) {
    if (blockEditorSession?.sourceId?.startsWith(`textarea-${tabId}-`)) closeBlockEditor();
}

function selectTextarea(textarea) {
    const m = textarea.id.match(/^textarea-(\d+)-(\d+)$/);
    if (!m) return;
    const tabId = m[1];
    const previousSelectedTextarea = textNum[tabId]?.[2];
    const previousSelectedIndex = previousSelectedTextarea?.id.match(/^textarea-(\d+)-(\d+)$/);
    const selectionChanged = previousSelectedTextarea !== textarea
        || previousSelectedIndex?.[2] !== m[2];

    document.querySelectorAll(`#tab-${tabId} .textarea-cell.is-selected`).forEach((cell) => {
        cell.classList.remove('is-selected');
    });

    const cell = textarea.closest('.textarea-cell');
    if (cell) cell.classList.add('is-selected');

    textNum[tabId][2] = textarea;
    updateActiveBlockToolbar();
    updatePreview();
    if (selectionChanged && getActiveTabId() === parseInt(tabId, 10)) {
        publishTextLineupProjection();
    }
}

function getSelectedTextareaForActiveTab() {
    const tabId = getActiveTabId();
    if (!tabId || !textNum[tabId.toString()]) return null;

    let ta = textNum[tabId.toString()][2];
    if (ta && document.body.contains(ta)) return ta;

    const first = document.querySelector(`#tab-${tabId} textarea`);
    if (first) selectTextarea(first);
    return first;
}

function updateLiveViewfinder() {
    const vf = document.getElementById('lyrics-preview-viewfinder');
    if (!vf) return;

    const liveTa = getLivePrompterTextarea();
    if (!liveTa) {
        vf.className = 'preview-empty';
        vf.textContent = isPrompterWindowOpen()
            ? 'Nothing on stage yet — choose a block and tap Broadcast, or use prev / next after a broadcast.'
            : 'Choose Broadcast to open the selected outputs. This strip mirrors the projection.';
        applyViewfinderFromPrompterSync();
        return;
    }

    const stageHtml = getPrompterStageBlockHtml();
    if (stageHtml != null && stageHtml.trim()) {
        vf.className = '';
        vf.innerHTML = stageHtml;
    } else {
        const raw = liveTa.value;
        if (!raw.trim()) {
            vf.className = 'preview-empty';
            vf.textContent = 'The live block is empty.';
        } else {
            setLivePreviewHtml(vf, raw);
        }
    }
    applyViewfinderFromPrompterSync();
    updatePreviewFutureLineOpacity();
}

function updatePreview() {
    syncActiveBlockTabEditor();
    updateLiveViewfinder();
}

function blockTabIdForTextarea(textarea) {
    return textarea?.id ? `block-tab-${textarea.id}` : null;
}

function syncBlockEditorFromSource() {
    if (!blockEditorSession) return;
    const source = document.getElementById(blockEditorSession.sourceId);
    if (!source || !document.body.contains(source)) return;
    if (blockEditorSession.editor.value !== source.value) {
        blockEditorSession.editor.value = source.value;
    }
}

function syncBlockTabEditor(blockTabId) {
    if (!blockEditorSession || blockEditorSession.blockTabId !== blockTabId) return;
    syncBlockEditorFromSource();
}

function syncActiveBlockTabEditor() {
    if (activeBlockTabId && blockEditorSession) syncBlockEditorFromSource();
}

function syncSourceFromBlockEditor() {
    if (!blockEditorSession) return;
    const source = document.getElementById(blockEditorSession.sourceId);
    if (!source) return;
    if (source.value !== blockEditorSession.editor.value) {
        source.value = blockEditorSession.editor.value;
        source.dispatchEvent(new Event('input', { bubbles: true }));
    }
}

function syncSourceFromBlockTab(blockTabId) {
    if (!blockEditorSession || blockEditorSession.blockTabId !== blockTabId) return;
    syncSourceFromBlockEditor();
}

function refreshBlockEditorChrome() {
    if (!blockEditorSession) return;
    const source = document.getElementById(blockEditorSession.sourceId);
    if (!source) return;
    const paneTitle = blockEditorSession.pane.querySelector('.block-tab-pane-title');
    if (paneTitle) {
        const full = getBlockTitleFull(source);
        paneTitle.textContent = full;
        paneTitle.title = full;
    }
}

function refreshBlockTabChrome(blockTabId) {
    if (!blockEditorSession || blockEditorSession.blockTabId !== blockTabId) return;
    refreshBlockEditorChrome();
}

function syncBlockTabsChromeVisibility() {
    /* Block lyric tabs removed — one editor pane, no toolbar chips. */
}

function setEditorViewMode(mode) {
    const grid = document.getElementById('tab-content');
    const blockContent = document.getElementById('block-tab-content');
    if (!grid || !blockContent) return;
    const showBlock = mode === 'block';
    grid.hidden = showBlock;
    blockContent.hidden = !showBlock;
    syncBlockTabsChromeVisibility();
}

function showBlockEditor() {
    if (!blockEditorSession) return;
    activeBlockTabId = blockEditorSession.blockTabId;
    blockEditorSession.pane.style.display = 'flex';
    setEditorViewMode('block');
    syncBlockEditorFromSource();
    blockEditorSession.editor.focus();
}

function showGridEditor() {
    if (blockEditorSession) syncSourceFromBlockEditor();
    activeBlockTabId = null;
    setEditorViewMode('grid');
    const tabId = getActiveTabId();
    if (tabId) {
        const activeContent = document.getElementById(`tab-${tabId}`);
        if (activeContent) activeContent.style.display = 'block';
    }
}

function closeBlockEditor() {
    if (!blockEditorSession) return;
    syncSourceFromBlockEditor();
    blockEditorSession.pane.style.display = 'none';
    blockEditorSession = null;
    activeBlockTabId = null;
    showGridEditor();
}

function closeBlockTab(blockTabId) {
    if (!blockEditorSession || blockEditorSession.blockTabId !== blockTabId) return;
    closeBlockEditor();
}

function ensureBlockEditorPane() {
    if (blockEditorSession?.pane && document.body.contains(blockEditorSession.pane)) {
        return blockEditorSession;
    }

    const pane = document.createElement('div');
    pane.classList.add('block-tab-pane');
    pane.id = 'block-editor-pane';
    pane.style.display = 'none';

    const head = document.createElement('div');
    head.classList.add('block-tab-pane-head');
    const paneTitle = document.createElement('h3');
    paneTitle.classList.add('block-tab-pane-title');
    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.classList.add('block-tab-back-btn');
    backBtn.innerHTML =
        '<i class="fa-solid fa-table-cells" aria-hidden="true"></i><span>Back to blocks</span>';
    backBtn.addEventListener('click', () => showGridEditor());
    head.appendChild(paneTitle);
    head.appendChild(backBtn);

    const editor = document.createElement('textarea');
    editor.classList.add('block-tab-editor');
    editor.spellcheck = false;
    editor.addEventListener('input', () => {
        syncSourceFromBlockEditor();
        refreshBlockEditorChrome();
    });
    editor.addEventListener('paste', () => {
        setTimeout(() => {
            syncSourceFromBlockEditor();
            refreshBlockEditorChrome();
        }, 0);
    });

    pane.appendChild(head);
    pane.appendChild(editor);
    document.getElementById('block-tab-content')?.appendChild(pane);

    blockEditorSession = {
        blockTabId: 'block-editor-pane',
        sourceId: '',
        pane,
        editor,
    };
    return blockEditorSession;
}

function openBlockTab(textarea) {
    if (!textarea?.id) return;
    const blockTabId = blockTabIdForTextarea(textarea);
    if (!blockTabId) return;

    selectTextarea(textarea);

    const session = ensureBlockEditorPane();
    if (session.sourceId && session.sourceId !== textarea.id) {
        syncSourceFromBlockEditor();
    }

    session.blockTabId = blockTabId;
    session.sourceId = textarea.id;
    session.editor.value = textarea.value;
    session.editor.placeholder = textarea.placeholder;
    refreshBlockEditorChrome();
    showBlockEditor();
}

function syncThemeToggle(dark) {
    document.documentElement.classList.toggle('dark', dark);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    const btn = document.getElementById('theme-toggle');
    const label = document.getElementById('theme-toggle-label');
    if (!btn || !label) return;
    const icon = btn.querySelector('i');
    const modeLabel = dark ? 'Light mode' : 'Dark mode';
    btn.setAttribute('aria-pressed', dark ? 'true' : 'false');
    btn.setAttribute('aria-label', modeLabel);
    btn.title = modeLabel;
    label.textContent = modeLabel;
    if (icon) icon.className = dark ? 'fa-solid fa-sun' : 'fa-solid fa-moon';
}

const SIDEBAR_COMPACT_MAX_PX = 1200;
let compactSidebarMq = null;

function syncCompactSidebarClass() {
    const shell = document.getElementById('app-shell');
    if (!shell) return;
    const compact = compactSidebarMq
        ? compactSidebarMq.matches
        : window.innerWidth <= SIDEBAR_COMPACT_MAX_PX;
    shell.classList.toggle('sidebar-compact', compact);
}

function initCompactSidebarChrome() {
    compactSidebarMq = window.matchMedia(`(max-width: ${SIDEBAR_COMPACT_MAX_PX}px)`);
    syncCompactSidebarClass();
    if (typeof compactSidebarMq.addEventListener === 'function') {
        compactSidebarMq.addEventListener('change', syncCompactSidebarClass);
    } else if (typeof compactSidebarMq.addListener === 'function') {
        compactSidebarMq.addListener(syncCompactSidebarClass);
    }
    window.addEventListener('resize', syncCompactSidebarClass);
}

function syncSidebarToggle(collapsed) {
    const shell = document.getElementById('app-shell');
    const btn = document.getElementById('sidebar-toggle');
    if (!shell || !btn) return;
    const icon = btn.querySelector('i');
    btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    btn.title = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
    if (icon) {
        icon.className = collapsed ? 'fa-solid fa-angles-right' : 'fa-solid fa-angles-left';
    }
}

function initSidebarCollapse() {
    const shell = document.getElementById('app-shell');
    const btn = document.getElementById('sidebar-toggle');
    if (!shell || !btn) return;

    if (localStorage.getItem('eclyrics-sidebar-collapsed') === '1') {
        shell.classList.add('sidebar-collapsed');
        syncSidebarToggle(true);
    }

    btn.addEventListener('click', () => {
        const collapsed = shell.classList.toggle('sidebar-collapsed');
        localStorage.setItem('eclyrics-sidebar-collapsed', collapsed ? '1' : '0');
        syncSidebarToggle(collapsed);
    });
}

function sendActiveBlockToPrompter() {
    const sendBtn = document.getElementById('send-prompter-btn');
    if (sendBtn?.disabled) return;
    window.eclyricsOpenTextBroadcast?.();
}

function sendTextareaToPrompter(textarea, options = {}) {
    const match = textarea?.id.match(/^textarea-(\d+)-(\d+)$/);
    if (!match) return;
    sendPrompt(parseInt(match[1], 10), parseInt(match[2], 10), options);
}

let textExternalOutputActive = false;
window.eclyricsIsTextOutputExternal = () => {
    if (!isPrompterWindowOpen()) {
        textExternalOutputActive = false;
        return false;
    }
    return textExternalOutputActive;
};
window.eclyricsSetTextOutputExternal = value => { textExternalOutputActive = value === true; };
window.eclyricsEnsureTextOutput = () => {
    if (isPrompterWindowOpen()) return prompterPopupWindow;
    const textarea = getSelectedTextareaForActiveTab();
    if (!textarea) throw new Error('Choose a lyric block before broadcasting.');
    sendTextareaToPrompter(textarea, { forceOpen: true });
    if (!isPrompterWindowOpen()) throw new Error('Could not open the Text prompt. Allow pop-ups and try again.');
    return prompterPopupWindow;
};
window.eclyricsPrepareTextBroadcast = () => {
    const liveOutputHtml = getPrompterStageBlockHtml();
    const currentOutputIsOpen = isTextStageActive() && lastPrompterSync && typeof liveOutputHtml === 'string';
    let sync;
    let html;
    if (currentOutputIsOpen) {
        sync = { ...lastPrompterSync };
        html = liveOutputHtml;
    } else {
        const textarea = getSelectedTextareaForActiveTab();
        const match = textarea?.id.match(/^textarea-(\d+)-(\d+)$/);
        if (!textarea || !match) return false;
        const tabId = parseInt(match[1], 10);
        const textId = parseInt(match[2], 10);
        const guard = getSyncGuardApi();
        sync = {
            ...defaultPrompterSync(),
            lineupKey: getLineupKeyForTab(tabId),
            currentIndex: textId - 1,
            contentFingerprint: guard?.hashString?.(textarea.value) || null,
            sampledAt: Date.now(),
            playing: false,
            top: 0,
        };
        html = `\n${formatText(textarea.value)}`;
    }
    if (typeof html !== 'string') return false;
    window.eclyricsPromptSharing?.publishPrompterSync(sync, html);
    return true;
};

function initShell() {
    initCompactSidebarChrome();
    initSidebarCollapse();
    initPrompterBroadcast();
    initPrompterParityGuard();
    initBlockSourceDialog();
    initPreviewPrompterDock();
    initGlobalPrompterShortcuts();
    applyViewfinderFromPrompterSync();

    window.addEventListener('storage', (e) => {
        if (e.key !== 'eclyrics-prompter-fontSize' && e.key !== 'eclyrics-prompter-width') return;
        if (!isPrompterWindowOpen()) return;
        postPrompterControl({ action: 'requestSync' });
    });

    let saved = localStorage.getItem('eclyrics-theme');
    if (saved !== 'light' && saved !== 'dark') {
        saved = 'dark';
        localStorage.setItem('eclyrics-theme', saved);
    }
    const dark = saved === 'dark';
    document.documentElement.classList.toggle('dark', dark);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    syncThemeToggle(dark);

    const themeBtn = document.getElementById('theme-toggle');
    if (themeBtn) {
        themeBtn.addEventListener('click', () => {
            const dark = document.documentElement.classList.toggle('dark');
            localStorage.setItem('eclyrics-theme', dark ? 'dark' : 'light');
            document.documentElement.dataset.theme = dark ? 'dark' : 'light';
            syncThemeToggle(dark);
        });
    }

    const panelRoutes = {
        text: '/text-lyrics',
        image: '/image-lyrics',
        video: '/video-lyrics',
        admin: '/admin',
    };
    const signInRoute = '/sign-in';
    const routePanels = Object.fromEntries(Object.entries(panelRoutes).map(([id, route]) => [route, id]));
    const normalizePath = (pathname) => (pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname);
    const currentRoute = () => {
        const pathname = window.location.pathname;
        const normalizedPath = normalizePath(pathname);
        if (normalizedPath === signInRoute) {
            if (pathname !== signInRoute) {
                window.history.replaceState(null, '', `${signInRoute}${window.location.search}${window.location.hash}`);
            }
            return { id: 'sign-in', path: signInRoute };
        }
        const id = routePanels[normalizedPath];
        if (id) {
            if (pathname !== normalizedPath) {
                window.history.replaceState(null, '', `${normalizedPath}${window.location.search}${window.location.hash}`);
            }
            return { id, path: normalizedPath };
        }
        window.history.replaceState(null, '', `${panelRoutes.text}${window.location.search}${window.location.hash}`);
        return { id: 'text', path: panelRoutes.text };
    };
    const allowedReturnTo = (value) => {
        if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return null;
        try {
            const url = new URL(value, window.location.origin);
            if (url.origin !== window.location.origin) return null;
            const pathname = normalizePath(url.pathname);
            if (!routePanels[pathname]) return null;
            return `${pathname}${url.search}${url.hash}`;
        } catch {
            return null;
        }
    };
    const navigateTo = (destination, replace = true) => {
        if (replace) window.history.replaceState(null, '', destination);
        else window.history.pushState(null, '', destination);
        syncRoute();
    };
    const clearPanelSelection = () => {
        document.querySelectorAll('.sidebar-nav button').forEach((button) => {
            button.classList.remove('is-active');
            button.removeAttribute('aria-current');
        });
        document.querySelectorAll('.app-main .panel').forEach((panel) => panel.classList.remove('is-active'));
    };
    const selectPanel = (id) => {
        if (id === 'admin' && !window.__eclyricsAuth?.isAdmin) return false;
        const panel = document.getElementById(`panel-${id}`);
        const button = document.querySelector(`.sidebar-nav button[data-panel="${id}"]`);
        if (!panel || !button) return false;

        document.querySelectorAll('.sidebar-nav button').forEach((btn) => {
            const selected = btn === button;
            btn.classList.toggle('is-active', selected);
            if (selected) btn.setAttribute('aria-current', 'page');
            else btn.removeAttribute('aria-current');
        });
        document.querySelectorAll('.app-main .panel').forEach((item) => item.classList.toggle('is-active', item === panel));
        if (id === 'admin' && typeof window.eclyricsLoadAdminPanel === 'function') {
            window.eclyricsLoadAdminPanel();
        }
        return true;
    };
    const syncRoute = () => {
        const route = currentRoute();
        const auth = window.__eclyricsAuth || {};
        if (route.id === 'sign-in') clearPanelSelection();
        if (!auth.ready) return;

        if (!auth.user) {
            if (route.id === 'sign-in') return;
            const destination = `${route.path}${window.location.search}${window.location.hash}`;
            navigateTo(`${signInRoute}?returnTo=${encodeURIComponent(destination)}`);
            return;
        }

        if (route.id === 'sign-in') {
            const requested = new URLSearchParams(window.location.search).get('returnTo');
            const destination = allowedReturnTo(requested) || panelRoutes.text;
            const destinationUrl = new URL(destination, window.location.origin);
            const destinationPath = normalizePath(destinationUrl.pathname);
            if (destinationPath === panelRoutes.admin && !auth.isAdmin) {
                navigateTo(`${panelRoutes.text}${destinationUrl.search}${destinationUrl.hash}`);
                return;
            }
            navigateTo(destination);
            return;
        }

        if (route.id === 'admin' && !auth.isAdmin) {
            navigateTo(`${panelRoutes.text}${window.location.search}${window.location.hash}`);
            return;
        }
        selectPanel(route.id);
    };

    syncRoute();
    window.addEventListener('popstate', syncRoute);
    document.addEventListener('eclyrics-auth-changed', syncRoute);

    document.querySelectorAll('.sidebar-nav button').forEach((btn) => {
        btn.addEventListener('click', () => {
            const id = btn.dataset.panel;
            if (!selectPanel(id)) return;
            const route = panelRoutes[id];
            if (route) {
                window.history.pushState(null, '', `${route}${window.location.search}${window.location.hash}`);
            }
        });
    });

    document.getElementById('selected-block-title-btn')?.addEventListener('click', () => {
        const ta = getSelectedTextareaForActiveTab();
        if (ta) openBlockTab(ta);
    });

    const tc = document.getElementById('tab-content');
    if (tc) {
        tc.addEventListener('focusin', (e) => {
            if (e.target.matches && e.target.matches('textarea')) selectTextarea(e.target);
        });
        tc.addEventListener('input', (e) => {
            if (!e.target.matches || !e.target.matches('textarea')) return;
            const m = e.target.id.match(/^textarea-(\d+)-(\d+)$/);
            const tid = m ? parseInt(m[1], 10) : null;
            if (tid != null) {
                refreshAllBlockLabelsInTab(tid);
                if (e.target.closest('.textarea-cell.is-live')) {
                    pushLineupToOpenPrompter(tid);
                    updateLiveViewfinder();
                } else {
                    schedulePrompterLineupSync(tid);
                }
                publishTextLineupProjection();
            }
            const blockTabId = blockTabIdForTextarea(e.target);
            if (blockTabId && blockEditorSession?.blockTabId === blockTabId) {
                syncBlockTabEditor(blockTabId);
            }
            const sel = tid != null && textNum[tid.toString()] ? textNum[tid.toString()][2] : null;
            if (tid !== getActiveTabId()) return;
            if (sel === e.target) {
                updatePreview();
                updateActiveBlockToolbar();
            }
        });
    }
}

function getTabLabel(tab) {
    return tab?.querySelector('.tab-label')?.textContent?.trim() || '';
}

function setTabLabel(tab, name) {
    const label = tab?.querySelector('.tab-label');
    if (label && name) label.textContent = name.trim();
}

function buildTabElement(tabId, labelText) {
    const tab = document.createElement('li');
    tab.classList.add('tab');
    tab.dataset.tabId = String(tabId);

    const label = document.createElement('span');
    label.className = 'tab-label';
    label.textContent = labelText;

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'tab-edit-btn';
    editBtn.title = 'Rename tab';
    editBtn.setAttribute('aria-label', 'Rename tab');
    editBtn.innerHTML = '<i class="fa-solid fa-pen" aria-hidden="true"></i>';
    editBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        startTabInlineRename(tab);
    });

    const closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.className = 'tab-close-btn close-btn';
    closeButton.setAttribute('aria-label', 'Close tab');
    closeButton.textContent = '×';
    closeButton.addEventListener('click', (e) => {
        e.stopPropagation();
        handleTabClose(tab);
    });

    tab.append(label, editBtn, closeButton);
    tab.addEventListener('dblclick', (e) => {
        if (e.target.closest('.tab-close-btn, .tab-edit-btn')) return;
        startTabInlineRename(tab);
    });

    return tab;
}

function addTab() {
    if (activeTabs.length >= 10) {
        alert('Maximum 10 tabs allowed.');
        return 0;
    }

    tabCount++;
    activeTabs.push(tabCount);
    textNum[tabCount.toString()] = [0, null, null];

    const tab = buildTabElement(tabCount, `Tab ${tabCount}`);

    document.getElementById('tabs-list').appendChild(tab);
    addTabContent(tabCount);
    showTabContent(tabCount);
    return tabCount;
}


function isBlockEmpty(textarea) {
    return !textarea?.value.trim();
}

function getTabIdFromTextarea(textarea) {
    const m = textarea?.id.match(/^textarea-(\d+)-/);
    return m ? parseInt(m[1], 10) : null;
}

function updateBlockCellState(textarea) {
    const cell = textarea?.closest('.textarea-cell');
    if (!cell) return;
    const empty = isBlockEmpty(textarea);
    cell.classList.toggle('is-empty', empty);
    if (!empty) cell.classList.remove('is-paste-focus');
}

function countEmptyBlocksInTab(tabId) {
    return [...document.querySelectorAll(`#tab-${tabId} textarea`)].filter(isBlockEmpty).length;
}

/** Always keep at least one empty block with + available for new lyrics. */
function maintainEmptySlotForTab(tabId) {
    const tab = document.getElementById(`tab-${tabId}`);
    if (!tab) return;
    const container = tab.querySelector('.textareas-container');
    if (!container) return;
    let guard = 0;
    while (countEmptyBlocksInTab(tabId) === 0 && guard < 3) {
        addSingleBlock(container, tabId);
        guard++;
    }
}

function formatBlockLyricsContent(title, lyricsBody) {
    const heading = (title || '').trim();
    const body = (lyricsBody || '').trim();
    if (!heading) return body;
    if (!body) return heading;
    return `${heading}\n\n${body}`;
}

function isBlockPlaceholderLine(line) {
    return /^BLOCK\s+\d+$/i.test(String(line || '').trim());
}

function isBlockPlaceholderTitle(title) {
    const lines = String(title || '')
        .split(/\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    return lines.length > 0 && lines.every(isBlockPlaceholderLine);
}

/** Remove leading "BLOCK N" lines left from empty blocks or partial paste-mode state. */
function stripLeadingBlockPlaceholderLines(text) {
    const lines = String(text || '')
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .split('\n');
    let i = 0;
    while (i < lines.length) {
        const trimmed = lines[i].trim();
        if (!trimmed) {
            i++;
            continue;
        }
        if (isBlockPlaceholderLine(trimmed)) {
            i++;
            continue;
        }
        break;
    }
    while (i < lines.length && !lines[i].trim()) i++;
    return lines.slice(i).join('\n');
}

/** Parse clipboard text: title + blank line + lyrics, or lyrics only. */
function parseClipboardLyrics(raw) {
    const text = String(raw || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const trimmed = text.trim();
    if (!trimmed) return { title: null, lyrics: '' };

    const lines = text.split('\n');
    const firstBlank = lines.findIndex((line, i) => i > 0 && line.trim() === '');
    if (firstBlank > 0) {
        let title = lines.slice(0, firstBlank).join('\n').trim();
        let lyrics = lines.slice(firstBlank + 1).join('\n').trim();
        if (title && lyrics) {
            if (isBlockPlaceholderTitle(title)) {
                lyrics = stripLeadingBlockPlaceholderLines(`${title}\n\n${lyrics}`);
                title = null;
            } else {
                lyrics = stripLeadingBlockPlaceholderLines(lyrics);
            }
            if (title) return { title, lyrics };
            if (lyrics) return { title: null, lyrics };
        }
    }

    return { title: null, lyrics: stripLeadingBlockPlaceholderLines(trimmed) };
}

function applyRawLyricsPaste(textarea, raw) {
    if (!textarea) return;
    const text = String(raw || '');
    if (!text.trim()) {
        activateBlockPasteMode(textarea);
        return;
    }
    const { title, lyrics } = parseClipboardLyrics(text);
    applyLyricsToBlock(textarea, lyrics, title || '', '', { uppercaseTitle: false });
    const cell = textarea.closest('.textarea-cell');
    if (cell) cell.classList.remove('is-paste-focus');
}

async function pasteLyricsFromClipboard(textarea, rawText) {
    if (!textarea) return;
    if (rawText !== undefined) {
        applyRawLyricsPaste(textarea, rawText);
        return;
    }
    try {
        applyRawLyricsPaste(textarea, await navigator.clipboard.readText());
    } catch (e) {
        activateBlockPasteMode(textarea);
    }
}

function onBlockContentChanged(textarea) {
    const tabId = getTabIdFromTextarea(textarea);
    if (tabId == null) return;
    delete textarea.dataset.blockTitle;
    updateBlockCellState(textarea);
    updateBlockCellLabel(textarea);
    const blockTabId = blockTabIdForTextarea(textarea);
    if (blockTabId && blockEditorSession?.sourceId === textarea.id) refreshBlockTabChrome(blockTabId);
    if (tabId === getActiveTabId()) updateActiveBlockToolbar();
    maintainEmptySlotForTab(tabId);
}

function applyLyricsToBlock(
    textarea,
    lyrics,
    title,
    hymnNum = '',
    { uppercaseTitle = true, adaptationLabel = '' } = {},
) {
    if (!textarea) return;
    delete textarea.dataset.blockTitle;
    let resolvedTitle = String(title ?? '').trim();
    if (uppercaseTitle && resolvedTitle) resolvedTitle = resolvedTitle.toUpperCase();
    const hymnNumText = String(hymnNum || '').trim();
    const hymnHeading = hymnNumText.replace(/^#\s*/, '');
    const fullTitle = hymnHeading ? `#${hymnHeading}\n${resolvedTitle}` : resolvedTitle;
    const adaptationHeading = String(adaptationLabel || '').trim();
    const promptTitle = adaptationHeading ? `${fullTitle}\n${adaptationHeading}` : fullTitle;
    textarea.value = formatBlockLyricsContent(promptTitle, lyrics);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    onBlockContentChanged(textarea);
    selectTextarea(textarea);
}

function activateBlockEditMode(textarea, { paste = false } = {}) {
    const cell = textarea?.closest('.textarea-cell');
    if (!cell) return;
    cell.classList.add('is-paste-focus');
    textarea.value = '';
    textarea.placeholder = paste
        ? 'Paste lyrics (Ctrl+V). Optional: title, blank line, then lyrics'
        : 'Optional: title line, blank line, then lyrics';
    selectTextarea(textarea);
    textarea.focus();
    onBlockContentChanged(textarea);
}

function activateBlockPasteMode(textarea) {
    activateBlockEditMode(textarea, { paste: true });
}

function activateBlockTypeMode(textarea) {
    activateBlockEditMode(textarea, { paste: false });
}

function getBlockSourceDialogTitle(textarea) {
    const label = getBlockTitleDisplay(textarea);
    return label && label !== '—' ? `Add lyrics · ${label}` : 'Add lyrics to block';
}

function initBlockSourceDialog() {
    window.eclyricsEditorBlockSource?.init({
        getBlockSourceDialogTitle,
        applyLyricsToBlock,
        activateBlockTypeMode,
        pasteLyricsFromClipboard,
    });
}

function openBlockSourceDialog(textarea) {
    window.eclyricsEditorBlockSource?.open(textarea);
}

function closeBlockSourceDialog() {
    window.eclyricsEditorBlockSource?.close();
}

function isBlockSourceDialogOpen() {
    return Boolean(window.eclyricsEditorBlockSource?.isOpen());
}


function addTabContent(tabId) {
    const tabContent = document.getElementById('tab-content');
    const content = document.createElement('div');
    content.classList.add('tab-pane');
    content.id = `tab-${tabId}`;

    const container = document.createElement('div');
    container.classList.add('textareas-container');

    for (let b = 0; b < INITIAL_BLOCK_COUNT; b++) {
        addSingleBlock(container, tabId);
    }
    maintainEmptySlotForTab(tabId);

    content.appendChild(container);
    tabContent.appendChild(content);
}

function syncBlockRemoveButtons(tabId) {
    const tab = document.getElementById(`tab-${tabId}`);
    if (!tab) return;
    const cells = tab.querySelectorAll('.textarea-cell');
    const multi = cells.length > 1;
    cells.forEach((cell) => {
        const btn = cell.querySelector('.textarea-cell-remove');
        if (!btn) return;
        btn.hidden = !multi;
    });
}

function reflowBlockRows(tabId) {
    const tab = document.getElementById(`tab-${tabId}`);
    const container = tab?.querySelector('.textareas-container');
    if (!container) return;

    const cells = [...container.querySelectorAll('.textarea-cell')];
    container.querySelectorAll(':scope > .textareas-row').forEach((row) => row.remove());

    let row = null;
    let countInRow = 0;
    for (const cell of cells) {
        if (!row || countInRow >= MAX_BLOCKS_PER_ROW) {
            row = document.createElement('div');
            row.classList.add('textareas-row');
            container.appendChild(row);
            countInRow = 0;
        }
        row.appendChild(cell);
        countInRow += 1;
    }
}

function removeBlockCell(cell, tabId) {
    const tab = document.getElementById(`tab-${tabId}`);
    if (!tab || tab.querySelectorAll('.textarea-cell').length <= 1) return;
    const textarea = cell.querySelector('textarea');
    if (textarea?.id) closeBlockTabsForTextarea(textarea.id);
    cell.remove();
    reflowBlockRows(tabId);
    rearrangeTextAreas(tabId);
    if (prompterBoundTabId === tabId) schedulePrompterLineupSync(tabId);
    syncLiveBlockBadges();
    maintainEmptySlotForTab(tabId);
    const stillSelected = textNum[tabId.toString()]?.[2];
    if (!stillSelected || !document.body.contains(stillSelected)) {
        const first = tab.querySelector('textarea');
        if (first) selectTextarea(first);
        else {
            updateActiveBlockToolbar();
            updatePreview();
        }
    } else {
        updateActiveBlockToolbar();
        updatePreview();
    }
    publishTextLineupProjection();
}

function getOrCreateRowForNewBlock(container) {
    const rows = container.querySelectorAll(':scope > .textareas-row');
    const last = rows[rows.length - 1];
    if (!last) {
        const row = document.createElement('div');
        row.classList.add('textareas-row');
        container.appendChild(row);
        return row;
    }
    const count = last.querySelectorAll('.textarea-cell').length;
    if (count >= MAX_BLOCKS_PER_ROW) {
        const row = document.createElement('div');
        row.classList.add('textareas-row');
        container.appendChild(row);
        return row;
    }
    return last;
}

function addSingleBlock(container, tabId) {
    const textId = ++textNum[tabId.toString()][0];
    const row = getOrCreateRowForNewBlock(container);

    const cell = document.createElement('div');
    cell.classList.add('textarea-cell', 'is-empty');

    const head = document.createElement('div');
    head.classList.add('textarea-cell-head');
    const label = document.createElement('span');
    label.classList.add('textarea-cell-label');
    label.title = 'Click to open full lyrics (title is the first line)';

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.classList.add('textarea-cell-remove');
    removeBtn.title = 'Remove this block';
    removeBtn.setAttribute('aria-label', 'Remove this block');
    removeBtn.innerHTML = '<i class="fa-solid fa-xmark" aria-hidden="true"></i>';
    removeBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        removeBlockCell(cell, tabId);
    });

    head.appendChild(label);
    head.appendChild(removeBtn);

    const textarea = document.createElement('textarea');
    textarea.id = `textarea-${tabId}-${textId}`;
    textarea.placeholder = `Lyrics for block ${textId}`;
    let labelClickTimer = null;
    label.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (labelClickTimer) clearTimeout(labelClickTimer);
        labelClickTimer = setTimeout(() => {
            if (isBlockEmpty(textarea)) openBlockSourceDialog(textarea);
            else openBlockTab(textarea);
            labelClickTimer = null;
        }, 220);
    });
    textarea.addEventListener('input', () => {
        onBlockContentChanged(textarea);
    });
    textarea.addEventListener('paste', (e) => {
        const raw = e.clipboardData?.getData('text/plain') ?? '';
        const cell = textarea.closest('.textarea-cell');
        const shouldAutoPaste =
            raw.trim().length >= BLOCK_SOURCE_AUTO_PASTE_MIN_CHARS &&
            (cell?.classList.contains('is-paste-focus') || isBlockEmpty(textarea));
        if (shouldAutoPaste) {
            e.preventDefault();
            applyRawLyricsPaste(textarea, raw);
            return;
        }
        setTimeout(() => {
            textarea.scrollTop = 0;
            onBlockContentChanged(textarea);
            const mid = textarea.id.match(/^textarea-(\d+)-/);
            const tid = mid ? parseInt(mid[1], 10) : null;
            if (tid != null) refreshAllBlockLabelsInTab(tid);
            const sel = tid != null && textNum[tid.toString()] ? textNum[tid.toString()][2] : null;
            if (tid !== getActiveTabId()) return;
            if (sel === textarea) {
                updateActiveBlockToolbar();
                updatePreview();
            } else if (textarea.closest('.textarea-cell.is-live')) {
                updateLiveViewfinder();
            }
        }, 0);
    });

    const body = document.createElement('div');
    body.classList.add('textarea-cell-body');

    const fillTrigger = document.createElement('button');
    fillTrigger.type = 'button';
    fillTrigger.classList.add('block-fill-trigger');
    fillTrigger.setAttribute('aria-label', 'Add lyrics to this block');
    fillTrigger.title = 'Add lyrics';
    fillTrigger.innerHTML = '<i class="fa-solid fa-plus" aria-hidden="true"></i>';
    fillTrigger.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openBlockSourceDialog(textarea);
    });

    body.appendChild(fillTrigger);
    body.appendChild(textarea);

    cell.appendChild(head);
    cell.appendChild(body);
    row.appendChild(cell);
    updateBlockCellState(textarea);
    updateBlockCellLabel(textarea);
    refreshAllBlockLabelsInTab(tabId);
    syncBlockRemoveButtons(tabId);
    maintainEmptySlotForTab(tabId);
    if (prompterBoundTabId === tabId) schedulePrompterLineupSync(tabId);
    if (container.isConnected) publishTextLineupProjection();
}

function showTabContent(tabId) {
    document.querySelectorAll('#tabs-list .tab').forEach((tab) => tab.classList.remove('active'));
    document.querySelectorAll('.tab-pane').forEach((pane) => (pane.style.display = 'none'));
    const activeTab = document.querySelector(`#tabs-list .tab[data-tab-id="${tabId}"]`);
    const activeContent = document.getElementById(`tab-${tabId}`);
    if (activeTab && activeContent) {
        activeTab.classList.add('active');
        activeContent.style.display = 'block';
        showGridEditor();
        refreshAllBlockLabelsInTab(tabId);
        syncBlockRemoveButtons(tabId);
        maintainEmptySlotForTab(tabId);
        const first = activeContent.querySelector('textarea');
        if (first) selectTextarea(first);
        else {
            updateActiveBlockToolbar();
            updatePreview();
        }
        publishTextLineupProjection();
    }
}

function rearrangeTextAreas(tabId) {
    const tab = document.getElementById(`tab-${tabId}`);
    const textareas = tab.querySelectorAll('textarea');
    const newTextAreaCount = textareas.length;
    textNum[tabId.toString()][0] = newTextAreaCount;

    const priorSelected = textNum[tabId.toString()]?.[2];
    const priorSelectedCell = priorSelected?.closest('.textarea-cell');

    let newTextId = 0;
    for (const textarea of textareas) {
        newTextId++;
        textarea.id = `textarea-${tabId}-${newTextId}`;
        textarea.placeholder = `Lyrics for block ${newTextId}`;
    }

    if (priorSelectedCell && document.body.contains(priorSelectedCell)) {
        const ta = priorSelectedCell.querySelector('textarea');
        if (ta) textNum[tabId.toString()][2] = ta;
    }

    refreshAllBlockLabelsInTab(tabId);
    textareas.forEach((ta) => updateBlockCellState(ta));
    updateActiveBlockToolbar();
    syncBlockRemoveButtons(tabId);
    closeBlockTabsForSongTab(tabId);
}

function handleTabClose(tab) {
    const tabId = parseInt(tab.dataset.tabId);
    closeBlockTabsForSongTab(tabId);
    tab.remove();
    document.getElementById(`tab-${tabId}`).remove();

    activeTabs = activeTabs.filter((id) => id !== tabId);
    delete textNum[tabId.toString()];

    if (tab.classList.contains('active')) {
        if (activeTabs.length > 0) showTabContent(activeTabs[activeTabs.length - 1]);
        else {
            updateActiveBlockToolbar();
            updatePreview();
        }
    }
    publishTextLineupProjection();
}

let tabInlineRename = null;

function syncTabRenameInputWidth(input) {
    const chars = Math.max(3, Math.min(48, (input.value || '').length));
    input.style.width = `${chars + 0.5}ch`;
}

function startTabInlineRename(tab) {
    if (!tab || tab.classList.contains('is-renaming')) return;
    if (tabInlineRename?.tab) finishTabInlineRename(true);

    const label = tab.querySelector('.tab-label');
    if (!label) return;

    const prevName = getTabLabel(tab);
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'tab-rename-input';
    input.value = prevName;
    input.maxLength = 48;
    input.setAttribute('aria-label', 'Tab name');
    input.autocomplete = 'off';
    input.spellcheck = false;

    label.textContent = '';
    label.appendChild(input);
    syncTabRenameInputWidth(input);
    tab.classList.add('is-renaming');

    tabInlineRename = { tab, prevName, input, label };

    input.addEventListener('input', () => syncTabRenameInputWidth(input));
    input.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
            e.preventDefault();
            finishTabInlineRename(true);
        } else if (e.key === 'Escape') {
            e.preventDefault();
            finishTabInlineRename(false);
        }
    });
    input.addEventListener('click', (e) => e.stopPropagation());
    input.addEventListener('mousedown', (e) => e.stopPropagation());
    input.addEventListener('blur', () => {
        setTimeout(() => {
            if (tabInlineRename?.input === input) finishTabInlineRename(true);
        }, 0);
    });

    requestAnimationFrame(() => {
        input.focus();
        input.select();
    });
}

function finishTabInlineRename(save) {
    if (!tabInlineRename) return;

    const { tab, prevName, input, label } = tabInlineRename;
    const next = input.value.trim();
    const name = save && next ? next : prevName;

    input.remove();
    label.textContent = name;
    tab.classList.remove('is-renaming');
    tabInlineRename = null;
    if (name !== prevName) publishTextLineupProjection();
}

window.getActiveTabLabel = function getActiveTabLabel() {
    return getTabLabel(document.querySelector('#tabs-list .tab.active'));
};

function openVideoPrompterWhenSyncIsEnabled() {
    if (!isPrompterWindowOpen() || !window.eclyricsVideoLyrics?.getState?.().sync?.enabled) return;
    const result = window.eclyricsVideoLyrics.openOutputWindow?.();
    if (result?.ok === false) {
        window.eclyricsVideoLyrics.showSyncFeedback?.('Sync is on. Allow pop-ups to open the video prompter.');
    }
    return result;
}

function sendPrompt(tabId, textId, options = {}) {
    const openIfClosed = options.forceOpen === true || (!options.controllerPreview
        && options.openIfClosed !== false
        && !(textNdiControllerActive && !isPrompterWindowOpen()));
    const focusWindow = options.focusWindow !== false;

    const data = [];
    for (let i = 1; true; i++) {
        const textarea = document.getElementById(`textarea-${tabId}-${i}`);
        if (!textarea) break;
        data.push('\n' + formatText(textarea.value));
    }

    const lineupKey = `${SESSION_ID}-${tabId}`;
    const tauriBridge = window.eclyricsTauriBridge;
    if (!tauriBridge?.isTauri) {
        localStorage.setItem(lineupKey, JSON.stringify(data));
    }

    clearAllLiveBlocks();

    const activeTa = document.getElementById(`textarea-${tabId}-${textId}`);
    if (activeTa) {
        const cell = activeTa.closest('.textarea-cell');
        if (cell) cell.classList.add('is-live');
        textNum[tabId.toString()][2] = activeTa;
        document.querySelectorAll(`#tab-${tabId} .textarea-cell.is-selected`).forEach((c) => c.classList.remove('is-selected'));
        if (cell) cell.classList.add('is-selected');
        syncLiveBlockBadges();
        updateActiveBlockToolbar();
    }

    updatePreview();

    prompterBoundTabId = tabId;
    if ((options.controllerPreview || textNdiControllerActive) && !isPrompterWindowOpen()) {
        initializeControllerTextPreview(tabId, textId);
    }
    publishTextLineupProjection();

    const payload = {
        type: 'eclyrics-prompter-load',
        lineupKey,
        currentIndex: textId - 1,
    };
    if (tauriBridge?.isTauri) payload.data = data;

    const targetOrigin =
        window.location.origin && window.location.origin !== 'null' ? window.location.origin : '*';

    if (isPrompterWindowOpen()) {
        try {
            prompterPopupWindow.postMessage(payload, targetOrigin);
            if (focusWindow) prompterPopupWindow.focus();
            textNum[tabId.toString()][1] = prompterPopupWindow;
            updatePreviewPrompterDock();
            postPrompterControl({ action: 'requestSync' });
            if (openIfClosed) openVideoPrompterWhenSyncIsEnabled();
            return;
        } catch (e) {
            prompterPopupWindow = null;
        }
    }

    if (!openIfClosed) {
        updatePreviewPrompterDock();
        return;
    }

    const left = Math.max(0, Math.round((window.screen.availWidth - PROMPTER_POPUP_W) / 2));
    const top = Math.max(0, Math.round((window.screen.availHeight - PROMPTER_POPUP_H) / 2));
    const popupFeatures = [
        'popup=yes',
        `width=${PROMPTER_POPUP_W}`,
        `height=${PROMPTER_POPUP_H}`,
        `left=${left}`,
        `top=${top}`,
    ].join(',');

    const url = `prompter.html?title=${encodeURIComponent(lineupKey)}&current=${textId - 1}`;
    prompterPopupWindow = tauriBridge?.isTauri
        ? tauriBridge.openTextOutput(url, {
            title: 'EC Lyrics Prompter',
            width: PROMPTER_POPUP_W,
            height: PROMPTER_POPUP_H,
        })
        : window.open(url, PROMPTER_WINDOW_NAME, popupFeatures);
    textNum[tabId.toString()][1] = prompterPopupWindow;
    if (prompterPopupWindow) publishTextLineupProjection();
    if (prompterPopupWindow) prompterPopupWindow.focus();
    if (tauriBridge?.isTauri && prompterPopupWindow) {
        prompterPopupWindow.postMessage(payload);
    }
    openVideoPrompterWhenSyncIsEnabled();
    updatePreview();
    updatePreviewPrompterDock();
    setTimeout(() => {
        postPrompterControl({ action: 'setSpeed', speed: getCurrentPrompterSpeedPreference() });
        postPrompterControl({ action: 'requestSync' });
    }, 120);
}

document.getElementById('add-tab-btn').addEventListener('click', addTab);
document.getElementById('tabs-list').addEventListener('click', (e) => {
    const tabEl = e.target.closest('.tab');
    if (tabEl && !e.target.classList.contains('close-btn')) {
        showTabContent(parseInt(tabEl.dataset.tabId, 10));
    }
});

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initShell, { once: true });
} else {
    initShell();
}

const initializeInitialTab = () => {
    addTab();
    applyViewfinderFromPrompterSync();
};
if (document.readyState === 'complete') {
    initializeInitialTab();
} else {
    window.addEventListener('load', initializeInitialTab, { once: true });
}

window.addEventListener('beforeunload', function () {
    for (let i = 1; i <= tabCount; i++) {
        this.localStorage.removeItem(`${SESSION_ID}-${i}`);
    }
});
