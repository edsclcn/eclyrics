/* Export the existing EC Lyrics output DOM as native-sized NDI frame pixels. */
(function () {
    'use strict';

    const WIDTH = 1920;
    const HEIGHT = 1080;
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const XHTML_NS = 'http://www.w3.org/1999/xhtml';
    const kinds = new Set(['text', 'image', 'video']);

    function assetError(label) {
        return new Error(`NDI could not embed the prompt ${label}. Make sure it loads in EC Lyrics, then restart the NDI feed.`);
    }

    function objectUrlForBlob(blob, label, objectUrls) {
        try {
            const url = URL.createObjectURL(blob);
            objectUrls.add(url);
            return url;
        } catch {
            throw assetError(label);
        }
    }

    async function embeddedAssetUrl(value, baseUrl, label, assetUrls, objectUrls) {
        if (/^data:/i.test(value)) return value;

        let url;
        try {
            url = new URL(value, baseUrl);
            if (url.origin !== new URL(location.href).origin) throw assetError(label);
        } catch (error) {
            if (error?.message?.startsWith('NDI could not embed')) throw error;
            throw assetError(label);
        }

        if (!assetUrls.has(url.href)) {
            const request = fetch(url.href, { mode: 'same-origin' })
                .then(response => {
                    if (!response.ok) throw new Error('Prompt asset request failed.');
                    return response.blob();
                })
                .then(blob => objectUrlForBlob(blob, label, objectUrls))
                .catch(() => {
                    assetUrls.delete(url.href);
                    throw assetError(label);
                });
            assetUrls.set(url.href, request);
        }
        return assetUrls.get(url.href);
    }

    async function inlineCssUrls(value, baseUrl, label, assetUrls, objectUrls) {
        const css = String(value);
        const matches = [...css.matchAll(/url\((['"]?)(.*?)\1\)/g)];
        let result = '';
        let cursor = 0;
        for (const match of matches) {
            result += css.slice(cursor, match.index);
            const assetUrl = await embeddedAssetUrl(match[2], baseUrl, label, assetUrls, objectUrls);
            result += `url("${assetUrl}")`;
            cursor = match.index + match[0].length;
        }
        return result + css.slice(cursor);
    }

    function inlineComputedStyles(source, clone, assets) {
        if (source.nodeType === Node.ELEMENT_NODE) {
            const computed = getComputedStyle(source);
            const animatedOpacity = computed.opacity;
            for (let index = 0; index < computed.length; index++) {
                const property = computed[index];
                clone.style.setProperty(property, computed.getPropertyValue(property), computed.getPropertyPriority(property));
            }
            clone.style.animation = 'none';
            clone.style.transition = 'none';
            // Freeze Web Animations at the sampled frame, including lyric fades.
            clone.style.opacity = animatedOpacity;

            const familyList = computed.fontFamily || '';
            for (const family of familyList.split(',')) {
                assets.fontFamilies.add(family.trim().replace(/^['"]|['"]$/g, '').toLowerCase());
            }
            if (source.matches?.('.video-stage-lyric')) {
                assets.videoFontFamily = familyList.split(',')[0].trim().replace(/^['"]|['"]$/g, '');
            }

            const backgroundImage = computed.backgroundImage;
            if (backgroundImage && backgroundImage !== 'none' && /url\(/i.test(backgroundImage)) {
                assets.backgroundImages.push({ element: clone, value: backgroundImage });
            }
        }

        const sourceChildren = source.childNodes;
        const cloneChildren = clone.childNodes;
        for (let index = 0; index < sourceChildren.length; index++) {
            if (cloneChildren[index]) inlineComputedStyles(sourceChildren[index], cloneChildren[index], assets);
        }
    }

    async function fontFaceRules(usedFamilies, assetUrls, objectUrls) {
        const rules = [];
        for (const sheet of document.styleSheets) {
            let sheetUrl;
            let cssRules;
            try {
                sheetUrl = sheet.href || location.href;
                if (new URL(sheetUrl).origin !== location.origin) continue;
                cssRules = sheet.cssRules;
            } catch {
                continue;
            }

            for (const rule of cssRules) {
                if (rule.type !== CSSRule.FONT_FACE_RULE) continue;
                const family = (rule.style?.getPropertyValue('font-family') || '')
                    .trim()
                    .replace(/^['"]|['"]$/g, '')
                    .toLowerCase();
                if (!usedFamilies.has(family)) continue;
                rules.push(await inlineCssUrls(rule.cssText, sheetUrl, 'font', assetUrls, objectUrls));
            }
        }
        return rules.join('\n');
    }

    async function inlineBackgroundImages(backgroundImages, assetUrls, objectUrls) {
        await Promise.all(backgroundImages.map(async ({ element, value }) => {
            const embedded = await inlineCssUrls(value, location.href, 'background image', assetUrls, objectUrls);
            element.style.setProperty('background-image', embedded);
        }));
    }

    function rootFor(kind, stage) {
        if (!(stage instanceof HTMLElement)) throw new Error('The prompt output is not ready for NDI.');
        if (kind === 'text' && stage.id === 'bgPrompter') return stage;
        if (kind === 'image' && stage.id === 'image-prompter-stage') return stage;
        if (kind === 'video') {
            const source = stage.querySelector('.video-stage-canvas');
            if (source) return source;
        }
        throw new Error('The prompt output is not ready for NDI.');
    }

    function fixedLogicalSize(clone, kind) {
        Object.assign(clone.style, {
            position: 'relative',
            top: '0px',
            left: '0px',
            right: 'auto',
            bottom: 'auto',
            width: `${WIDTH}px`,
            height: `${HEIGHT}px`,
            minWidth: `${WIDTH}px`,
            minHeight: `${HEIGHT}px`,
            maxWidth: 'none',
            maxHeight: 'none',
            margin: '0px',
            transform: 'none',
            transformOrigin: 'top left',
            overflow: 'hidden',
        });
        if (kind === 'video') clone.style.background = 'transparent';
    }

    async function customFontFaceRule(family, fontObjectUrls, objectUrls) {
        if (!/^ECVideoFont_[a-f0-9]{32}$/.test(family)) return '';

        const descriptor = window.eclyricsVideoFonts?.descriptor(family);
        if (!descriptor?.blob) return '';

        let objectUrl = fontObjectUrls.get(family);
        if (!objectUrl) {
            objectUrl = objectUrlForBlob(descriptor.blob, 'selected Video Lyrics font', objectUrls);
            fontObjectUrls.set(family, objectUrl);
        }
        return `@font-face{font-family:"${family}";src:url("${objectUrl}");font-weight:400;font-style:normal;font-display:block;}`;
    }

    async function makeSvg(source, kind, fontObjectUrls, assetUrls, objectUrls) {
        const clone = source.cloneNode(true);
        const assets = { fontFamilies: new Set(), backgroundImages: [], videoFontFamily: '' };
        inlineComputedStyles(source, clone, assets);
        await inlineBackgroundImages(assets.backgroundImages, assetUrls, objectUrls);
        const customFontRule = kind === 'video'
            ? await customFontFaceRule(assets.videoFontFamily, fontObjectUrls, objectUrls)
            : '';
        fixedLogicalSize(clone, kind);
        if (kind === 'video') clone.querySelectorAll('video').forEach(video => video.remove());

        const svg = document.createElementNS(SVG_NS, 'svg');
        svg.setAttribute('xmlns', SVG_NS);
        svg.setAttribute('width', String(WIDTH));
        svg.setAttribute('height', String(HEIGHT));
        svg.setAttribute('viewBox', `0 0 ${WIDTH} ${HEIGHT}`);
        const foreignObject = document.createElementNS(SVG_NS, 'foreignObject');
        foreignObject.setAttribute('x', '0');
        foreignObject.setAttribute('y', '0');
        foreignObject.setAttribute('width', String(WIDTH));
        foreignObject.setAttribute('height', String(HEIGHT));

        const htmlRoot = document.createElementNS(XHTML_NS, 'div');
        Object.assign(htmlRoot.style, {
            width: `${WIDTH}px`,
            height: `${HEIGHT}px`,
            overflow: 'hidden',
            margin: '0',
            padding: '0',
            position: 'relative',
            background: kind === 'video' ? 'transparent' : '#000',
        });
        if (kind === 'video') {
            const wrapper = document.createElementNS(XHTML_NS, 'div');
            Object.assign(wrapper.style, {
                position: 'absolute',
                inset: '0',
                width: `${WIDTH}px`,
                height: `${HEIGHT}px`,
                background: 'transparent',
            });
            wrapper.append(clone);
            htmlRoot.append(wrapper);
        } else {
            htmlRoot.append(clone);
        }

        const style = document.createElementNS(XHTML_NS, 'style');
        style.textContent = `${await fontFaceRules(assets.fontFamilies, assetUrls, objectUrls)}\n${customFontRule}`;
        htmlRoot.prepend(style);
        foreignObject.append(htmlRoot);
        svg.append(foreignObject);
        return new Blob([new XMLSerializer().serializeToString(svg)], { type: 'image/svg+xml;charset=utf-8' });
    }

    function loadImage(blob) {
        return new Promise((resolve, reject) => {
            const url = URL.createObjectURL(blob);
            const image = new Image();
            image.onload = () => {
                URL.revokeObjectURL(url);
                resolve(image);
            };
            image.onerror = () => {
                URL.revokeObjectURL(url);
                reject(new Error('EC Lyrics could not copy the prompt layout into the NDI frame.'));
            };
            image.src = url;
        });
    }

    function drawCover(ctx, video) {
        if (!video || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !video.videoWidth || !video.videoHeight) return;
        const sourceRatio = video.videoWidth / video.videoHeight;
        const targetRatio = WIDTH / HEIGHT;
        let sx = 0, sy = 0, sw = video.videoWidth, sh = video.videoHeight;
        if (sourceRatio > targetRatio) {
            sw = video.videoHeight * targetRatio;
            sx = (video.videoWidth - sw) / 2;
        } else {
            sh = video.videoWidth / targetRatio;
            sy = (video.videoHeight - sh) / 2;
        }
        ctx.drawImage(video, sx, sy, sw, sh, 0, 0, WIDTH, HEIGHT);
    }

    function activeVideo(source) {
        return [...source.querySelectorAll('video.video-stage-video')].find(video =>
            getComputedStyle(video).visibility !== 'hidden'
            && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
            && video.videoWidth > 0
            && video.videoHeight > 0) || null;
    }

    function drawImagePrompt(context, stage) {
        const image = stage.querySelector('.image-prompter-content img');
        if (!image) return false;

        if (!image.complete || !image.naturalWidth || !image.naturalHeight) return true;

        const stageRect = stage.getBoundingClientRect();
        const imageRect = image.getBoundingClientRect();
        if (!stageRect.width || !stageRect.height || !imageRect.width || !imageRect.height) return true;

        const scaleX = WIDTH / stageRect.width;
        const scaleY = HEIGHT / stageRect.height;
        context.drawImage(
            image,
            (imageRect.left - stageRect.left) * scaleX,
            (imageRect.top - stageRect.top) * scaleY,
            imageRect.width * scaleX,
            imageRect.height * scaleY,
        );
        return true;
    }

    function create({ kind, stage, onError = () => {} } = {}) {
        if (!kinds.has(kind)) throw new Error('The NDI prompt type is invalid.');
        const source = rootFor(kind, stage);
        const canvas = document.createElement('canvas');
        canvas.width = WIDTH;
        canvas.height = HEIGHT;
        const context = canvas.getContext('2d', { alpha: kind === 'video', willReadFrequently: true });
        if (!context) throw new Error('The NDI frame canvas is unavailable.');

        let active = false;
        let destroyed = false;
        let inFlight = false;
        let frameId = null;
        let lastFrameAt = 0;
        let fps = 60;
        let frameCallback = null;
        let failureCallback = onError;
        let dirty = false;
        let inFlightTask = Promise.resolve();
        let mutationObserver = null;
        let observedVideo = null;
        let videoFrameCallbackId = null;
        let fallbackFrameId = null;
        let animationWatchFrameId = null;
        const fontObjectUrls = new Map();
        const assetObjectUrls = new Map();
        const objectUrls = new Set();
        const onVideoStateChange = () => {
            requestFrame();
            followVideoFrames();
            followAnimationFrames();
        };
        const onImageStateChange = () => requestFrame();

        async function renderFrame() {
            if (destroyed) throw new Error('The NDI frame exporter has stopped.');
            if (document.fonts?.ready) await document.fonts.ready;
            const promptImage = kind === 'image' ? source.querySelector('.image-prompter-content img') : null;
            const svgImage = promptImage ? null : await loadImage(await makeSvg(source, kind, fontObjectUrls, assetObjectUrls, objectUrls));
            context.setTransform(1, 0, 0, 1, 0, 0);
            context.clearRect(0, 0, WIDTH, HEIGHT);
            if (kind === 'image') {
                context.fillStyle = '#000';
                context.fillRect(0, 0, WIDTH, HEIGHT);
                if (!drawImagePrompt(context, source)) context.drawImage(svgImage, 0, 0, WIDTH, HEIGHT);
            } else if (kind === 'video') {
                context.fillStyle = '#000';
                context.fillRect(0, 0, WIDTH, HEIGHT);
                drawCover(context, activeVideo(source));
                context.drawImage(svgImage, 0, 0, WIDTH, HEIGHT);
            } else {
                context.drawImage(svgImage, 0, 0, WIDTH, HEIGHT);
            }
            try {
                const data = context.getImageData(0, 0, WIDTH, HEIGHT).data;
                return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
            } catch (error) {
                const isSecurityError = error?.name === 'SecurityError';
                throw new Error(isSecurityError
                    ? kind === 'video'
                        ? 'NDI cannot read this video frame because the video source blocks canvas access. Enable CORS for the video source, then reopen the prompt.'
                        : 'NDI cannot read this prompt because an image or background blocks canvas access.'
                    : 'EC Lyrics could not read the rendered NDI frame.');
            }
        }

        function scheduleRender() {
            if (!active || destroyed || !dirty || inFlight || frameId !== null) return;
            frameId = requestAnimationFrame(tick);
        }

        function requestFrame() {
            dirty = true;
            scheduleRender();
        }

        function hasActiveAnimations() {
            if (kind !== 'video' || typeof source.getAnimations !== 'function') return false;
            return source.getAnimations({ subtree: true }).some(animation =>
                animation.playState === 'running' || animation.playState === 'pending');
        }

        function followAnimationFrames() {
            if (!active || destroyed || animationWatchFrameId !== null || !hasActiveAnimations()) return;
            animationWatchFrameId = requestAnimationFrame(() => {
                animationWatchFrameId = null;
                if (!active || destroyed) return;
                const stillActive = hasActiveAnimations();
                requestFrame();
                if (stillActive) followAnimationFrames();
            });
        }

        function stopVideoFrames() {
            if (observedVideo && videoFrameCallbackId !== null && typeof observedVideo.cancelVideoFrameCallback === 'function') {
                observedVideo.cancelVideoFrameCallback(videoFrameCallbackId);
            }
            if (fallbackFrameId !== null) cancelAnimationFrame(fallbackFrameId);
            videoFrameCallbackId = null;
            fallbackFrameId = null;
            observedVideo = null;
        }

        function scheduleVideoFallback(video) {
            if (!active || destroyed || fallbackFrameId !== null) return;
            const interval = 1000 / fps;
            fallbackFrameId = requestAnimationFrame((now) => {
                fallbackFrameId = null;
                if (!active || destroyed) return;
                if (now - lastFrameAt >= interval && !video.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
                    requestFrame();
                }
                scheduleVideoFallback(video);
            });
        }

        function followVideoFrames() {
            if (kind !== 'video' || !active || destroyed) return;
            const video = activeVideo(source);
            if (observedVideo !== video) {
                stopVideoFrames();
                observedVideo = video;
            }
            if (!video || video.paused || video.ended) {
                stopVideoFrames();
                observedVideo = video;
                return;
            }
            if (typeof video.requestVideoFrameCallback === 'function') {
                if (videoFrameCallbackId !== null) return;
                videoFrameCallbackId = video.requestVideoFrameCallback(() => {
                    videoFrameCallbackId = null;
                    if (!active || destroyed || observedVideo !== video) return;
                    requestFrame();
                    followVideoFrames();
                });
                return;
            }
            scheduleVideoFallback(video);
        }

        function observePromptChanges() {
            mutationObserver?.disconnect();
            mutationObserver = new MutationObserver(() => {
                requestFrame();
                followVideoFrames();
                followAnimationFrames();
            });
            mutationObserver.observe(source, {
                attributes: true,
                childList: true,
                characterData: true,
                subtree: true,
            });
            if (kind === 'video') {
                for (const eventName of ['playing', 'pause', 'loadeddata', 'emptied', 'seeked']) {
                    source.addEventListener(eventName, onVideoStateChange, true);
                }
            } else if (kind === 'image') {
                for (const eventName of ['load', 'error']) {
                    source.addEventListener(eventName, onImageStateChange, true);
                }
            }
            window.addEventListener('resize', requestFrame);
        }

        function stopObserving() {
            mutationObserver?.disconnect();
            mutationObserver = null;
            if (kind === 'video') {
                for (const eventName of ['playing', 'pause', 'loadeddata', 'emptied', 'seeked']) {
                    source.removeEventListener(eventName, onVideoStateChange, true);
                }
            } else if (kind === 'image') {
                for (const eventName of ['load', 'error']) {
                    source.removeEventListener(eventName, onImageStateChange, true);
                }
            }
            window.removeEventListener('resize', requestFrame);
            if (animationWatchFrameId !== null) cancelAnimationFrame(animationWatchFrameId);
            animationWatchFrameId = null;
            stopVideoFrames();
        }

        async function tick(now) {
            frameId = null;
            if (!active || destroyed || !dirty || inFlight) return;
            const interval = 1000 / fps;
            if (now - lastFrameAt < interval) {
                frameId = requestAnimationFrame(tick);
                return;
            }
            dirty = false;
            lastFrameAt = now;
            inFlight = true;
            inFlightTask = (async () => {
                const pixels = await renderFrame();
                if (active && frameCallback) await frameCallback(pixels, { width: WIDTH, height: HEIGHT });
            })();
            try {
                await inFlightTask;
            } catch (error) {
                if (active) {
                    active = false;
                    stopObserving();
                    failureCallback(error);
                }
            } finally {
                inFlight = false;
                if (active && dirty) scheduleRender();
            }
        }

        async function stop() {
            active = false;
            dirty = false;
            frameCallback = null;
            if (frameId !== null) cancelAnimationFrame(frameId);
            frameId = null;
            stopObserving();
            await inFlightTask;
        }

        async function destroy() {
            destroyed = true;
            try {
                await stop();
            } catch {
                // Frame errors are reported through failureCallback; cleanup must still release assets.
            } finally {
                for (const url of objectUrls) URL.revokeObjectURL(url);
                objectUrls.clear();
                fontObjectUrls.clear();
                assetObjectUrls.clear();
            }
        }

        return {
            width: WIDTH,
            height: HEIGHT,
            async renderOnce() { return renderFrame(); },
            start(callback, options = {}) {
                if (destroyed) throw new Error('The NDI frame exporter has stopped.');
                if (typeof callback !== 'function') throw new TypeError('An NDI frame callback is required.');
                if (active) return;
                fps = Number.isFinite(options.fps) ? Math.max(1, Math.min(60, options.fps)) : 60;
                failureCallback = typeof options.onError === 'function' ? options.onError : onError;
                frameCallback = callback;
                active = true;
                lastFrameAt = 0;
                observePromptChanges();
                requestFrame();
                followVideoFrames();
                followAnimationFrames();
            },
            stop,
            stopAndWait: stop,
            destroy,
            get active() { return active; },
        };
    }

    window.eclyricsNdiFrameExporter = { create, width: WIDTH, height: HEIGHT };
})();
