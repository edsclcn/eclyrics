import { relaunch } from '@tauri-apps/plugin-process';
import { check } from '@tauri-apps/plugin-updater';

const STARTUP_DELAY_MS = 4000;
const CHECK_TIMEOUT_MS = 15000;

function isDesktopController() {
    if (!window.__TAURI_INTERNALS__ || !window.__TAURI__?.core?.invoke) return false;

    try {
        return window.__TAURI__.webviewWindow.getCurrentWebviewWindow().label === 'main';
    } catch {
        return false;
    }
}

function showUpdateReady(update) {
    const notice = document.createElement('section');
    notice.setAttribute('role', 'status');
    notice.setAttribute('aria-live', 'polite');
    notice.className = 'eclyrics-update-notice';

    const message = document.createElement('p');
    message.textContent = `EC Lyrics ${update.version} is ready to install.`;

    const actions = document.createElement('div');
    actions.className = 'eclyrics-update-notice__actions';

    const laterButton = document.createElement('button');
    laterButton.type = 'button';
    laterButton.textContent = 'Later';

    const installButton = document.createElement('button');
    installButton.type = 'button';
    installButton.className = 'eclyrics-update-notice__install';
    installButton.textContent = 'Install and restart';

    const style = document.createElement('style');
    style.textContent = `
        .eclyrics-update-notice {
            position: fixed;
            z-index: 10000;
            top: 1rem;
            right: 1rem;
            display: flex;
            align-items: center;
            gap: 1rem;
            max-width: min(34rem, calc(100vw - 2rem));
            padding: 0.75rem 0.9rem;
            border: 1px solid var(--border, #cbd5e1);
            border-radius: 0.75rem;
            background: var(--card, #fff);
            color: var(--foreground, #172033);
            box-shadow: 0 12px 32px rgb(0 0 0 / 18%);
            font: 500 0.85rem/1.4 system-ui, sans-serif;
        }
        .eclyrics-update-notice p { margin: 0; }
        .eclyrics-update-notice__actions { display: flex; gap: 0.45rem; flex: 0 0 auto; }
        .eclyrics-update-notice button {
            min-height: 2.2rem;
            padding: 0.4rem 0.65rem;
            border: 1px solid var(--border, #cbd5e1);
            border-radius: 0.45rem;
            background: transparent;
            color: inherit;
            font: inherit;
            cursor: pointer;
        }
        .eclyrics-update-notice button:disabled { cursor: wait; opacity: 0.65; }
        .eclyrics-update-notice .eclyrics-update-notice__install {
            border-color: var(--blue-mid, #2563eb);
            background: var(--blue-mid, #2563eb);
            color: #fff;
        }
        @media (max-width: 520px) {
            .eclyrics-update-notice { left: 1rem; align-items: flex-start; flex-direction: column; }
        }
    `;

    actions.append(laterButton, installButton);
    notice.append(message, actions);
    document.head.append(style);
    document.body.append(notice);

    laterButton.addEventListener('click', () => {
        void update.close().catch(() => {});
        notice.remove();
        style.remove();
    }, { once: true });

    installButton.addEventListener('click', async () => {
        installButton.disabled = true;
        laterButton.disabled = true;
        installButton.textContent = 'Installing…';

        try {
            const platform = navigator.userAgentData?.platform || navigator.platform;
            await update.install({ restartAfterInstall: true });
            // Windows restarts through the installer; macOS needs an explicit relaunch.
            if (!/^win/i.test(platform)) await relaunch();
        } catch (error) {
            console.error('EC Lyrics desktop update installation failed:', error);
            installButton.disabled = false;
            laterButton.disabled = false;
            installButton.textContent = 'Try again';
        }
    });
}

async function checkForDesktopUpdate() {
    if (!isDesktopController()) return;

    try {
        const update = await check({ timeout: CHECK_TIMEOUT_MS });
        if (!update) return;

        await update.download();
        showUpdateReady(update);
    } catch (error) {
        // A missing signing key, no network, or no published release must not
        // interrupt sign-in or lyric presentation.
        console.info('EC Lyrics desktop update check was skipped:', error);
    }
}

if (isDesktopController()) {
    window.setTimeout(() => void checkForDesktopUpdate(), STARTUP_DELAY_MS);
}
