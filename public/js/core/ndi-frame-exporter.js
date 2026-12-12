/* Export the existing EC Lyrics output DOM as native-sized NDI frame pixels. */
(function () {
    'use strict';

    const WIDTH = 1920;
    const HEIGHT = 1080;
    const UYVY_WIDTH = WIDTH / 2;
    const UYVY_FRAME_BYTE_LEN = UYVY_WIDTH * HEIGHT * 4;
    const MAX_FPS = 30;
    const STAGE_WIDTH = 1920;
    const STAGE_HEIGHT = 1080;
    const MAX_TEXT_CACHE_HEIGHT = 8192;
    const TEXT_CACHE_PADDING = 36; // Logical stage pixels at the 1080p output scale.
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const XHTML_NS = 'http://www.w3.org/1999/xhtml';
    const PROFILE_HISTORY = 900;
    const PROFILE_REPORT_INTERVAL_MS = 5000;
    const kinds = new Set(['text', 'image', 'video']);
    const frameProfiles = new WeakMap();
    const exporters = new Map();
    let activeExporter = null;
    let uyvyDisabled = false;

    function monotonicNow() {
        return globalThis.performance?.now?.() ?? Date.now();
    }

    function emptyFrameProfile(sequence) {
        return {
            sequence,
            domCloneMs: null,
            computedStyleMs: null,
            assetInlineMs: null,
            svgSerializeMs: null,
            svgImageLoadMs: null,
            rasterizeMs: null,
            canvasComposeMs: null,
            pixelReadbackMs: null,
            uyvyPackMs: null,
            uyvyReadbackMs: null,
            renderMs: null,
            framePacingMs: null,
            frameAgeMs: null,
            queueWaitMs: null,
            frameStartAt: null,
            textLayerBuilds: 0,
            textLayerCacheHits: 0,
            videoOverlayBuilds: 0,
            videoOverlayCacheHits: 0,
            coalescedUpdates: 0,
            replacedFrames: 0,
            queueDepth: 0,
        };
    }

    function createProfileCollector(kind, pixelFormat) {
        const samples = new Map();
        const counters = {
            attemptedFrames: 0,
            renderedFrames: 0,
            coalescedUpdates: 0,
            replacedFrames: 0,
            nativeBusyDrops: 0,
            acceptedFrames: 0,
            sharedTransportSuccesses: 0,
            rawTransportSuccesses: 0,
            sharedTransportFallbacks: 0,
            textLayerBuilds: 0,
            textLayerCacheHits: 0,
            videoOverlayBuilds: 0,
            videoOverlayCacheHits: 0,
        };
        function add(name, value) {
            if (!Number.isFinite(value) || value < 0) return;
            let window = samples.get(name);
            if (!window) samples.set(name, window = { values: [], next: 0, count: 0 });
            window.values[window.next] = value;
            window.next = (window.next + 1) % PROFILE_HISTORY;
            window.count = Math.min(window.count + 1, PROFILE_HISTORY);
        }
        function summary(window) {
            if (!window.count) return { samples: 0, average: 0, p50: 0, p95: 0, p99: 0, max: 0 };
            const ordered = window.values.slice(0, window.count).sort((left, right) => left - right);
            const percentile = rank => ordered[Math.min(ordered.length - 1, Math.ceil(rank * ordered.length) - 1)];
            return {
                samples: ordered.length,
                average: ordered.reduce((sum, value) => sum + value, 0) / ordered.length,
                p50: percentile(0.50),
                p95: percentile(0.95),
                p99: percentile(0.99),
                max: ordered[ordered.length - 1],
            };
        }
        return {
            kind,
            counters,
            add,
            reset() {
                samples.clear();
                for (const key of Object.keys(counters)) counters[key] = 0;
            },
            snapshot(sequence, queueDepth, inFlight, active, sessionId, profilingActive, profileCompleted) {
                return {
                    kind,
                    pixelFormat,
                    sessionId,
                    sequence,
                    queueDepth,
                    inFlight,
                    active,
                    profileActive: profilingActive,
                    profileCompleted,
                    ...counters,
                    metrics: Object.fromEntries([...samples].map(([name, values]) => [name, summary(values)])),
                };
            },
        };
    }

    function assetError(label) {
        return new Error(`NDI could not embed the prompt ${label}. Make sure it loads in EC Lyrics, then restart the NDI feed.`);
    }

    function blobAsDataUrl(blob, label) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => typeof reader.result === 'string'
                ? resolve(reader.result)
                : reject(assetError(label));
            reader.onerror = () => reject(assetError(label));
            reader.readAsDataURL(blob);
        });
    }

    async function embeddedAssetUrl(value, baseUrl, label, assetUrls) {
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
                .then(blob => blobAsDataUrl(blob, label))
                .catch(() => {
                    assetUrls.delete(url.href);
                    throw assetError(label);
                });
            assetUrls.set(url.href, request);
        }
        return assetUrls.get(url.href);
    }

    async function inlineCssUrls(value, baseUrl, label, assetUrls) {
        const css = String(value);
        const matches = [...css.matchAll(/url\((['"]?)(.*?)\1\)/g)];
        let result = '';
        let cursor = 0;
        for (const match of matches) {
            result += css.slice(cursor, match.index);
            const dataUrl = await embeddedAssetUrl(match[2], baseUrl, label, assetUrls);
            result += `url("${dataUrl}")`;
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

    async function fontFaceRules(usedFamilies, assetUrls) {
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
                rules.push(await inlineCssUrls(rule.cssText, sheetUrl, 'font', assetUrls));
            }
        }
        return rules.join('\n');
    }

    async function inlineBackgroundImages(backgroundImages, assetUrls) {
        await Promise.all(backgroundImages.map(async ({ element, value }) => {
            const embedded = await inlineCssUrls(value, location.href, 'background image', assetUrls);
            element.style.setProperty('background-image', embedded);
        }));
    }

    function rootFor(kind, stage) {
        if (!(stage instanceof HTMLElement)) throw new Error('The prompt output is not ready for NDI.');
        if (kind === 'text' && (stage.id === 'bgPrompter' || stage.id === 'preview-viewfinder-stage')) return stage;
        if (kind === 'image' && (stage.id === 'image-prompter-stage' || stage.id === 'image-lyrics-preview-stage')) return stage;
        if (kind === 'video') {
            const source = stage.querySelector('.video-stage-canvas');
            if (source) return source;
            throw new Error('The Video Lyrics preview is not ready for NDI.');
        }
        throw new Error('The prompt output is not ready for NDI.');
    }

    function textContentFor(source) {
        return source.querySelector('#prompter-content, #lyrics-preview-viewfinder');
    }

    function imageContentFor(source) {
        return source.querySelector('.image-prompter-content img, #image-lyrics-preview-image');
    }

    function fixedLogicalSize(clone, kind) {
        Object.assign(clone.style, {
            position: 'relative',
            top: '0px',
            left: '0px',
            right: 'auto',
            bottom: 'auto',
            width: `${STAGE_WIDTH}px`,
            height: `${STAGE_HEIGHT}px`,
            minWidth: `${STAGE_WIDTH}px`,
            minHeight: `${STAGE_HEIGHT}px`,
            maxWidth: 'none',
            maxHeight: 'none',
            margin: '0px',
            transform: 'none',
            transformOrigin: 'top left',
            overflow: 'hidden',
        });
        if (kind === 'video') clone.style.background = 'transparent';
    }

    async function customFontFaceRule(family, fontDataUrls) {
        if (!/^ECVideoFont_[a-f0-9]{32}$/.test(family)) return '';

        const descriptor = window.eclyricsVideoFonts?.descriptor(family);
        if (!descriptor?.blob) return '';

        let dataUrl = fontDataUrls.get(family);
        if (!dataUrl) {
            dataUrl = await blobAsDataUrl(descriptor.blob, 'selected Video Lyrics font');
            fontDataUrls.set(family, dataUrl);
        }
        return `@font-face{font-family:"${family}";src:url("${dataUrl}");font-weight:400;font-style:normal;font-display:block;}`;
    }

    async function makeSvg(source, kind, fontDataUrls, assetUrls, textLayer, profile) {
        let startedAt = profile ? monotonicNow() : null;
        const isTextPreviewStage = kind === 'text' && source.id === 'preview-viewfinder-stage';
        const clone = source.cloneNode(textLayer?.type !== 'background' || isTextPreviewStage);
        if (profile) profile.domCloneMs = (profile.domCloneMs ?? 0) + monotonicNow() - startedAt;
        const assets = { fontFamilies: new Set(), backgroundImages: [], videoFontFamily: '' };
        startedAt = profile ? monotonicNow() : null;
        inlineComputedStyles(source, clone, assets);
        if (profile) profile.computedStyleMs = (profile.computedStyleMs ?? 0) + monotonicNow() - startedAt;
        if (textLayer?.type === 'lyrics') assets.backgroundImages = assets.backgroundImages.filter(({ element }) => clone.contains(element));
        if (isTextPreviewStage) {
            const pan = clone.querySelector('#preview-viewfinder-pan');
            if (pan) pan.style.transform = 'none';
            for (const selector of ['.preview-viewfinder-stage-bg', '.preview-viewfinder-clip']) {
                const layer = clone.querySelector(selector);
                if (layer) {
                    layer.style.width = 'auto';
                    layer.style.height = 'auto';
                    layer.style.inset = '0';
                }
            }
            if (textLayer?.type === 'background') {
                clone.querySelector('.preview-viewfinder-clip')?.remove();
                clone.querySelector('#preview-scroll-progress')?.remove();
                clone.querySelector('#lyrics-sync-reading-marker')?.remove();
            } else if (textLayer?.type === 'lyrics') {
                clone.querySelector('.preview-viewfinder-stage-bg')?.remove();
                clone.querySelector('#preview-scroll-progress')?.remove();
                clone.querySelector('#lyrics-sync-reading-marker')?.remove();
                const clip = clone.querySelector('.preview-viewfinder-clip');
                if (clip) clip.style.overflow = 'visible';
            }
        }
        startedAt = profile ? monotonicNow() : null;
        await inlineBackgroundImages(assets.backgroundImages, assetUrls);
        const customFontRule = kind === 'video'
            ? await customFontFaceRule(assets.videoFontFamily, fontDataUrls)
            : '';
        const fontRules = await fontFaceRules(assets.fontFamilies, assetUrls);
        if (profile) profile.assetInlineMs = (profile.assetInlineMs ?? 0) + monotonicNow() - startedAt;
        fixedLogicalSize(clone, kind);
        if (isTextPreviewStage) {
            clone.style.border = '0';
            clone.style.borderRadius = '0';
            clone.style.boxShadow = 'none';
            clone.style.padding = '0';
        }
        if (kind === 'video') clone.querySelectorAll('video').forEach(video => video.remove());
        if (textLayer?.type === 'lyrics') {
            clone.style.background = 'transparent';
            clone.style.overflow = 'visible';
            const lyricsStyle = textContentFor(clone)?.style;
            if (!lyricsStyle) throw new Error('The Text prompt content is not ready for NDI.');
            // Computed styles include both physical and logical positioning.
            lyricsStyle.top = lyricsStyle.insetBlockStart = `${TEXT_CACHE_PADDING}px`;
        }
        const logicalHeight = textLayer?.logicalHeight ?? STAGE_HEIGHT;
        const rasterHeight = textLayer?.rasterHeight ?? HEIGHT;

        const svg = document.createElementNS(SVG_NS, 'svg');
        svg.setAttribute('xmlns', SVG_NS);
        svg.setAttribute('width', String(WIDTH));
        svg.setAttribute('height', String(rasterHeight));
        svg.setAttribute('viewBox', `0 0 ${STAGE_WIDTH} ${logicalHeight}`);
        const foreignObject = document.createElementNS(SVG_NS, 'foreignObject');
        foreignObject.setAttribute('x', '0');
        foreignObject.setAttribute('y', '0');
        foreignObject.setAttribute('width', String(STAGE_WIDTH));
        foreignObject.setAttribute('height', String(logicalHeight));

        const htmlRoot = document.createElementNS(XHTML_NS, 'div');
        Object.assign(htmlRoot.style, {
            width: `${STAGE_WIDTH}px`,
            height: `${logicalHeight}px`,
            overflow: 'hidden',
            margin: '0',
            padding: '0',
            position: 'relative',
            background: kind === 'video' || textLayer?.type === 'lyrics' ? 'transparent' : '#000',
        });
        if (kind === 'video') {
            const wrapper = document.createElementNS(XHTML_NS, 'div');
            Object.assign(wrapper.style, {
                position: 'absolute',
                inset: '0',
                width: `${STAGE_WIDTH}px`,
                height: `${STAGE_HEIGHT}px`,
                background: 'transparent',
            });
            wrapper.append(clone);
            htmlRoot.append(wrapper);
        } else {
            htmlRoot.append(clone);
        }

        const style = document.createElementNS(XHTML_NS, 'style');
        style.textContent = `${fontRules}\n${customFontRule}`;
        htmlRoot.prepend(style);
        foreignObject.append(htmlRoot);
        svg.append(foreignObject);
        startedAt = profile ? monotonicNow() : null;
        const serialized = new XMLSerializer().serializeToString(svg);
        if (profile) profile.svgSerializeMs = (profile.svgSerializeMs ?? 0) + monotonicNow() - startedAt;
        return serialized;
    }

    function textLayoutStyle(content) {
        return Array.from(content.style)
            .filter(property => property !== 'top')
            .map(property => [
                property,
                content.style.getPropertyValue(property),
                content.style.getPropertyPriority(property),
            ].join(':'))
            .join(';');
    }

    function readTextTop(content) {
        return /^-?(?:\d+\.?\d*|\.\d+)px$/.test(content.style.top) ? Number.parseFloat(content.style.top) : null;
    }

    function rasterizeImage(image, height, profile) {
        const raster = document.createElement('canvas');
        raster.width = WIDTH;
        raster.height = height;
        const context = raster.getContext('2d');
        if (!context) return null;
        const startedAt = profile ? monotonicNow() : null;
        context.drawImage(image, 0, 0);
        if (profile) profile.rasterizeMs = (profile.rasterizeMs ?? 0) + monotonicNow() - startedAt;
        return raster;
    }

    function loadImage(svg, profile) {
        const startedAt = profile ? monotonicNow() : null;
        return new Promise((resolve, reject) => {
            const image = new Image();
            image.onload = () => {
                if (profile) profile.svgImageLoadMs = (profile.svgImageLoadMs ?? 0) + monotonicNow() - startedAt;
                resolve(image);
            };
            image.onerror = () => reject(new Error('EC Lyrics could not copy the prompt layout into the NDI frame.'));
            // Chromium can taint canvas when a Blob-backed SVG contains foreignObject.
            image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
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
        const image = imageContentFor(stage);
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

    function createUyvyPacker() {
        const canvas = document.createElement('canvas');
        canvas.width = UYVY_WIDTH;
        canvas.height = HEIGHT;
        const gl = canvas.getContext('webgl2', {
            alpha: false,
            antialias: false,
            depth: false,
            premultipliedAlpha: false,
            preserveDrawingBuffer: false,
            stencil: false,
        });
        if (!gl) throw new Error('WebGL2 is unavailable.');

        const vertexSource = `#version 300 es
            void main() {
                vec2 position = gl_VertexID == 0 ? vec2(-1.0, -1.0)
                    : gl_VertexID == 1 ? vec2(3.0, -1.0) : vec2(-1.0, 3.0);
                gl_Position = vec4(position, 0.0, 1.0);
            }`;
        const fragmentSource = `#version 300 es
            precision highp float;
            precision highp int;
            uniform sampler2D uSource;
            out vec4 packedUyvy;
            vec3 yuv709(vec3 rgb) {
                // Limited-range Rec.709: Y 16–235 and Cb/Cr 16–240.
                return vec3(
                    0.062745098 + dot(rgb, vec3(0.182586, 0.614231, 0.062007)),
                    0.501960784 + dot(rgb, vec3(-0.100644, -0.338572, 0.439216)),
                    0.501960784 + dot(rgb, vec3(0.439216, -0.398942, -0.040274))
                );
            }
            void main() {
                int pairX = int(gl_FragCoord.x) * 2;
                int row = textureSize(uSource, 0).y - 1 - int(gl_FragCoord.y);
                vec3 first = yuv709(texelFetch(uSource, ivec2(pairX, row), 0).rgb);
                vec3 second = yuv709(texelFetch(uSource, ivec2(pairX + 1, row), 0).rgb);
                packedUyvy = vec4(
                    (first.y + second.y) * 0.5,
                    first.x,
                    (first.z + second.z) * 0.5,
                    second.x
                );
            }`;
        function compileShader(type, source) {
            const shader = gl.createShader(type);
            if (!shader) throw new Error('WebGL2 could not allocate a shader.');
            gl.shaderSource(shader, source);
            gl.compileShader(shader);
            if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
                const message = gl.getShaderInfoLog(shader) || 'NDI shader compilation failed.';
                gl.deleteShader(shader);
                throw new Error(message);
            }
            return shader;
        }

        const vertexShader = compileShader(gl.VERTEX_SHADER, vertexSource);
        const fragmentShader = compileShader(gl.FRAGMENT_SHADER, fragmentSource);
        const program = gl.createProgram();
        if (!program) throw new Error('WebGL2 could not allocate a program.');
        gl.attachShader(program, vertexShader);
        gl.attachShader(program, fragmentShader);
        gl.linkProgram(program);
        gl.deleteShader(vertexShader);
        gl.deleteShader(fragmentShader);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
            const message = gl.getProgramInfoLog(program) || 'NDI shader linking failed.';
            gl.deleteProgram(program);
            throw new Error(message);
        }

        const sourceTexture = gl.createTexture();
        const uyvyTexture = gl.createTexture();
        const framebuffer = gl.createFramebuffer();
        const vertexArray = gl.createVertexArray();
        if (!sourceTexture || !uyvyTexture || !framebuffer || !vertexArray) {
            throw new Error('WebGL2 could not allocate the NDI frame buffers.');
        }
        gl.bindTexture(gl.TEXTURE_2D, sourceTexture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, WIDTH, HEIGHT);
        gl.bindTexture(gl.TEXTURE_2D, uyvyTexture);
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, UYVY_WIDTH, HEIGHT);
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, uyvyTexture, 0);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
            throw new Error('WebGL2 could not create the NDI frame target.');
        }
        gl.useProgram(program);
        gl.uniform1i(gl.getUniformLocation(program, 'uSource'), 0);
        gl.bindVertexArray(vertexArray);
        gl.disable(gl.BLEND);
        gl.disable(gl.DITHER);
        gl.viewport(0, 0, UYVY_WIDTH, HEIGHT);

        return {
            pack(sourceCanvas, frameProfile) {
                if (gl.isContextLost()) throw new Error('The NDI WebGL2 context was lost. Restart the NDI feed.');
                const packStartedAt = frameProfile ? monotonicNow() : null;
                gl.activeTexture(gl.TEXTURE0);
                gl.bindTexture(gl.TEXTURE_2D, sourceTexture);
                // Flip the DOM upload, then invert source rows so readPixels produces top-down output.
                gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
                gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
                gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
                try {
                    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, sourceCanvas);
                } finally {
                    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
                }
                gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
                gl.drawArrays(gl.TRIANGLES, 0, 3);
                const glError = gl.getError();
                if (glError !== gl.NO_ERROR || gl.isContextLost()) {
                    throw new Error(gl.isContextLost()
                        ? 'The NDI WebGL2 context was lost. Restart the NDI feed.'
                        : 'The prompt could not be packed for NDI. Check that its images and video allow canvas access.');
                }
                if (frameProfile) frameProfile.uyvyPackMs = monotonicNow() - packStartedAt;

                const packed = new Uint8Array(UYVY_FRAME_BYTE_LEN);
                const readbackStartedAt = frameProfile ? monotonicNow() : null;
                gl.readPixels(0, 0, UYVY_WIDTH, HEIGHT, gl.RGBA, gl.UNSIGNED_BYTE, packed);
                if (gl.getError() !== gl.NO_ERROR || gl.isContextLost()) {
                    throw new Error('The NDI WebGL2 frame could not be read back. Restart the NDI feed.');
                }
                if (frameProfile) frameProfile.uyvyReadbackMs = monotonicNow() - readbackStartedAt;
                return packed;
            },
            destroy() {
                gl.deleteVertexArray(vertexArray);
                gl.deleteFramebuffer(framebuffer);
                gl.deleteTexture(sourceTexture);
                gl.deleteTexture(uyvyTexture);
                gl.deleteProgram(program);
            },
        };
    }

    function create({ kind, stage, onError = () => {} } = {}) {
        if (!kinds.has(kind)) throw new Error('The NDI prompt type is invalid.');
        const source = rootFor(kind, stage);
        const canvas = document.createElement('canvas');
        canvas.width = WIDTH;
        canvas.height = HEIGHT;
        let uyvyPacker = null;
        if (!uyvyDisabled && window.eclyricsTauriBridge?.isTauri && window.eclyricsTauriBridge.isWindows) {
            try {
                uyvyPacker = createUyvyPacker();
            } catch (error) {
                uyvyDisabled = true;
                console.warn('eclyrics: WebGL2 could not start for this NDI feed; using RGBA for this session.', error);
            }
        }
        const frameFormat = uyvyPacker ? 'uyvy' : 'rgba';
        const context = canvas.getContext('2d', {
            alpha: kind === 'video',
            willReadFrequently: !uyvyPacker,
        });
        if (!context) {
            uyvyPacker?.destroy();
            throw new Error('The NDI frame canvas is unavailable.');
        }

        let active = false;
        let profilingEnabled = false;
        let profileCompleted = false;
        let sessionId = null;
        let destroyed = false;
        let renderTask = null;
        let sendTask = null;
        let pendingPixels = null;
        let frameId = null;
        let lastFrameAt = -Infinity;
        let fps = MAX_FPS;
        let frameCallback = null;
        let failureCallback = onError;
        let dirty = false;
        let dirtySince = null;
        let frameSequence = 0;
        let lastPacingMs = 0;
        let reportAt = 0;
        const profile = createProfileCollector(kind, frameFormat);
        let mutationObserver = null;
        let observedVideo = null;
        let videoFrameCallbackId = null;
        let fallbackFrameId = null;
        let animationWatchFrameId = null;
        const fontDataUrls = new Map();
        const assetDataUrls = new Map();
        let videoOverlay = null;
        let overlayRevision = 0;
        let textLayers = null;
        let textRevision = 0;
        let textContent = null;
        let textStyle = '';
        const onVideoStateChange = () => {
            requestFrame();
            followVideoFrames();
            followAnimationFrames();
        };
        const onImageStateChange = () => requestFrame();

        async function renderTextLayers(frameProfile, profileThisFrame) {
            if (!textContent || readTextTop(textContent) === null) return null;
            if (textLayers?.revision === textRevision) {
                if (profileThisFrame) {
                    frameProfile.textLayerCacheHits++;
                    profile.counters.textLayerCacheHits++;
                }
                return textLayers;
            }
            if (profileThisFrame) {
                frameProfile.textLayerBuilds++;
                profile.counters.textLayerBuilds++;
            }
            const revision = textRevision;
            const contentHeight = Math.max(textContent.offsetHeight, textContent.scrollHeight);
            const rasterHeight = Math.ceil((contentHeight + 2 * TEXT_CACHE_PADDING) * HEIGHT / STAGE_HEIGHT);
            if (!contentHeight || rasterHeight > MAX_TEXT_CACHE_HEIGHT) return null;
            const layer = {
                type: 'lyrics',
                logicalHeight: rasterHeight * STAGE_HEIGHT / HEIGHT,
                rasterHeight,
            };
            // The background and lyric bitmaps stay fixed while the live DOM's top drives scrolling.
            const [backgroundImage, lyricsImage] = await Promise.all([
                makeSvg(source, kind, fontDataUrls, assetDataUrls, { type: 'background' }, profileThisFrame ? frameProfile : null)
                    .then(svg => loadImage(svg, profileThisFrame ? frameProfile : null)),
                makeSvg(source, kind, fontDataUrls, assetDataUrls, layer, profileThisFrame ? frameProfile : null)
                    .then(svg => loadImage(svg, profileThisFrame ? frameProfile : null)),
            ]);
            const background = rasterizeImage(backgroundImage, HEIGHT, profileThisFrame ? frameProfile : null);
            const lyrics = rasterizeImage(lyricsImage, rasterHeight, profileThisFrame ? frameProfile : null);
            if (!background || !lyrics || revision !== textRevision) return null;
            textLayers = { revision, background, lyrics };
            return textLayers;
        }

        async function renderFrame(pacingMs = 0, dirtyAt = null) {
            if (destroyed) throw new Error('The NDI frame exporter has stopped.');
            const profileThisFrame = profilingEnabled;
            const frameProfile = profileThisFrame ? emptyFrameProfile(++frameSequence) : null;
            const profileStartedAt = profileThisFrame ? monotonicNow() : null;
            if (profileThisFrame) {
                frameProfile.sessionId = sessionId;
                frameProfile.pixelFormat = frameFormat;
                frameProfile.framePacingMs = pacingMs;
                frameProfile.frameStartAt = dirtyAt ?? profileStartedAt;
                profile.counters.attemptedFrames++;
            }
            if (document.fonts?.ready) await document.fonts.ready;
            const promptImage = kind === 'image' ? imageContentFor(source) : null;
            const layers = active && kind === 'text' ? await renderTextLayers(frameProfile, profileThisFrame) : null;
            const textTop = layers ? readTextTop(textContent) : null;
            let svgImage = null;
            if (!promptImage && textTop === null) {
                const revision = overlayRevision;
                if (active && kind === 'video' && videoOverlay?.revision === revision && !hasActiveAnimations()) {
                    svgImage = videoOverlay.image;
                    if (profileThisFrame && kind === 'video') {
                        frameProfile.videoOverlayCacheHits++;
                        profile.counters.videoOverlayCacheHits++;
                    }
                } else {
                    if (profileThisFrame && kind === 'video') {
                        frameProfile.videoOverlayBuilds++;
                        profile.counters.videoOverlayBuilds++;
                    }
                    svgImage = await loadImage(
                        await makeSvg(source, kind, fontDataUrls, assetDataUrls, null, profileThisFrame ? frameProfile : null),
                        profileThisFrame ? frameProfile : null,
                    );
                    if (active && kind === 'video') videoOverlay = { revision, image: svgImage };
                }
            }
            const composeStartedAt = profileThisFrame ? monotonicNow() : null;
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
            } else if (textTop !== null) {
                context.drawImage(layers.background, 0, 0);
                context.drawImage(layers.lyrics, 0, (textTop - TEXT_CACHE_PADDING) * HEIGHT / STAGE_HEIGHT);
            } else {
                context.drawImage(svgImage, 0, 0, WIDTH, HEIGHT);
            }
            if (profileThisFrame) frameProfile.canvasComposeMs = monotonicNow() - composeStartedAt;
            try {
                let pixels;
                if (uyvyPacker) {
                    pixels = uyvyPacker.pack(canvas, profileThisFrame ? frameProfile : null);
                } else {
                    const readbackStartedAt = profileThisFrame ? monotonicNow() : null;
                    const data = context.getImageData(0, 0, WIDTH, HEIGHT).data;
                    pixels = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
                    if (profileThisFrame) frameProfile.pixelReadbackMs = monotonicNow() - readbackStartedAt;
                }
                if (profileThisFrame) {
                    frameProfile.renderMs = monotonicNow() - profileStartedAt;
                    frameProfile.frameAgeMs = dirtyAt === null ? frameProfile.renderMs : monotonicNow() - dirtyAt;
                    profile.counters.renderedFrames++;
                    profile.add('domCloneMs', frameProfile.domCloneMs);
                    profile.add('computedStyleMs', frameProfile.computedStyleMs);
                    profile.add('assetInlineMs', frameProfile.assetInlineMs);
                    profile.add('svgSerializeMs', frameProfile.svgSerializeMs);
                    profile.add('rasterizeMs', frameProfile.rasterizeMs);
                    profile.add('svgImageLoadMs', frameProfile.svgImageLoadMs);
                    profile.add('canvasComposeMs', frameProfile.canvasComposeMs);
                    profile.add('pixelReadbackMs', frameProfile.pixelReadbackMs);
                    profile.add('uyvyPackMs', frameProfile.uyvyPackMs);
                    profile.add('uyvyReadbackMs', frameProfile.uyvyReadbackMs);
                    profile.add('renderMs', frameProfile.renderMs);
                    profile.add('framePacingMs', frameProfile.framePacingMs);
                }
                if (profileThisFrame) frameProfiles.set(pixels, frameProfile);
                return pixels;
            } catch (error) {
                if (uyvyPacker) uyvyDisabled = true;
                const isSecurityError = error?.name === 'SecurityError';
                throw new Error(isSecurityError
                    ? kind === 'video'
                        ? 'NDI cannot read this video frame because the video source blocks canvas access. Enable CORS for the video source, then restart the NDI feed.'
                        : 'NDI cannot read this prompt because an image or background blocks canvas access.'
                    : uyvyPacker
                        ? error?.message || 'EC Lyrics could not pack the rendered NDI frame.'
                        : 'EC Lyrics could not read the rendered NDI frame.');
            }
        }

        function scheduleRender() {
            if (!active || destroyed || !dirty || renderTask || frameId !== null) return;
            frameId = requestAnimationFrame(tick);
        }

        function requestFrame() {
            if (dirty) {
                if (profilingEnabled) profile.counters.coalescedUpdates++;
            } else {
                dirtySince = profilingEnabled ? monotonicNow() : null;
            }
            dirty = true;
            scheduleRender();
        }

        function requestPromptFrame() {
            if (kind === 'video') overlayRevision++;
            if (kind === 'text') textRevision++;
            requestFrame();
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
                requestPromptFrame();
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
                if (now - lastFrameAt + 0.5 >= interval && !video.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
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
            const mutationTarget = kind === 'text' && source.id === 'preview-viewfinder-stage'
                ? textContentFor(source)
                : source;
            if (!mutationTarget) throw new Error('The Text preview content is not ready for NDI.');
            mutationObserver = new MutationObserver((records = []) => {
                if (kind === 'text') {
                    const content = textContentFor(source);
                    const style = content ? textLayoutStyle(content) : '';
                    const scrollOnly = content && content === textContent && style === textStyle && records.length
                        && records.every(record => record.type === 'attributes'
                            && record.attributeName === 'style' && record.target === textContent);
                    textContent = content;
                    textStyle = style;
                    if (scrollOnly) {
                        requestFrame();
                        return;
                    }
                }
                requestPromptFrame();
                followVideoFrames();
                followAnimationFrames();
            });
            mutationObserver.observe(mutationTarget, {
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
            window.addEventListener('resize', requestPromptFrame);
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
            window.removeEventListener('resize', requestPromptFrame);
            if (animationWatchFrameId !== null) cancelAnimationFrame(animationWatchFrameId);
            animationWatchFrameId = null;
            stopVideoFrames();
        }

        function failFrame(error) {
            if (!active) return;
            halt();
            failureCallback(error);
        }

        function sendLatestFrame(pixels) {
            if (!active || !frameCallback) return;
            const frameProfile = frameProfiles.get(pixels) || null;
            if (sendTask) {
                // Keep only the latest frame while IPC is busy.
                if (pendingPixels) {
                    const replaced = frameProfiles.get(pendingPixels);
                    if (replaced) replaced.replacedFrames++;
                    if (frameProfile) profile.counters.replacedFrames++;
                }
                if (frameProfile) {
                    frameProfile.queueDepth = 1;
                    frameProfile.queuedAt = monotonicNow();
                }
                pendingPixels = pixels;
                return;
            }
            if (frameProfile) {
                frameProfile.queueWaitMs = frameProfile.queuedAt ? monotonicNow() - frameProfile.queuedAt : 0;
                frameProfile.frameAgeMs += frameProfile.queueWaitMs;
                profile.add('queueWaitMs', frameProfile.queueWaitMs);
            }
            sendTask = Promise.resolve()
                .then(() => {
                    if (active && frameCallback) return frameCallback(pixels, { width: WIDTH, height: HEIGHT, format: frameFormat });
                })
                .catch(failFrame)
                .finally(() => {
                    sendTask = null;
                    const next = pendingPixels;
                    pendingPixels = null;
                    if (next) sendLatestFrame(next);
                });
        }

        function tick(now) {
            frameId = null;
            if (!active || destroyed || !dirty || renderTask) return;
            const interval = 1000 / fps;
            if (now - lastFrameAt + 0.5 < interval) {
                frameId = requestAnimationFrame(tick);
                return;
            }
            dirty = false;
            const frameDirtyAt = dirtySince;
            dirtySince = null;
            lastPacingMs = Number.isFinite(lastFrameAt) ? now - lastFrameAt : 0;
            lastFrameAt = now;
            renderTask = renderFrame(lastPacingMs, frameDirtyAt)
                .then(sendLatestFrame)
                .catch(failFrame)
                .finally(() => {
                    renderTask = null;
                    scheduleRender();
                });
            return renderTask;
        }

        function halt() {
            active = false;
            dirty = false;
            frameCallback = null;
            pendingPixels = null;
            if (frameId !== null) cancelAnimationFrame(frameId);
            frameId = null;
            stopObserving();
        }

        async function stop() {
            halt();
            await Promise.all([renderTask, sendTask]);
            if (profilingEnabled) {
                profilingEnabled = false;
                profileCompleted = true;
            }
            window.eclyricsTauriBridge?.reportNdiDiagnostics?.(profile.snapshot(
                frameSequence,
                Number(Boolean(pendingPixels)),
                Boolean(sendTask),
                active,
                sessionId,
                profilingEnabled,
                profileCompleted,
            ));
        }

        async function destroy() {
            destroyed = true;
            try {
                await stop();
            } catch {
                // Frame failures have already been reported.
            } finally {
                fontDataUrls.clear();
                assetDataUrls.clear();
                videoOverlay = null;
                textLayers = null;
                uyvyPacker?.destroy();
                if (exporters.get(kind) === exporter) exporters.delete(kind);
                if (activeExporter === exporter) activeExporter = [...exporters.values()].at(-1) || null;
            }
        }

        const exporter = {
            width: WIDTH,
            height: HEIGHT,
            async renderOnce() { return renderFrame(); },
            takeFrameProfile(pixels) {
                const value = frameProfiles.get(pixels) || null;
                if (value) {
                    frameProfiles.delete(pixels);
                    value.attemptedFrames = profile.counters.attemptedFrames;
                    value.renderedFrames = profile.counters.renderedFrames;
                    value.coalescedUpdates = profile.counters.coalescedUpdates;
                    value.replacedFrames = profile.counters.replacedFrames;
                    value.acceptedFrames = profile.counters.acceptedFrames;
                    value.nativeBusyDrops = profile.counters.nativeBusyDrops;
                }
                return value;
            },
            recordBridgeResult(frameProfile, duration, result, transport = 'raw') {
                if (!frameProfile || frameProfile.sessionId !== sessionId) return;
                frameProfile.jsInvokeRoundTripMs = duration;
                frameProfile.nativeQueueResult = result;
                frameProfile.transport = transport;
                frameProfile.frameAgeMs = monotonicNow() - frameProfile.frameStartAt;
                profile.add('jsInvokeRoundTripMs', duration);
                profile.add('frameAgeMs', frameProfile.frameAgeMs);
                if (result === 'droppedBusy') profile.counters.nativeBusyDrops++;
                else if (result === 'sent') profile.counters.acceptedFrames++;
                if (result === 'sent' && transport === 'shared') profile.counters.sharedTransportSuccesses++;
                if (result === 'sent' && (transport === 'raw' || transport === 'raw-fallback')) {
                    profile.counters.rawTransportSuccesses++;
                }
                if (transport === 'raw-fallback') profile.counters.sharedTransportFallbacks++;
                const now = monotonicNow();
                if (reportAt === 0 || now - reportAt >= PROFILE_REPORT_INTERVAL_MS) {
                    reportAt = now;
                    window.eclyricsTauriBridge?.reportNdiDiagnostics?.(profile.snapshot(
                        frameSequence,
                        Number(Boolean(pendingPixels)),
                        Boolean(sendTask),
                        active,
                        sessionId,
                        profilingEnabled,
                        profileCompleted,
                    ));
                }
            },
            getDiagnostics() {
                return profile.snapshot(frameSequence, Number(Boolean(pendingPixels)), Boolean(sendTask), active, sessionId, profilingEnabled, profileCompleted);
            },
            setSession(value) {
                if (typeof value !== 'string' || value === sessionId) return;
                sessionId = value;
                profile.reset();
                profilingEnabled = false;
                profileCompleted = false;
                reportAt = 0;
            },
            async setProfiling(enabled, value) {
                if (value !== sessionId) return false;
                if (enabled && !active) return false;
                if (enabled && !profilingEnabled) {
                    profile.reset();
                    profileCompleted = false;
                    reportAt = 0;
                    if (dirty) dirtySince = monotonicNow();
                }
                if (!enabled && profilingEnabled) {
                    profilingEnabled = false;
                    const currentRender = renderTask;
                    if (currentRender) await currentRender;
                    const currentSend = sendTask;
                    if (currentSend) await currentSend;
                    profileCompleted = true;
                    window.eclyricsTauriBridge?.reportNdiDiagnostics?.(profile.snapshot(
                        frameSequence,
                        Number(Boolean(pendingPixels)),
                        Boolean(sendTask),
                        active,
                        sessionId,
                        false,
                        true,
                    ));
                    return true;
                }
                profilingEnabled = Boolean(enabled);
                return true;
            },
            start(callback, options = {}) {
                if (destroyed) throw new Error('The NDI frame exporter has stopped.');
                if (typeof callback !== 'function') throw new TypeError('An NDI frame callback is required.');
                if (active) return;
                if (renderTask || sendTask) throw new Error('Wait for the NDI frame exporter to stop.');
                fps = Number.isFinite(options.fps) ? Math.max(1, Math.min(MAX_FPS, options.fps)) : MAX_FPS;
                failureCallback = typeof options.onError === 'function' ? options.onError : onError;
                frameCallback = callback;
                active = true;
                lastFrameAt = -Infinity;
                if (kind === 'text') {
                    textContent = textContentFor(source);
                    textStyle = textContent ? textLayoutStyle(textContent) : '';
                }
                observePromptChanges();
                requestPromptFrame();
                followVideoFrames();
                followAnimationFrames();
            },
            refresh() {
                if (!active || destroyed) return false;
                requestPromptFrame();
                return true;
            },
            stop,
            stopAndWait: stop,
            destroy,
            get active() { return active; },
        };
        exporters.set(kind, exporter);
        activeExporter = exporter;
        return exporter;
    }

    function getExporter(kind, sessionId) {
        const exporter = kinds.has(kind) ? exporters.get(kind) : activeExporter;
        if (!exporter || (sessionId && exporter.getDiagnostics().sessionId !== sessionId)) return null;
        return exporter;
    }

    window.eclyricsNdiFrameExporter = {
        create,
        width: WIDTH,
        height: HEIGHT,
        takeFrameProfile(kindOrPixels, sessionId, maybePixels) {
            const usesKind = kinds.has(kindOrPixels);
            const exporter = usesKind ? getExporter(kindOrPixels, sessionId) : activeExporter;
            return exporter?.takeFrameProfile(usesKind ? maybePixels : kindOrPixels) || null;
        },
        refresh(kind) {
            if (kinds.has(kind)) return getExporter(kind)?.refresh() || false;
            let refreshed = false;
            for (const exporter of exporters.values()) refreshed = exporter.refresh() || refreshed;
            return refreshed;
        },
        recordBridgeResult(kindOrProfile, sessionId, profileOrDuration, durationOrResult, resultOrTransport, maybeTransport) {
            const usesKind = kinds.has(kindOrProfile);
            const exporter = usesKind ? getExporter(kindOrProfile, sessionId) : activeExporter;
            if (!exporter) return;
            if (usesKind) exporter.recordBridgeResult(profileOrDuration, durationOrResult, resultOrTransport, maybeTransport);
            else exporter.recordBridgeResult(kindOrProfile, sessionId, profileOrDuration, durationOrResult);
        },
        getDiagnostics(kind, sessionId) { return getExporter(kind, sessionId)?.getDiagnostics() || null; },
        setSession(kindOrValue, maybeValue) {
            const usesKind = kinds.has(kindOrValue);
            getExporter(usesKind ? kindOrValue : undefined)?.setSession(usesKind ? maybeValue : kindOrValue);
        },
        setProfiling(kindOrEnabled, enabledOrValue, maybeValue) {
            const usesKind = kinds.has(kindOrEnabled);
            const exporter = getExporter(usesKind ? kindOrEnabled : undefined, usesKind ? maybeValue : enabledOrValue);
            return exporter?.setProfiling(usesKind ? enabledOrValue : kindOrEnabled, usesKind ? maybeValue : enabledOrValue) || false;
        },
        isProfilingEnabled(kind, sessionId) { return Boolean(getExporter(kind, sessionId)?.getDiagnostics()?.profileActive); },
    };
})();
