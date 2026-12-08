const { writeFileSync } = require('node:fs');
const { resolve } = require('node:path');

const endpoint = process.env.EC_LYRICS_SHARE_ENDPOINT;
if (!endpoint) throw new Error('Set the EC_LYRICS_SHARE_ENDPOINT Actions variable before deploying the website.');

const url = new URL(endpoint);
if (url.protocol !== 'https:' || url.username || url.password
    || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('EC_LYRICS_SHARE_ENDPOINT must be an HTTPS origin.');
}
writeFileSync(resolve(__dirname, '../public/js/features/prompt-sharing/rtc-config.js'),
    `window.eclyricsPromptShareEndpoint = ${JSON.stringify(url.origin)};\n`);
