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

test('network permission checks use separate loopback and Wi-Fi permission names', async () => {
    for (const [target, expectedName] of [['local', 'local-network'], ['loopback', 'loopback-network']]) {
      for (const state of ['granted', 'denied', 'prompt']) {
        const queries = [];
        const diagnostics = loadDiagnostics({
            async query(descriptor) {
                queries.push(descriptor);
                return { state };
            },
        });

        assert.equal(await diagnostics.queryPermissionState(target), state);
        assert.equal(queries.length, 1);
        assert.equal(queries[0].name, expectedName);
        assert.deepEqual(Object.keys(queries[0]), ['name']);
        assert.notEqual(queries[0].name, 'local-network-access');
      }
    }
});

test('unsupported, unrecognized, and rejected permission queries safely return unknown', async () => {
    assert.equal(await loadDiagnostics(undefined).queryPermissionState(), 'unknown');
    assert.equal(await loadDiagnostics({}).queryPermissionState(), 'unknown');
    assert.equal(await loadDiagnostics({ query: async () => ({ state: 'prompt-with-limits' }) }).queryPermissionState(), 'unknown');
    assert.equal(await loadDiagnostics({ query: async () => { throw new Error('unsupported descriptor'); } }).queryPermissionState(), 'unknown');
});

test('denied Wi-Fi permission gives plain settings guidance', async () => {
    const diagnostics = loadDiagnostics({ query: async () => ({ state: 'denied' }) });
    const message = diagnostics.deniedMessage('local');

    assert.match(message, /blocked EC Lyrics from connecting to devices on this Wi-Fi network/i);
    assert.match(message, /site settings from the address bar, allow access, then try again/i);
    assert.doesNotMatch(message, /credential|subnet|private IP|helper address/i);
});

test('bootstrap failure identifies a blocked loopback prompt or an unavailable helper', async () => {
    const denied = loadDiagnostics({ query: async descriptor => ({ state: descriptor.name === 'loopback-network' ? 'denied' : 'granted' }) });
    const prompt = loadDiagnostics({ query: async () => ({ state: 'prompt' }) });
    const unknown = loadDiagnostics(undefined);

    const deniedMessage = await denied.describeBootstrapFailure();
    const promptMessage = await prompt.describeBootstrapFailure();
    const unknownMessage = await unknown.describeBootstrapFailure();
    assert.match(deniedMessage, /blocked EC Lyrics from connecting to devices on this computer/i);
    assert.match(deniedMessage, /site settings from the address bar, allow access, then try again/i);
    assert.match(promptMessage, /could not be found on this computer.*Open EC Lyrics Share/i);
    assert.match(promptMessage, /choose Allow/i);
    assert.match(unknownMessage, /could not be found on this computer.*Open EC Lyrics Share/i);
    for (const message of [deniedMessage, promptMessage, unknownMessage]) {
        assert.doesNotMatch(message, /credential|subnet|private IP|manual address/i);
    }
});

test('controller open-before-auth diagnosis uses simple retry guidance', async () => {
    const diagnostics = loadDiagnostics({ query: async () => ({ state: 'granted' }) });
    const message = await diagnostics.describeConnectionFailure({ phase: 'opened', context: 'controller' });

    assert.match(message, /EC Lyrics Share closed the connection before it was ready/i);
    assert.match(message, /Make sure it is open, then try again/i);
    assert.doesNotMatch(message, /credential|address|subnet/i);
});

test('timeout diagnostics distinguish permission states, connection phases, and contexts', async () => {
    const expectedStateGuidance = {
        denied: /blocked EC Lyrics from connecting to devices on this Wi-Fi network/i,
        granted: /Make sure both computers are on the same Wi-Fi and EC Lyrics Share is still open/i,
        prompt: /browser may still need permission to connect to devices on this Wi-Fi/i,
        unknown: /Make sure both computers are on the same Wi-Fi and EC Lyrics Share is still open/i,
    };
    const expectedPhaseGuidance = {
        'before-open': /did not respond in time/i,
        opened: /in time/i,
    };

    for (const permissionState of ['denied', 'granted', 'prompt', 'unknown']) {
        for (const phase of ['before-open', 'opened']) {
            for (const context of ['controller', 'viewer']) {
                const permissions = permissionState === 'unknown'
                    ? undefined
                    : { query: async () => ({ state: permissionState }) };
                const diagnostics = loadDiagnostics(permissions);
                const message = await diagnostics.describeConnectionFailure({ phase, context, reason: 'timeout' });

                const stateGuidance = permissionState === 'denied' && context === 'controller'
                    ? /blocked EC Lyrics from connecting to devices on this computer/i
                    : context === 'controller' && ['granted', 'unknown'].includes(permissionState)
                        ? /Make sure EC Lyrics Share is still open on this computer/i
                        : permissionState === 'prompt' && context === 'controller'
                            ? /permission to connect to EC Lyrics Share on this computer/i
                    : expectedStateGuidance[permissionState];
                assert.match(message, stateGuidance, `${permissionState}/${phase}/${context}`);
                assert.match(message, expectedPhaseGuidance[phase], `${permissionState}/${phase}/${context}`);
                if (permissionState === 'denied') assert.match(message, /Site settings/i);
                if (permissionState === 'prompt') assert.match(message, /site settings from the address bar, allow access, then try again/i);
                if (permissionState === 'unknown' && context === 'viewer') assert.match(message, /same Wi-Fi/i);
                if (phase === 'opened' && context === 'controller') assert.match(message, /connection was not ready in time/i);
                if (phase === 'opened' && context === 'viewer') {
                    assert.match(message, /shared prompt did not arrive in time/i);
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

    assert.match(message, /Make sure both computers are on the same Wi-Fi/i);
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

    assert.match(message, /Could not connect to the computer sharing this prompt/i);
    assert.match(message, /Make sure both computers are on the same Wi-Fi/i);
    assert.doesNotMatch(message, /timeout/i);
    assert.equal(clearedTimer, 23);
});
