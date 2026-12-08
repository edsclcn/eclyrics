/* Load the bundled updater guest API only in the native desktop controller. */
(async function loadDesktopUpdater() {
    if (!window.__TAURI_INTERNALS__ || !window.__TAURI__?.core?.invoke) return;

    try {
        if (window.__TAURI__.webviewWindow.getCurrentWebviewWindow().label !== 'main') return;
        if (!await window.__TAURI__.core.invoke('desktop_updater_enabled')) return;
    } catch {
        return;
    }

    const script = document.createElement('script');
    script.src = new URL('js/core/desktop-updater.bundle.js', document.baseURI).href;
    script.async = true;
    script.onerror = () => console.info('EC Lyrics desktop updater bundle is unavailable.');
    document.head.append(script);
})();
