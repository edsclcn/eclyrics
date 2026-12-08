const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(
    path.resolve(__dirname, '../public/js/features/prompt-sharing/local-network-access.js'),
    'utf8',
);

function loadDiagnostics(permissions, timers = { setTimeout, clearTimeout }) {
    const window = {
        setTimeout: timers.setTimeout,
        clearTimeout: timers.clearTimeout,
    };
    vm.runInNewContext(source, { window, navigator: { permissions } }, { filename: 'local-network-access.js' });
    return window.eclyricsLocalNetworkAccess;
}

test('LNA diagnostics query only the supported local-network permission states', async () => {
    for (const state of ['granted', 'denied', 'prompt']) {
        const queries = [];
        const diagnostics = loadDiagnostics({
            async query(descriptor) {
                queries.push(descriptor);
                return { state };
            },
        });

        assert.equal(await diagnostics.queryPermissionState(), state);
        assert.equal(queries.length, 1);
        assert.equal(queries[0].name, 'local-network');
        assert.deepEqual(Object.keys(queries[0]), ['name']);
        assert.notEqual(queries[0].name, 'local-network-access');
    }
});

test('unsupported, unrecognized, and rejected permission queries safely return unknown', async () => {
    assert.equal(await loadDiagnostics(undefined).queryPermissionState(), 'unknown');
    assert.equal(await loadDiagnostics({}).queryPermissionState(), 'unknown');
    assert.equal(await loadDiagnostics({ query: async () => ({ state: 'prompt-with-limits' }) }).queryPermissionState(), 'unknown');
    assert.equal(await loadDiagnostics({ query: async () => { throw new Error('unsupported descriptor'); } }).queryPermissionState(), 'unknown');
});

test('denied LNA guidance explains how to allow access and retry', async () => {
    const diagnostics = loadDiagnostics({ query: async () => ({ state: 'denied' }) });
    const message = await diagnostics.describeConnectionFailure({ phase: 'before-open', context: 'viewer' });

    assert.match(message, /local-network access is blocked/i);
    assert.match(message, /Site settings/i);
    assert.match(message, /Local network or Local network access to Allow/i);
    assert.match(message, /reload, then reconnect/i);
});

test('granted, prompt, and unknown LNA failures provide distinct next steps', async () => {
    const granted = await loadDiagnostics({ query: async () => ({ state: 'granted' }) })
        .describeConnectionFailure({ phase: 'before-open', context: 'viewer' });
    const prompt = await loadDiagnostics({ query: async () => ({ state: 'prompt' }) })
        .describeConnectionFailure({ phase: 'before-open', context: 'viewer' });
    const unknown = await loadDiagnostics(undefined)
        .describeConnectionFailure({ phase: 'before-open', context: 'viewer' });

    assert.match(granted, /access is allowed/i);
    assert.match(granted, /helper is running.*address and port.*same network.*firewall/i);
    assert.match(prompt, /has not recorded a local-network permission decision/i);
    assert.match(prompt, /if no prompt appeared.*Site settings/i);
    assert.match(unknown, /could not report the local-network permission state/i);
    assert.match(unknown, /allow it and retry/i);
    assert.notEqual(granted, unknown);
});

test('controller opened-before-auth diagnosis points to the helper credential', async () => {
    const diagnostics = loadDiagnostics({ query: async () => ({ state: 'granted' }) });
    const message = await diagnostics.describeConnectionFailure({ phase: 'opened', context: 'controller' });

    assert.match(message, /opened but closed before the controller credential was accepted/i);
    assert.match(message, /64-character helper credential/i);
});

test('timeout diagnostics distinguish permission states, connection phases, and contexts', async () => {
    const expectedStateGuidance = {
        denied: /local-network access is blocked/i,
        granted: /browser reports local-network access is allowed/i,
        prompt: /has not recorded a local-network permission decision/i,
        unknown: /could not report the local-network permission state/i,
    };
    const expectedPhaseGuidance = {
        'before-open': /did not open before the timeout/i,
        opened: /opened, but/i,
    };

    for (const permissionState of ['denied', 'granted', 'prompt', 'unknown']) {
        for (const phase of ['before-open', 'opened']) {
            for (const context of ['controller', 'viewer']) {
                const permissions = permissionState === 'unknown'
                    ? undefined
                    : { query: async () => ({ state: permissionState }) };
                const diagnostics = loadDiagnostics(permissions);
                const message = await diagnostics.describeConnectionFailure({ phase, context, reason: 'timeout' });

                assert.match(message, expectedStateGuidance[permissionState], `${permissionState}/${phase}/${context}`);
                assert.match(message, expectedPhaseGuidance[phase], `${permissionState}/${phase}/${context}`);
                if (permissionState === 'denied') assert.match(message, /Site settings/i);
                if (permissionState === 'prompt') assert.match(message, /allow Local network/i);
                if (permissionState === 'unknown') assert.match(message, /retry/i);
                if (phase === 'opened' && context === 'controller') {
                    assert.match(message, /controller was not authenticated/i);
                }
                if (phase === 'opened' && context === 'viewer') {
                    assert.match(message, /no prompt arrived/i);
                }
            }
        }
    }
});

test('timeout diagnosis falls back to unknown when the permission query never settles', async () => {
    let onTimeout;
    let clearedTimer;
    const diagnostics = loadDiagnostics({ query: () => new Promise(() => {}) }, {
        setTimeout(callback, delay) {
            assert.equal(delay, 1_000);
            onTimeout = callback;
            return 17;
        },
        clearTimeout(timer) {
            clearedTimer = timer;
        },
    });

    const result = diagnostics.describeConnectionFailure({ reason: 'timeout', phase: 'before-open', context: 'viewer' });
    onTimeout();
    const message = await result;

    assert.match(message, /could not report the local-network permission state/i);
    assert.equal(clearedTimer, 17);
});

test('non-timeout close diagnosis bounds an unresolved permission query and uses unknown-state guidance', async () => {
    let onTimeout;
    let clearedTimer;
    const diagnostics = loadDiagnostics({ query: () => new Promise(() => {}) }, {
        setTimeout(callback, delay) {
            assert.equal(delay, 1_000);
            onTimeout = callback;
            return 23;
        },
        clearTimeout(timer) {
            clearedTimer = timer;
        },
    });

    const diagnosis = diagnostics.describeConnectionFailure({
        phase: 'before-open',
        context: 'viewer',
        reason: 'connection',
    });
    onTimeout();
    const message = await diagnosis;

    assert.match(message, /browser could not report the local-network permission state/i);
    assert.match(message, /helper is running.*address and port.*same network.*firewall/i);
    assert.match(message, /browser shows a local-network permission request, allow it and retry/i);
    assert.doesNotMatch(message, /timeout/i);
    assert.equal(clearedTimer, 23);
});
