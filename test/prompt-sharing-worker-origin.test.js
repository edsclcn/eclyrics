const assert = require('node:assert/strict');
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
