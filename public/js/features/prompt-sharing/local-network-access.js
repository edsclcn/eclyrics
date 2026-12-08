(function () {
    const KNOWN_STATES = new Set(['granted', 'denied', 'prompt']);

    async function queryPermissionState() {
        try {
            if (!navigator.permissions || typeof navigator.permissions.query !== 'function') return 'unknown';
            const permission = await navigator.permissions.query({ name: 'local-network' });
            return KNOWN_STATES.has(permission?.state) ? permission.state : 'unknown';
        } catch {
            return 'unknown';
        }
    }

    function deniedMessage() {
        return 'Your browser reports local-network access is blocked for this site. Open this page’s Site settings from the address bar, set Local network or Local network access to Allow, reload, then reconnect.';
    }

    async function describeConnectionFailure({ phase = 'before-open', context = 'viewer' } = {}) {
        const permissionState = await queryPermissionState();

        if (context === 'controller' && phase === 'opened') {
            return 'The helper connection opened but closed before the controller credential was accepted. Check the 64-character helper credential and the helper output, then reconnect.';
        }
        if (context === 'controller' && phase === 'authenticated') {
            return 'The helper disconnected after accepting the controller credential. Check that it is still running, then reconnect; an existing link stays active until revoked or the helper stops.';
        }
        if (phase === 'opened') {
            return 'The helper connection opened but did not provide the prompt. Check that the share link is active and the helper has not stopped.';
        }
        if (permissionState === 'denied') return deniedMessage();
        if (permissionState === 'granted') {
            return 'The browser reports local-network access is allowed, but the helper could not be reached. Check that the helper is running, the address and port are correct, both devices are on the same network, and the firewall allows the helper.';
        }
        if (permissionState === 'prompt') {
            return 'The browser has not recorded a local-network permission decision. If no prompt appeared, open this page’s Site settings from the address bar and allow Local network or Local network access. Also check that the helper is running, the address and port are correct, both devices are on the same network, and the firewall allows the helper.';
        }
        return 'The browser could not report the local-network permission state. Check that the helper is running, the address and port are correct, both devices are on the same network, and the firewall allows the helper. If the browser shows a local-network permission request, allow it and retry.';
    }

    window.eclyricsLocalNetworkAccess = Object.freeze({
        queryPermissionState,
        deniedMessage,
        describeConnectionFailure,
    });
})();
