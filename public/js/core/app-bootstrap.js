(async function bootstrapApp() {
    const desktopDownloadLink = document.getElementById('sidebar-desktop-download');
    if (desktopDownloadLink && window.eclyricsTauriBridge?.isTauri) {
        desktopDownloadLink.hidden = true;
    }

    const fragmentDefinitions = [
        { file: 'sign-in.html', mountId: 'auth-gate-mount', rootId: 'auth-gate', cacheVersion: '20261210-remove-login-download' },
        { file: 'text-lyrics.html', panelId: 'panel-text', cacheVersion: '20261226-broadcast-controls' },
        { file: 'image-lyrics.html', panelId: 'panel-image', cacheVersion: '20261226-broadcast-controls' },
        { file: 'video-lyrics.html', panelId: 'panel-video', cacheVersion: '20261226-broadcast-controls' },
        { file: 'admin.html', panelId: 'panel-admin', overlayId: 'admin-delete-dialog' },
    ];

    const appScripts = [
        'https://www.gstatic.com/firebasejs/12.10.0/firebase-app-compat.js',
        'https://www.gstatic.com/firebasejs/12.10.0/firebase-auth-compat.js',
        'https://www.gstatic.com/firebasejs/12.10.0/firebase-firestore-compat.js',
        'https://cdn.jsdelivr.net/npm/minisearch@7.1.2/dist/umd/index.min.js',
        'js/core/firebase-config.js',
        'js/auth/auth.js',
        'js/auth/login.js',
        'js/features/editor/smart-quotes.js',
        'js/library/song-model.js',
        'js/library/song-search.js',
        'js/library/song-library.js?v=20261210-desktop-auth-gate',
        'js/features/admin/admin-panel.js',
        'js/features/prompter/prompter-shortcuts.js?v=20261114-number-speed-presets',
        'js/features/prompter/prompter-sync-guard.js?v=20261211-live-latency',
        'js/features/editor/block-source.js?v=20261003-video-lyrics-grid-upload',
        'js/features/editor/index.js?v=20261226-broadcast-controls',
        'js/features/editor/workspace-tour.js?v=20261114-number-speed-presets',
        'js/features/editor/port.js',
        'js/features/image-lyrics/index.js?v=20261226-broadcast-controls',
        'js/features/video-lyrics/fonts.js?v=20261208-video-share-font-release',
        'js/features/video-lyrics/model.js?v=20261114-video-blank-adaptation',
        'js/features/video-lyrics/index.js?v=20261226-broadcast-controls',
        'js/features/video-lyrics/stage.js?v=20261211-live-latency',
        'js/features/video-lyrics/output.js?v=20261226-broadcast-controls',
        'js/features/video-lyrics/local-media.js?v=20261003-video-lyrics-grid-upload',
        'js/features/video-lyrics/backgrounds.js?v=20261208-tauri-remote-video-assets',
        'js/features/editor/textformatting.js?v=20261017-lyric-sync',
        'js/features/prompt-sharing/rtc-config.js?v=20261209-browser-share',
        'js/features/prompt-sharing/rtc-transport.js?v=20261211-live-latency',
        'js/features/prompt-sharing/session.js?v=20261226-broadcast-controls',
    ];

    const moduleUrl = (file, cacheVersion) => {
        const url = new URL(`modules/${file}`, document.baseURI);
        if (cacheVersion) url.searchParams.set('v', cacheVersion);
        return url;
    };
    const panelHost = document.getElementById('workspace-panels');

    function showBootstrapError(error) {
        const message = document.createElement('p');
        message.className = 'workspace-load-error';
        message.setAttribute('role', 'alert');
        message.textContent = `The workspace could not load. ${error.message}`;
        panelHost.replaceChildren(message);
        const gateStatus = document.getElementById('auth-gate-status');
        if (gateStatus) gateStatus.textContent = message.textContent;
    }

    function loadScript(src) {
        return new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = new URL(src, document.baseURI).href;
            script.onload = resolve;
            script.onerror = () => reject(new Error(`Could not load app script: ${src}`));
            document.head.append(script);
        });
    }

    try {
        if (!panelHost) throw new Error('Workspace mount point is missing.');

        const fragments = await Promise.all(fragmentDefinitions.map(async (definition) => {
            const response = await fetch(moduleUrl(definition.file, definition.cacheVersion));
            if (!response.ok) throw new Error(`Could not load ${definition.file} (${response.status}).`);
            return { definition, markup: await response.text() };
        }));

        const overlays = [];
        for (const { definition, markup } of fragments) {
            const template = document.createElement('template');
            template.innerHTML = markup;
            if (definition.mountId) {
                const mount = document.getElementById(definition.mountId);
                const content = template.content.querySelector(`#${definition.rootId}`);
                if (!mount || !content) throw new Error(`${definition.file} is missing its mount point or root element.`);
                mount.append(content);
                continue;
            }
            const panel = template.content.querySelector(`#${definition.panelId}`);
            if (!panel) throw new Error(`${definition.file} is missing its workspace panel.`);
            panelHost.append(panel);

            if (definition.overlayId) {
                const overlay = template.content.querySelector(`#${definition.overlayId}`);
                if (!overlay) throw new Error(`${definition.file} is missing its admin dialog.`);
                overlays.push(overlay);
            }
        }
        document.body.append(...overlays);

        for (const src of appScripts) await loadScript(src);

        if (window.eclyricsTauriBridge?.isTauri) {
            window.eclyricsSongLibrary?.start();
        }
    } catch (error) {
        showBootstrapError(error);
        console.error('EC Lyrics startup failed:', error);
    }
})();
