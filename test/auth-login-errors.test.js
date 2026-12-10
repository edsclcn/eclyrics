const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const loginSource = fs.readFileSync(
    path.resolve(__dirname, '../public/js/auth/login.js'),
    'utf8',
);

function makeElement() {
    const listeners = new Map();
    const attributes = new Map();
    const label = { textContent: 'Continue with Google' };
    const classes = new Map();
    return {
        hidden: false,
        disabled: false,
        textContent: '',
        classList: {
            toggle(name, force) { classes.set(name, force); },
            contains(name) { return classes.get(name) === true; },
        },
        addEventListener(name, listener) { listeners.set(name, listener); },
        setAttribute(name, value) { attributes.set(name, String(value)); },
        toggleAttribute(name, force) { attributes.set(name, Boolean(force)); },
        querySelector(selector) { return selector === '.auth-gate-google-btn__label' ? label : null; },
        click() { return listeners.get('click')?.({ preventDefault() {} }); },
        attributes,
        label,
    };
}

function makeHarness({ invokeError, credentialError, browserError, tauri = true } = {}) {
    const ids = ['auth-gate', 'app-shell', 'auth-sign-in-google', 'auth-error', 'auth-gate-status'];
    const elements = new Map(ids.map(id => [id, makeElement()]));
    const document = {
        readyState: 'complete',
        body: { classList: { toggle() {} } },
        documentElement: { classList: { contains: () => false }, dataset: {} },
        getElementById(id) { return elements.get(id) || null; },
        addEventListener() {},
    };
    const calls = [];
    const auth = {
        async setPersistence() {},
        async signInWithCredential() {
            if (credentialError) throw credentialError;
        },
        async signInWithPopup() {
            if (browserError) throw browserError;
        },
        async signInWithRedirect() {},
    };
    class GoogleAuthProvider {
        setCustomParameters() {}
        static credential(idToken) { return { idToken }; }
    }
    const firebaseAuth = Object.assign(() => auth, {
        Auth: { Persistence: { LOCAL: 'local' } },
        GoogleAuthProvider,
    });
    const window = {
        __eclyricsAuth: { ready: true, user: null },
        ...(tauri ? { __TAURI_INTERNALS__: {} } : {}),
        ...(tauri ? { __TAURI__: {
            core: {
                async invoke(command) {
                    calls.push(command);
                    if (invokeError) throw invokeError;
                    return 'google-id-token';
                },
            },
        } } : {}),
    };

    vm.runInNewContext(loginSource, { window, document, firebase: { auth: firebaseAuth } }, {
        filename: 'public/js/auth/login.js',
    });
    return { calls, elements };
}

test('desktop Google client configuration errors explain the missing OAuth setup safely', async () => {
    for (const code of ['GOOGLE_DESKTOP_CLIENT_ID_MISSING', 'GOOGLE_DESKTOP_CLIENT_SECRET_MISSING']) {
        const error = Object.assign(new Error(code), { code });
        const harness = makeHarness({ invokeError: error });

        await harness.elements.get('auth-sign-in-google').click();

        assert.deepEqual(harness.calls, ['google_desktop_sign_in']);
        assert.equal(
            harness.elements.get('auth-error').textContent,
            'This desktop app is missing its Google sign-in setup. Please install the latest version or contact support.',
            code,
        );
        assert.doesNotMatch(harness.elements.get('auth-error').textContent, /secret|client_secret/i);
    }
});

test('existing desktop timeout and cancellation errors keep their messages', async () => {
    const cases = [
        ['AUTH_CALLBACK_TIMEOUT', 'Google sign-in timed out. Finish the sign-in in your browser, then try again.'],
        ['auth/popup-closed-by-user', 'Sign-in was cancelled. Try again when you are ready.'],
    ];

    for (const [code, expectedMessage] of cases) {
        const harness = makeHarness({ invokeError: Object.assign(new Error(code), { code }) });
        await harness.elements.get('auth-sign-in-google').click();
        assert.equal(harness.elements.get('auth-error').textContent, expectedMessage, code);
    }
});

test('desktop Firebase credential failures include a support code', async () => {
    const error = Object.assign(new Error('invalid credential'), { code: 'auth/invalid-credential' });
    const harness = makeHarness({ credentialError: error });

    await harness.elements.get('auth-sign-in-google').click();

    assert.deepEqual(harness.calls, ['google_desktop_sign_in']);
    assert.equal(
        harness.elements.get('auth-error').textContent,
        'Google sign-in worked, but EC Lyrics couldn’t verify the account with Firebase. Contact support and share code auth/invalid-credential.',
    );
});

test('desktop Google token failures show safe configuration and retry guidance', async () => {
    const cases = [
        [
            'GOOGLE_OAUTH_CONFIGURATION_FAILED',
            'Google sign-in needs a configuration fix. Contact support and share code GOOGLE_OAUTH_CONFIGURATION_FAILED.',
        ],
        [
            'GOOGLE_AUTHORIZATION_CODE_REJECTED',
            'Google rejected the sign-in response. Start again and try once more.',
        ],
    ];

    for (const [code, expectedMessage] of cases) {
        const harness = makeHarness({ invokeError: Object.assign(new Error(code), { code }) });
        await harness.elements.get('auth-sign-in-google').click();
        assert.equal(harness.elements.get('auth-error').textContent, expectedMessage, code);
    }
});

test('desktop token exchange displays a safe Google error description', async () => {
    const code = 'GOOGLE_TOKEN_EXCHANGE_REJECTED:invalid_request|Invalid request from Google (400): try again';
    const harness = makeHarness({ invokeError: Object.assign(new Error(code), { code }) });

    await harness.elements.get('auth-sign-in-google').click();

    assert.equal(
        harness.elements.get('auth-error').textContent,
        'Google couldn’t verify the sign-in response (invalid_request). Try again, or contact support and share code GOOGLE_TOKEN_EXCHANGE_REJECTED (invalid_request). Google’s message: Invalid request from Google (400): try again.',
    );
});

test('desktop sign-in detail accepts 180 characters and ignores over-limit details', async () => {
    const baseMessage = 'Google couldn’t verify the sign-in response (invalid_request). Try again, or contact support and share code GOOGLE_TOKEN_EXCHANGE_REJECTED (invalid_request).';
    const atLimit = 'A'.repeat(180);
    const acceptedCode = `GOOGLE_TOKEN_EXCHANGE_REJECTED:invalid_request|${atLimit}`;
    const accepted = makeHarness({ invokeError: Object.assign(new Error(acceptedCode), { code: acceptedCode }) });
    await accepted.elements.get('auth-sign-in-google').click();
    assert.equal(accepted.elements.get('auth-error').textContent, `${baseMessage} Google’s message: ${atLimit}.`);

    const overLimit = `${atLimit}A`;
    const rejectedCode = `GOOGLE_TOKEN_EXCHANGE_REJECTED:invalid_request|${overLimit}`;
    const rejected = makeHarness({ invokeError: Object.assign(new Error(rejectedCode), { code: rejectedCode }) });
    await rejected.elements.get('auth-sign-in-google').click();
    assert.equal(rejected.elements.get('auth-error').textContent, baseMessage);
});

test('desktop sign-in falls back when Google detail is missing or malformed', async () => {
    const baseMessage = 'Google couldn’t verify the sign-in response (invalid_request). Try again, or contact support and share code GOOGLE_TOKEN_EXCHANGE_REJECTED (invalid_request).';
    for (const detail of [null, '', '<script>alert(1)</script>\n']) {
        const code = `GOOGLE_TOKEN_EXCHANGE_REJECTED:invalid_request${detail === null ? '' : `|${detail}`}`;
        const harness = makeHarness({ invokeError: Object.assign(new Error(code), { code }) });
        await harness.elements.get('auth-sign-in-google').click();
        assert.equal(harness.elements.get('auth-error').textContent, baseMessage, String(detail));
    }
});

test('browser sign-in keeps the existing generic failure message', async () => {
    const error = Object.assign(new Error('invalid credential'), { code: 'auth/invalid-credential' });
    const harness = makeHarness({ browserError: error, tauri: false });

    await harness.elements.get('auth-sign-in-google').click();

    assert.deepEqual(harness.calls, []);
    assert.equal(
        harness.elements.get('auth-error').textContent,
        'We couldn’t sign you in. Please try again or contact support.',
    );
});
