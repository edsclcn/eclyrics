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

function makeHarness(error) {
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
        async signInWithCredential() {},
        async signInWithPopup() {},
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
        __TAURI_INTERNALS__: {},
        __TAURI__: {
            core: {
                async invoke(command) {
                    calls.push(command);
                    throw error;
                },
            },
        },
    };

    vm.runInNewContext(loginSource, { window, document, firebase: { auth: firebaseAuth } }, {
        filename: 'public/js/auth/login.js',
    });
    return { calls, elements };
}

test('desktop Google client configuration error explains the missing OAuth setup', async () => {
    const error = Object.assign(new Error('desktop client id is missing'), {
        code: 'GOOGLE_DESKTOP_CLIENT_ID_MISSING',
    });
    const harness = makeHarness(error);

    await harness.elements.get('auth-sign-in-google').click();

    assert.deepEqual(harness.calls, ['google_desktop_sign_in']);
    assert.equal(
        harness.elements.get('auth-error').textContent,
        'This desktop build is missing its Google Desktop OAuth configuration. Rebuild it with that configuration before signing in.',
    );
});

test('existing desktop timeout and cancellation errors keep their messages', async () => {
    const cases = [
        ['AUTH_CALLBACK_TIMEOUT', 'Google sign-in timed out. Please try again.'],
        ['auth/popup-closed-by-user', 'Sign-in was cancelled. Try again when you are ready.'],
    ];

    for (const [code, expectedMessage] of cases) {
        const harness = makeHarness(Object.assign(new Error(code), { code }));
        await harness.elements.get('auth-sign-in-google').click();
        assert.equal(harness.elements.get('auth-error').textContent, expectedMessage, code);
    }
});
