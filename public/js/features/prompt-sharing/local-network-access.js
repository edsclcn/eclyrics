(function () {
    const KNOWN_STATES = new Set(['granted', 'denied', 'prompt']);
    const PERMISSION_QUERY_TIMEOUT_MS = 1_000;

    async function queryPermissionState() {
        try {
            if (!navigator.permissions || typeof navigator.permissions.query !== 'function') return 'unknown';
            const permission = await navigator.permissions.query({ name: 'local-network' });
            return KNOWN_STATES.has(permission?.state) ? permission.state : 'unknown';
        } catch {
            return 'unknown';
        }
    }

    async function queryPermissionStateWithTimeout() {
        let timer;
        try {
            return await Promise.race([
                queryPermissionState(),
                new Promise(resolve => {
                    timer = window.setTimeout(() => resolve('unknown'), PERMISSION_QUERY_TIMEOUT_MS);
                }),
            ]);
        } finally {
            if (timer !== undefined) window.clearTimeout(timer);
        }
    }

    function deniedMessage() {
        return 'Your browser reports local-network access is blocked for this site. Open this page’s Site settings from the address bar, set Local network or Local network access to Allow, reload, then reconnect.';
    }

    function describeTimeout({ phase, context, permissionState }) {
        const connectionMessage = context === 'controller'
            ? phase === 'opened'
                ? 'The helper connection opened, but the controller was not authenticated before the timeout. Check the 64-character helper credential and helper output.'
                : 'The helper connection did not open before the timeout.'
            : phase === 'opened'
                ? 'The helper connection opened, but no prompt arrived before the timeout. Check that the share link is active and the helper is still running.'
                : 'The helper connection did not open before the timeout.';

        if (permissionState === 'denied') return `${connectionMessage} ${deniedMessage()}`;
        if (permissionState === 'granted') {
            const nextStep = phase === 'opened'
                ? context === 'controller'
                    ? 'The browser reports local-network access is allowed, so verify the helper credential and inspect the helper output.'
                    : 'The browser reports local-network access is allowed, so verify the share link and inspect the helper output.'
                : 'The browser reports local-network access is allowed, but no connection opened. Check the helper address and port, same network, and firewall.';
            return `${connectionMessage} ${nextStep}`;
        }
        if (permissionState === 'prompt') {
            return `${connectionMessage} The browser has not recorded a local-network permission decision. If no prompt appeared, open this page’s Site settings from the address bar and allow Local network or Local network access, then reconnect.`;
        }
        const nextStep = phase === 'opened'
            ? context === 'controller'
                ? 'Check the helper credential and output, and allow any browser local-network permission request before retrying.'
                : 'Check that the share link is active and the helper is running, and allow any browser local-network permission request before retrying.'
            : 'Check the helper address and port, same network, and firewall; allow any browser local-network permission request before retrying.';
        return `${connectionMessage} The browser could not report the local-network permission state. ${nextStep}`;
    }

    async function describeConnectionFailure({ phase = 'before-open', context = 'viewer', reason = 'connection' } = {}) {
        const isTimeout = reason === 'timeout';
        const permissionState = await queryPermissionStateWithTimeout();

        if (isTimeout) return describeTimeout({ phase, context, permissionState });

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
