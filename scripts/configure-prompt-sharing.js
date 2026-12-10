const { mkdirSync, writeFileSync } = require('node:fs');
const { dirname, resolve } = require('node:path');

const endpoint = process.env.EC_LYRICS_SHARE_ENDPOINT;
const args = process.argv.slice(2);
const optional = args.includes('--optional');
const outputIndex = args.indexOf('--output');
const outputPath = outputIndex >= 0 ? args[outputIndex + 1] : null;
if (outputIndex >= 0 && (!outputPath || outputPath.startsWith('--'))) {
    throw new Error('Provide a file path after --output.');
}

if (!endpoint) {
    if (optional) {
        console.info('EC_LYRICS_SHARE_ENDPOINT is not set; keeping the default prompt-sharing endpoint.');
        process.exit(0);
    }
    throw new Error('Set EC_LYRICS_SHARE_ENDPOINT to configure prompt sharing.');
}

const url = new URL(endpoint);
if (url.protocol !== 'https:' || url.username || url.password
    || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('EC_LYRICS_SHARE_ENDPOINT must be an HTTPS origin.');
}
const output = outputPath
    ? resolve(process.cwd(), outputPath)
    : resolve(__dirname, '../public/js/features/prompt-sharing/rtc-config.js');
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, `window.eclyricsPromptShareEndpoint = ${JSON.stringify(url.origin)};\n`);
