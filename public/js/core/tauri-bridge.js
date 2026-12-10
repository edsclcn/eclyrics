/* Minimal bridge for native EC Lyrics output windows. Browser popups stay in their existing paths. */
(function () {
    const tauri = window.__TAURI__;
    const isTauri = Boolean(window.__TAURI_INTERNALS__ && tauri?.event && tauri?.webviewWindow);

    if (!isTauri) {
        window.eclyricsTauriBridge = { isTauri: false };
        return;
    }

    const OUTPUT_LABEL = 'text-prompter';
    const TO_OUTPUT_EVENT = 'eclyrics://text-prompter/control';
    const FROM_OUTPUT_EVENT = 'eclyrics://text-prompter/message';
    const IMAGE_OUTPUT_LABEL = 'image-prompter';
    const IMAGE_CHANNEL_NAME = 'eclyrics-image-prompter-v1';
    const VIDEO_OUTPUT_LABEL = 'video-prompter';
    const VIDEO_CHANNEL_NAME = 'eclyrics-video-prompter-v1';
    const currentWindow = tauri.webviewWindow.getCurrentWebviewWindow();
    const isTextOutput = currentWindow.label === OUTPUT_LABEL;
    const isImageOutput = currentWindow.label === IMAGE_OUTPUT_LABEL;
    const isVideoOutput = currentWindow.label === VIDEO_OUTPUT_LABEL;

    if (isTextOutput || isImageOutput || isVideoOutput) {
        const warnWebLockUnavailable = () => {
            console.warn('eclyrics: output Web Lock unavailable; background rendering may be throttled.');
        };
        let uniqueWindowSuffix;
        try {
            if (typeof globalThis.crypto?.randomUUID === 'function') {
                uniqueWindowSuffix = globalThis.crypto.randomUUID();
            }
        } catch {
            // Use the timestamp/random fallback when UUID generation is unavailable.
        }
        uniqueWindowSuffix ||= `${Date.now()}-${Math.random().toString(36).slice(2)}`;

        try {
            if (typeof navigator.locks?.request !== 'function') {
                warnWebLockUnavailable();
            } else {
                void navigator.locks.request(
                    `eclyrics-output-${currentWindow.label}-${uniqueWindowSuffix}`,
                    { mode: 'exclusive' },
                    () => new Promise(() => {}),
                ).catch(warnWebLockUnavailable);
            }
        } catch {
            warnWebLockUnavailable();
        }
    }

    const outputListeners = new Set();
    const pendingOutputMessages = [];
    const imageOutputListeners = new Set();
    const imageCommandListeners = new Set();
    const pendingImageOutputMessages = [];
    const videoOutputListeners = new Set();
    const videoCommandListeners = new Set();
    let pendingVideoOutputMessage = null;
    let outputWindow = null;
    let outputWindowAlive = false;
    let outputReady = false;
    let outputListenPromise = Promise.resolve();
    let outputReadySent = false;
    let imageOutputWindow = null;
    let imageOutputWindowAlive = false;
    let imageOutputReady = false;
    let videoOutputWindow = null;
    let videoOutputWindowAlive = false;
    let videoOutputReady = false;
    const imageChannel = (currentWindow.label === 'main' || isImageOutput) && typeof BroadcastChannel === 'function'
        ? new BroadcastChannel(IMAGE_CHANNEL_NAME)
        : null;
    const videoChannel = (currentWindow.label === 'main' || isVideoOutput) && typeof BroadcastChannel === 'function'
        ? new BroadcastChannel(VIDEO_CHANNEL_NAME)
        : null;
    const outputWindowHandle = {
        get closed() {
            return !outputWindowAlive;
        },
        focus() {
            if (outputWindowAlive && outputWindow) void outputWindow.setFocus();
        },
        postMessage(message) {
            return sendToOutput(message);
        },
    };

    function notifyOutputListeners(message) {
        outputListeners.forEach((listener) => listener(message));
    }

    async function sendToOutput(message) {
        if (!outputWindowAlive) return false;
        if (!outputReady) {
            pendingOutputMessages.push(message);
            return true;
        }
        try {
            await tauri.event.emitTo(OUTPUT_LABEL, TO_OUTPUT_EVENT, message);
            return true;
        } catch (error) {
            console.warn('eclyrics: could not message the Text prompter window', error);
            return false;
        }
    }

    async function flushPendingOutputMessages() {
        if (!outputReady || !outputWindowAlive || !pendingOutputMessages.length) return;
        const messages = pendingOutputMessages.splice(0);
        for (const message of messages) await sendToOutput(message);
    }

    function notifyImageOutputListeners(message) {
        imageOutputListeners.forEach((listener) => listener(message));
    }

    function notifyImageCommandListeners(message) {
        imageCommandListeners.forEach((listener) => listener(message));
    }

    function sendImageMessage(message) {
        if (!isImageOutput || !imageChannel) return false;
        try {
            imageChannel.postMessage(message);
            return true;
        } catch (error) {
            console.warn('eclyrics: could not message the Image Lyrics controller', error);
            return false;
        }
    }

    async function sendToImageOutput(message) {
        if (!imageOutputWindowAlive || !imageChannel) return false;
        if (!imageOutputReady) {
            pendingImageOutputMessages.push(message);
            return true;
        }
        try {
            // BroadcastChannel uses structured cloning, so File/Blob objects stay in memory.
            imageChannel.postMessage(message);
            return true;
        } catch (error) {
            console.warn('eclyrics: could not message the Image Lyrics prompter window', error);
            return false;
        }
    }

    async function flushPendingImageOutputMessages() {
        if (!imageOutputReady || !imageOutputWindowAlive || !pendingImageOutputMessages.length) return;
        const messages = pendingImageOutputMessages.splice(0);
        for (const message of messages) await sendToImageOutput(message);
    }

    function notifyVideoOutputListeners(message) {
        videoOutputListeners.forEach((listener) => listener(message));
    }

    function notifyVideoCommandListeners(message) {
        videoCommandListeners.forEach((listener) => listener(message));
    }

    function sendVideoMessage(message) {
        if (!isVideoOutput || !videoChannel) return false;
        try {
            videoChannel.postMessage(message);
            return true;
        } catch (error) {
            console.warn('eclyrics: could not message the Video Lyrics controller', error);
            return false;
        }
    }

    async function sendToVideoOutput(message) {
        if (!videoOutputWindowAlive || !videoChannel) return false;
        if (!videoOutputReady) {
            // State updates supersede one another; retain only the latest Blob-bearing payload until ready.
            pendingVideoOutputMessage = message;
            return true;
        }
        try {
            // BroadcastChannel structured-clones Blob objects without writing media to disk.
            videoChannel.postMessage(message);
            return true;
        } catch (error) {
            console.warn('eclyrics: could not message the Video Lyrics prompter window', error);
            return false;
        }
    }

    async function flushPendingVideoOutputMessage() {
        if (!videoOutputReady || !videoOutputWindowAlive || !pendingVideoOutputMessage) return;
        const message = pendingVideoOutputMessage;
        pendingVideoOutputMessage = null;
        await sendToVideoOutput(message);
    }

    if (isTextOutput) {
        outputListenPromise = tauri.event.listen(TO_OUTPUT_EVENT, (event) => {
            window.dispatchEvent(new CustomEvent('eclyrics-tauri-text-message', { detail: event.payload }));
        });
    } else if (currentWindow.label === 'main') {
        void tauri.event.listen(FROM_OUTPUT_EVENT, (event) => {
            const message = event.payload;
            if (message?.type === 'ready') {
                outputReady = true;
                void flushPendingOutputMessages();
                return;
            }
            notifyOutputListeners(message);
        });
    }

    if (imageChannel && currentWindow.label === 'main') {
        imageChannel.addEventListener('message', (event) => {
            const message = event.data;
            if (message?.type === 'ready' || message?.type === 'eclyrics-image-prompter-ready') {
                imageOutputReady = true;
                void flushPendingImageOutputMessages();
            }
            notifyImageOutputListeners(message);
        });
    } else if (imageChannel && isImageOutput) {
        imageChannel.addEventListener('message', (event) => notifyImageCommandListeners(event.data));
    }

    if (videoChannel && currentWindow.label === 'main') {
        videoChannel.addEventListener('message', (event) => {
            const message = event.data;
            if (message?.type === 'ready') {
                videoOutputReady = true;
                void flushPendingVideoOutputMessage();
            }
            notifyVideoOutputListeners(message);
        });
    } else if (videoChannel && isVideoOutput) {
        videoChannel.addEventListener('message', (event) => notifyVideoCommandListeners(event.data));
    }

    const imageOutputHandle = {
        get closed() {
            return !imageOutputWindowAlive;
        },
        focus() {
            if (imageOutputWindowAlive && imageOutputWindow) void imageOutputWindow.setFocus();
        },
        postMessage(message) {
            return sendToImageOutput(message);
        },
    };

    const videoOutputHandle = {
        get closed() {
            return !videoOutputWindowAlive;
        },
        focus() {
            if (videoOutputWindowAlive && videoOutputWindow) void videoOutputWindow.setFocus();
        },
        postMessage(message) {
            return sendToVideoOutput(message);
        },
    };

    const api = {
        isTauri: true,
        isWindows: /windows/i.test(window.navigator.userAgent),
        isTextOutput,
        isImageOutput,
        isVideoOutput,
        onTextOutputMessage(listener) {
            if (!isTauri || isTextOutput || typeof listener !== 'function') return () => {};
            outputListeners.add(listener);
            return () => outputListeners.delete(listener);
        },
        listenForTextCommands(listener) {
            if (!isTextOutput || typeof listener !== 'function') return () => {};
            const wrapped = (event) => listener(event.detail);
            window.addEventListener('eclyrics-tauri-text-message', wrapped);
            if (!outputReadySent) {
                outputReadySent = true;
                void outputListenPromise.then(() =>
                    tauri.event.emitTo('main', FROM_OUTPUT_EVENT, { type: 'ready' }),
                );
            }
            return () => window.removeEventListener('eclyrics-tauri-text-message', wrapped);
        },
        sendTextMessage(message) {
            if (!isTextOutput) return false;
            void tauri.event.emitTo('main', FROM_OUTPUT_EVENT, message);
            return true;
        },
        sendToTextOutput: sendToOutput,
        openTextOutput(url, { title = 'EC Lyrics Prompter', width = 1920, height = 1080 } = {}) {
            if (isTextOutput) return null;
            if (outputWindowAlive && outputWindow) {
                void outputWindow.setFocus();
                return outputWindowHandle;
            }

            outputReady = false;
            outputWindowAlive = true;
            const appUrl = new URL(url, document.baseURI);
            outputWindow = new tauri.webviewWindow.WebviewWindow(OUTPUT_LABEL, {
                url: `${appUrl.pathname}${appUrl.search}${appUrl.hash}`,
                title,
                width,
                height,
                backgroundThrottling: 'disabled',
                center: true,
                resizable: true,
            });
            outputWindow.once('tauri://destroyed', () => {
                outputWindowAlive = false;
                outputReady = false;
                outputWindow = null;
                pendingOutputMessages.length = 0;
            });
            outputWindow.once('tauri://error', (event) => {
                console.error('eclyrics: could not create the Text prompter window', event.payload);
                outputWindowAlive = false;
                outputReady = false;
                outputWindow = null;
                pendingOutputMessages.length = 0;
            });
            return outputWindowHandle;
        },
        isTextOutputOpen() {
            return outputWindowAlive;
        },
        onImageOutputMessage(listener) {
            if (currentWindow.label !== 'main' || typeof listener !== 'function') return () => {};
            imageOutputListeners.add(listener);
            return () => imageOutputListeners.delete(listener);
        },
        listenForImageCommands(listener) {
            if (!isImageOutput || typeof listener !== 'function') return () => {};
            imageCommandListeners.add(listener);
            return () => imageCommandListeners.delete(listener);
        },
        sendImageMessage,
        sendToImageOutput,
        openImageOutput(url, { title = 'EC Lyrics Image Prompter', width = 1920, height = 1080 } = {}) {
            if (currentWindow.label !== 'main') return null;
            if (!imageChannel) {
                console.error('eclyrics: BroadcastChannel is unavailable for Image Lyrics output');
                return null;
            }
            if (imageOutputWindowAlive && imageOutputWindow) {
                void imageOutputWindow.setFocus();
                return imageOutputHandle;
            }

            imageOutputReady = false;
            imageOutputWindowAlive = true;
            const appUrl = new URL(url, document.baseURI);
            try {
                imageOutputWindow = new tauri.webviewWindow.WebviewWindow(IMAGE_OUTPUT_LABEL, {
                    url: `${appUrl.pathname}${appUrl.search}${appUrl.hash}`,
                    title,
                    width,
                    height,
                    backgroundThrottling: 'disabled',
                    center: true,
                    resizable: true,
                });
                imageOutputWindow.once('tauri://destroyed', () => {
                    imageOutputWindowAlive = false;
                    imageOutputReady = false;
                    imageOutputWindow = null;
                    pendingImageOutputMessages.length = 0;
                });
                imageOutputWindow.once('tauri://error', (event) => {
                    console.error('eclyrics: could not create the Image Lyrics prompter window', event.payload);
                    imageOutputWindowAlive = false;
                    imageOutputReady = false;
                    imageOutputWindow = null;
                    pendingImageOutputMessages.length = 0;
                });
            } catch (error) {
                console.error('eclyrics: could not create the Image Lyrics prompter window', error);
                imageOutputWindowAlive = false;
                imageOutputReady = false;
                imageOutputWindow = null;
                return null;
            }
            return imageOutputHandle;
        },
        isImageOutputOpen() {
            return imageOutputWindowAlive;
        },
        onVideoOutputMessage(listener) {
            if (currentWindow.label !== 'main' || typeof listener !== 'function') return () => {};
            videoOutputListeners.add(listener);
            return () => videoOutputListeners.delete(listener);
        },
        listenForVideoCommands(listener) {
            if (!isVideoOutput || typeof listener !== 'function') return () => {};
            videoCommandListeners.add(listener);
            return () => videoCommandListeners.delete(listener);
        },
        sendVideoMessage,
        sendToVideoOutput,
        openVideoOutput(url, { title = 'EC Lyrics Video Prompter', width = 1920, height = 1080 } = {}) {
            if (currentWindow.label !== 'main') return null;
            if (!videoChannel) {
                console.error('eclyrics: BroadcastChannel is unavailable for Video Lyrics output');
                return null;
            }
            if (videoOutputWindowAlive && videoOutputWindow) {
                void videoOutputWindow.setFocus();
                return videoOutputHandle;
            }

            videoOutputReady = false;
            videoOutputWindowAlive = true;
            const appUrl = new URL(url, document.baseURI);
            try {
                videoOutputWindow = new tauri.webviewWindow.WebviewWindow(VIDEO_OUTPUT_LABEL, {
                    url: `${appUrl.pathname}${appUrl.search}${appUrl.hash}`,
                    title,
                    width,
                    height,
                    backgroundThrottling: 'disabled',
                    center: true,
                    resizable: true,
                });
                videoOutputWindow.once('tauri://destroyed', () => {
                    videoOutputWindowAlive = false;
                    videoOutputReady = false;
                    videoOutputWindow = null;
                    pendingVideoOutputMessage = null;
                });
                videoOutputWindow.once('tauri://error', (event) => {
                    console.error('eclyrics: could not create the Video Lyrics prompter window', event.payload);
                    videoOutputWindowAlive = false;
                    videoOutputReady = false;
                    videoOutputWindow = null;
                    pendingVideoOutputMessage = null;
                });
            } catch (error) {
                console.error('eclyrics: could not create the Video Lyrics prompter window', error);
                videoOutputWindowAlive = false;
                videoOutputReady = false;
                videoOutputWindow = null;
                pendingVideoOutputMessage = null;
                return null;
            }
            return videoOutputHandle;
        },
        isVideoOutputOpen() {
            return videoOutputWindowAlive;
        },
        async listOutputMonitors() {
            return tauri.window.availableMonitors();
        },
        async moveOutputToMonitor(kind, monitorIndex) {
            const output = ({ text: outputWindow, image: imageOutputWindow, video: videoOutputWindow })[kind];
            if (!output) throw new Error('Open the prompt window before choosing a display.');
            const monitors = await tauri.window.availableMonitors();
            const monitor = monitors[monitorIndex];
            if (!monitor) throw new Error('That display is no longer available. Refresh the display list and try again.');
            await output.setFullscreen(false);
            await output.setPosition(new tauri.window.PhysicalPosition(monitor.position.x, monitor.position.y));
            await output.setSize(new tauri.window.PhysicalSize(monitor.size.width, monitor.size.height));
            await output.setFullscreen(true);
        },
        focusControlWindow() {
            return currentWindow.setFocus();
        },
        startNdiOutput(kind, sourceName) {
            return tauri.core.invoke('ndi_start_output', { kind, sourceName });
        },
        stopNdiOutput(kind) {
            return tauri.core.invoke('ndi_stop_output', { kind });
        },
        openNdiRuntimePage() {
            return tauri.core.invoke('open_ndi_runtime_page');
        },
    };

    window.eclyricsTauriBridge = api;
})();
