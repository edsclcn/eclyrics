const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

test('signaling worker permits configured production origins', async () => {
    const { isAllowedOrigin } = await import('../signaling-worker/src/origin.mjs');
    assert.equal(isAllowedOrigin('https://eclyrics.web.app', 'https://eclyrics.web.app,https://eclyrics.firebaseapp.com'), true);
    assert.equal(isAllowedOrigin('https://eclyrics.firebaseapp.com', 'https://eclyrics.web.app,https://eclyrics.firebaseapp.com'), true);
});

test('signaling worker permits only the configured Firebase preview channel pattern', async () => {
    const { isAllowedOrigin } = await import('../signaling-worker/src/origin.mjs');
    assert.equal(isAllowedOrigin('https://eclyrics--desktop-app-review-9f0egjhg.web.app'), true);
    assert.equal(isAllowedOrigin('http://eclyrics--desktop-app-review-9f0egjhg.web.app'), false);
    assert.equal(isAllowedOrigin('https://eclyrics--other-channel-9f0egjhg.web.app'), false);
    assert.equal(isAllowedOrigin('https://evil-eclyrics--desktop-app-review-9f0egjhg.web.app'), false);
});

test('signaling worker allows only the exact supported Tauri origins', async () => {
    const { isAllowedOrigin } = await import('../signaling-worker/src/origin.mjs');
    const config = fs.readFileSync(path.join(__dirname, '../signaling-worker/wrangler.toml'), 'utf8');
    const configuredOrigins = /ALLOWED_ORIGINS = "([^"]+)"/.exec(config)?.[1] || '';

    assert.ok(configuredOrigins.includes('http://tauri.localhost'));
    assert.ok(configuredOrigins.includes('tauri://localhost'));
    assert.equal(isAllowedOrigin('http://tauri.localhost', configuredOrigins), true);
    assert.equal(isAllowedOrigin('tauri://localhost', configuredOrigins), true);
    assert.equal(isAllowedOrigin('https://tauri.localhost', configuredOrigins), false);
    assert.equal(isAllowedOrigin('http://tauri.localhost.evil.test', configuredOrigins), false);
    assert.equal(isAllowedOrigin('', configuredOrigins), false);
});
