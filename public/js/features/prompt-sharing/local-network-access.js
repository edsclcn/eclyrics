(function () {
    const KNOWN_STATES = new Set(['granted', 'denied', 'prompt']);
    const PERMISSION_QUERY_TIMEOUT_MS = 1_000;

    async function queryPermissionState(target = 'local') {
        try {
            if (!navigator.permissions || typeof navigator.permissions.query !== 'function') return 'unknown';
            const name = target === 'loopback' ? 'loopback-network' : 'local-network';
            const permission = await navigator.permissions.query({ name });
            return KNOWN_STATES.has(permission?.state) ? permission.state : 'unknown';
        } catch {
            return 'unknown';
        }
    }

    async function queryPermissionStateWithTimeout(target) {
        let timer;
        try {
            return await Promise.race([
                queryPermissionState(target),
                new Promise(resolve => {
                    timer = window.setTimeout(() => resolve('unknown'), PERMISSION_QUERY_TIMEOUT_MS);
                }),
            ]);
        } finally {
            if (timer !== undefined) window.clearTimeout(timer);
        }
    }

    function deniedMessage(target = 'local') {
        const place = target === 'loopback' ? 'this computer' : 'this Wi-Fi network';
        return `Your browser blocked EC Lyrics from connecting to devices on ${place}. Open the site settings from the address bar, allow access, then try again.`;
    }

    async function describeBootstrapFailure() {
        const permissionState = await queryPermissionStateWithTimeout('loopback');
        if (permissionState === 'denied') return deniedMessage('loopback');
        return 'EC Lyrics Share could not be found on this computer. Open EC Lyrics Share, then try again. If your browser asks to connect to devices on this computer, choose Allow.';
    }

    function describeTimeout({ phase, context, permissionState }) {
        const permissionTarget = context === 'controller' ? 'loopback' : 'local';
        const connectionMessage = context === 'controller'
            ? phase === 'opened'
                ? 'EC Lyrics Share opened, but the connection was not ready in time.'
                : 'EC Lyrics Share did not respond in time.'
            : phase === 'opened'
                ? 'The shared prompt did not arrive in time. Ask the person sharing it to check that the link is active.'
                : 'The computer sharing this prompt did not respond in time.';

        if (permissionState === 'denied') return `${connectionMessage} ${deniedMessage(permissionTarget)}`;
        if (permissionState === 'prompt') {
            if (context === 'controller') {
                return `${connectionMessage} Your browser may still need permission to connect to EC Lyrics Share on this computer. Open site settings from the address bar, allow access, then try again.`;
            }
            return `${connectionMessage} Your browser may still need permission to connect to devices on this Wi-Fi. Open site settings from the address bar, allow access, then try again.`;
        }
        if (context === 'controller') {
            return `${connectionMessage} Make sure EC Lyrics Share is still open on this computer.`;
        }
        return `${connectionMessage} Make sure both computers are on the same Wi-Fi and EC Lyrics Share is still open.`;
    }

    async function describeConnectionFailure({ phase = 'before-open', context = 'viewer', reason = 'connection' } = {}) {
        const isTimeout = reason === 'timeout';
        const permissionTarget = context === 'controller' ? 'loopback' : 'local';
        const permissionState = await queryPermissionStateWithTimeout(permissionTarget);

        if (isTimeout) return describeTimeout({ phase, context, permissionState });

        if (context === 'controller' && phase === 'opened') {
            return 'EC Lyrics Share closed the connection before it was ready. Make sure it is open, then try again.';
        }
        if (context === 'controller' && phase === 'authenticated') {
            return 'EC Lyrics Share closed. The existing link stays active until you revoke it or close EC Lyrics Share.';
        }
        if (phase === 'opened') {
            return 'The shared prompt did not arrive. Ask the person sharing it to check that the link is active and EC Lyrics Share is open.';
        }
        if (permissionState === 'denied') return deniedMessage(permissionTarget);
        if (permissionState === 'prompt') {
            if (context === 'controller') {
                return 'Your browser may need permission to connect to EC Lyrics Share on this computer. If no prompt appeared, open site settings from the address bar, allow access, then try again.';
            }
            return 'Your browser may need permission to connect to devices on this Wi-Fi. If no prompt appeared, open site settings from the address bar, allow access, then try again.';
        }
        if (context === 'controller') {
            return 'Could not connect to EC Lyrics Share on this computer. Make sure it is open, then try again.';
        }
        return 'Could not connect to the computer sharing this prompt. Make sure both computers are on the same Wi-Fi and EC Lyrics Share is open.';
    }

    window.eclyricsLocalNetworkAccess = Object.freeze({
        queryPermissionState,
        deniedMessage,
        describeBootstrapFailure,
        describeConnectionFailure,
    });
})();
