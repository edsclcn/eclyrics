const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { resolve } = require('node:path');

const installerPath = process.env.WINDOWS_INSTALLER_PATH;
if (!installerPath || !existsSync(installerPath)) {
    throw new Error('A published Windows installer is required to enable its download link.');
}

const endpoint = process.env.EC_LYRICS_SHARE_ENDPOINT;
if (!endpoint) throw new Error('Set EC_LYRICS_SHARE_ENDPOINT before enabling the Windows download link.');

const url = new URL(endpoint);
if (url.protocol !== 'https:' || url.username || url.password
    || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('EC_LYRICS_SHARE_ENDPOINT must be an HTTPS origin.');
}

const downloadsPath = resolve(__dirname, '../public/downloads.html');
let html = readFileSync(downloadsPath, 'utf8');
const slot = '<!-- WINDOWS_DOWNLOAD_SLOT -->\n                    <span>Coming soon</span>';
if (!html.includes(slot)) throw new Error('Windows download slot is missing from public/downloads.html.');

const download = `${url.origin}/downloads/windows`;
const link = `<a class="downloads-platform__download" href="${download}">Download for Windows 10/11</a>\n                    <span>Windows 10/11 x64 installer</span>`;
html = html.replace(slot, link);
html = html.replace('id="desktop-app-title">EC Lyrics Desktop</h2>\n            <p id="desktop-app-download-status">Windows 10/11 is being prepared. Apple silicon Mac is also in progress.</p>',
    'id="desktop-app-title">EC Lyrics Desktop</h2>\n            <p id="desktop-app-download-status">Download the Windows 10/11 installer. The Apple silicon Mac version is still being prepared.</p>');
html = html.replace('<span class="downloads-status">Work in progress</span>',
    '<span class="downloads-status">Windows available</span>');
writeFileSync(downloadsPath, html);
