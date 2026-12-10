/**
 * Login gate UI — blocks the main app until the user signs in with Google.
 * Depends on auth.js for Firebase Auth state and eclyrics-auth-changed events.
 */
(function () {
    const gate = document.getElementById('auth-gate');
    const appShell = document.getElementById('app-shell');
    const btnSignIn = document.getElementById('auth-sign-in-google');
    const authErrorEl = document.getElementById('auth-error');
    const statusEl = document.getElementById('auth-gate-status');
    const themeBtn = document.getElementById('auth-gate-theme-toggle');

    let signInInProgress = false;

    function getAuthErrorCode(err) {
        if (typeof err === 'string') return err;
        return err && typeof err.code === 'string' ? err.code : null;
    }

    function formatAuthError(err) {
        const errorCode = typeof err === 'string' ? err : err && (err.code || err.message);
        if (errorCode === 'AUTH_CANCELLED' || (err && err.code === 'auth/popup-closed-by-user')) {
            return 'Sign-in was cancelled. Try again when you are ready.';
        }
        if (errorCode === 'GOOGLE_DESKTOP_CLIENT_ID_MISSING') {
            return 'This desktop build is missing its Google Desktop OAuth configuration. Rebuild it with that configuration before signing in.';
        }
        if (errorCode === 'AUTH_CALLBACK_TIMEOUT') {
            return 'Google sign-in timed out. Please try again.';
        }
        if (err && err.code === 'auth/unauthorized-domain') {
            return 'Sign-in is unavailable from this site. Please contact support.';
        }
        return 'We couldn’t sign you in. Please try again or contact support.';
    }

    function formatDesktopAuthError(err) {
        const fullErrorCode = getAuthErrorCode(err);
        const errorText = typeof fullErrorCode === 'string' ? fullErrorCode : '';
        const detailSeparator = errorText.indexOf('|');
        const errorCodeText = detailSeparator === -1
            ? errorText
            : errorText.slice(0, detailSeparator);
        const providerDetailText = detailSeparator === -1
            ? null
            : errorText.slice(detailSeparator + 1);
        const [errorCode, providerCode] = typeof fullErrorCode === 'string'
            ? errorCodeText.split(':', 2)
            : [fullErrorCode, null];
        const providerDetail = providerDetailText
            && providerDetailText.length <= 180
            && /^[A-Za-z0-9 .,():/_-]+$/.test(providerDetailText)
            ? providerDetailText
            : null;
        const messages = {
            AUTH_CANCELLED: 'Sign-in was cancelled. Try again when you are ready.',
            GOOGLE_DESKTOP_CLIENT_ID_MISSING: 'This desktop app is missing its Google sign-in setup. Please install the latest version or contact support.',
            GOOGLE_DESKTOP_CLIENT_SECRET_MISSING: 'This desktop app is missing its Google sign-in setup. Please install the latest version or contact support.',
            SYSTEM_BROWSER_OPEN_FAILED: 'We couldn’t open your browser. Check that Brave or another browser opens, then try again.',
            AUTH_CALLBACK_TIMEOUT: 'Google sign-in timed out. Finish the sign-in in your browser, then try again.',
            AUTH_CALLBACK_FAILED: 'The app couldn’t receive Google’s sign-in response. Reopen EC Lyrics and try again.',
            GOOGLE_AUTH_PROVIDER_FAILED: 'Google couldn’t complete sign-in. Try again, or contact support if it keeps happening.',
            GOOGLE_TOKEN_NETWORK_FAILED: 'EC Lyrics couldn’t reach Google. Check your internet connection and try again.',
            GOOGLE_OAUTH_CONFIGURATION_FAILED: 'Google sign-in needs a configuration fix. Contact support and share code GOOGLE_OAUTH_CONFIGURATION_FAILED.',
            GOOGLE_AUTHORIZATION_CODE_REJECTED: 'Google rejected the sign-in response. Start again and try once more.',
            GOOGLE_TOKEN_EXCHANGE_REJECTED: 'Google couldn’t verify the sign-in response. Try again, or contact support if it keeps happening.',
            GOOGLE_TOKEN_RESPONSE_INVALID: 'Google returned an unreadable sign-in response. Try again, or contact support if it keeps happening.',
            GOOGLE_ID_TOKEN_MISSING: 'Google didn’t return the sign-in information EC Lyrics needs. Try again, or contact support if it keeps happening.',
            GOOGLE_ID_TOKEN_NONCE_MISMATCH: 'Google’s sign-in response couldn’t be verified. Start again and try once more.',
            'auth/invalid-credential': 'Google sign-in worked, but EC Lyrics couldn’t verify the account with Firebase. Contact support and share code auth/invalid-credential.',
            'auth/invalid-idp-response': 'Google sign-in worked, but EC Lyrics couldn’t verify the account with Firebase. Contact support and share code auth/invalid-idp-response.',
            'auth/operation-not-allowed': 'Google sign-in isn’t enabled for EC Lyrics yet. Contact support and share code auth/operation-not-allowed.',
            'auth/network-request-failed': 'EC Lyrics couldn’t reach Firebase. Check your internet connection and try again.',
            'auth/unauthorized-domain': 'This app isn’t approved to sign in with Firebase. Contact support and share code auth/unauthorized-domain.',
            'auth/invalid-api-key': 'EC Lyrics sign-in is not configured correctly. Contact support and share code auth/invalid-api-key.',
            'auth/app-not-authorized': 'EC Lyrics sign-in is not configured correctly. Contact support and share code auth/app-not-authorized.',
            'auth/too-many-requests': 'There have been too many sign-in attempts. Wait a few minutes, then try again.',
            'auth/user-disabled': 'This account can’t sign in right now. Contact support for help.',
            'auth/account-exists-with-different-credential': 'This email is already linked to another sign-in method. Contact support for help.',
        };

        if (providerCode && /^[a-z0-9_]{1,48}$/.test(providerCode)) {
            if (errorCode === 'GOOGLE_OAUTH_CONFIGURATION_FAILED') {
                return `Google sign-in setup needs a fix. Contact support and share code ${errorCode} (${providerCode}).`;
            }
            if (errorCode === 'GOOGLE_AUTHORIZATION_CODE_REJECTED') {
                return `Google rejected the sign-in response (${providerCode}). Start again, and if it keeps happening, contact support and share code ${errorCode} (${providerCode}).`;
            }
            if (errorCode === 'GOOGLE_TOKEN_EXCHANGE_REJECTED') {
                const detail = providerDetail ? ` Google’s message: ${providerDetail}.` : '';
                return `Google couldn’t verify the sign-in response (${providerCode}). Try again, or contact support and share code ${errorCode} (${providerCode}).${detail}`;
            }
        }

        if (errorCode === 'GOOGLE_TOKEN_EXCHANGE_REJECTED' && providerDetail) {
            return `${messages[errorCode]} Google’s message: ${providerDetail}.`;
        }

        if (errorCode && messages[errorCode]) return messages[errorCode];
        if (typeof errorCode === 'string' && /^[A-Za-z0-9_./:-]{1,80}$/.test(errorCode)) {
            return `We couldn’t sign you in. Please try again. If it keeps happening, tell support code ${errorCode}.`;
        }
        return 'We couldn’t sign you in. Please try again or contact support.';
    }

    function logDesktopAuthFailure(err) {
        const errorCode = getAuthErrorCode(err);
        if (errorCode && /^[A-Za-z0-9_./:-]{1,80}$/.test(errorCode)) {
            console.error('eclyrics: desktop sign-in failed', errorCode);
            return;
        }
        console.error('eclyrics: desktop sign-in failed with an unknown error code');
    }

    function isTauriDesktop() {
        return Boolean(window.__TAURI_INTERNALS__ && window.__TAURI__?.core?.invoke);
    }

    function shouldShowAuthGate() {
        const auth = window.__eclyricsAuth || {};
        return signInInProgress || !auth.ready || !auth.user;
    }

    function setSignInButtonLoading(loading) {
        if (!btnSignIn) return;
        btnSignIn.classList.toggle('auth-gate-google-btn--loading', loading);
        btnSignIn.setAttribute('aria-busy', loading ? 'true' : 'false');
        const label = btnSignIn.querySelector('.auth-gate-google-btn__label');
        if (label) {
            label.textContent = loading ? 'Opening Google sign-in…' : 'Continue with Google';
        }
    }

    function updateGateStatus() {
        const auth = window.__eclyricsAuth || {};
        if (!statusEl) return;

        if (signInInProgress) {
            statusEl.textContent = 'Complete sign-in in the Google window, then return here.';
            return;
        }
        if (!auth.ready) {
            statusEl.textContent = 'Checking session…';
            return;
        }
        if (!auth.user) {
            statusEl.textContent = 'Sign in required to open the lyrics workspace.';
            return;
        }
        statusEl.textContent = '';
    }

    function syncSignInButtonState() {
        if (!btnSignIn) return;
        const auth = window.__eclyricsAuth || {};
        btnSignIn.disabled = !auth.ready || signInInProgress;
    }

    function showAuthGate(visible) {
        document.body.classList.toggle('auth-gate-open', visible);

        if (gate) {
            gate.hidden = !visible;
            gate.classList.toggle('auth-gate--hidden', !visible);
            gate.setAttribute('aria-hidden', visible ? 'false' : 'true');
        }

        if (appShell) {
            appShell.classList.toggle('app-shell--gated', visible);
            appShell.toggleAttribute('inert', visible);
            appShell.setAttribute('aria-hidden', visible ? 'true' : 'false');
        }

        updateGateStatus();
        syncSignInButtonState();
    }

    function onAuthChanged() {
        showAuthGate(shouldShowAuthGate());
    }

    function syncGateThemeToggle() {
        if (!themeBtn) return;
        const dark = document.documentElement.classList.contains('dark');
        const icon = themeBtn.querySelector('i');
        const modeLabel = dark ? 'Light mode' : 'Dark mode';
        themeBtn.setAttribute('aria-pressed', dark ? 'true' : 'false');
        themeBtn.setAttribute('aria-label', modeLabel);
        themeBtn.title = modeLabel;
        if (icon) icon.className = dark ? 'fa-solid fa-sun' : 'fa-solid fa-moon';
    }

    document.addEventListener('eclyrics-auth-changed', onAuthChanged);

    if (themeBtn) {
        themeBtn.addEventListener('click', () => {
            const dark = document.documentElement.classList.toggle('dark');
            localStorage.setItem('eclyrics-theme', dark ? 'dark' : 'light');
            document.documentElement.dataset.theme = dark ? 'dark' : 'light';
            syncGateThemeToggle();
        });
        syncGateThemeToggle();
    }

    if (btnSignIn) {
        btnSignIn.addEventListener('click', async () => {
            if (signInInProgress || btnSignIn.disabled) return;

            if (typeof firebase === 'undefined' || typeof firebase.auth !== 'function') {
                if (authErrorEl) authErrorEl.textContent = 'Sign-in is temporarily unavailable. Please try again later.';
                return;
            }

            const auth = firebase.auth();
            const provider = new firebase.auth.GoogleAuthProvider();
            provider.setCustomParameters({ prompt: 'select_account' });

            signInInProgress = true;
            if (authErrorEl) authErrorEl.textContent = '';
            setSignInButtonLoading(true);
            showAuthGate(true);

            let keepSignInPending = false;
            try {
                await auth.setPersistence(firebase.auth.Auth.Persistence.LOCAL);
                if (isTauriDesktop()) {
                    const idToken = await window.__TAURI__.core.invoke('google_desktop_sign_in');
                    const credential = firebase.auth.GoogleAuthProvider.credential(idToken);
                    await auth.signInWithCredential(credential);
                } else {
                    await auth.signInWithPopup(provider);
                }
                if (authErrorEl) authErrorEl.textContent = '';
            } catch (err) {
                if (!isTauriDesktop() && err && err.code === 'auth/popup-blocked') {
                    try {
                        keepSignInPending = true;
                        await auth.signInWithRedirect(provider);
                    } catch (e2) {
                        keepSignInPending = false;
                        if (authErrorEl) authErrorEl.textContent = formatAuthError(e2);
                    }
                    return;
                }
                if (err && err.code === 'auth/popup-closed-by-user') {
                    if (authErrorEl) authErrorEl.textContent = 'Sign-in was cancelled. Try again when you are ready.';
                    return;
                }
                const desktopSignIn = isTauriDesktop();
                if (desktopSignIn) logDesktopAuthFailure(err);
                if (authErrorEl) {
                    authErrorEl.textContent = desktopSignIn ? formatDesktopAuthError(err) : formatAuthError(err);
                }
            } finally {
                if (!keepSignInPending) {
                    signInInProgress = false;
                    setSignInButtonLoading(false);
                    onAuthChanged();
                }
            }
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', onAuthChanged);
    } else {
        onAuthChanged();
    }
})();
