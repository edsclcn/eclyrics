const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function section(source, start, end) {
    const startAt = source.indexOf(start);
    assert.notEqual(startAt, -1, `expected ${start}`);
    const endAt = source.indexOf(end, startAt + start.length);
    assert.notEqual(endAt, -1, `expected ${end} after ${start}`);
    return source.slice(startAt, endAt);
}

test('Text NDI uses the controller preview and starts without opening the external prompt', () => {
    const source = read('public/js/features/prompt-sharing/session.js');
    const start = section(source, 'async function startNdiOutput()', 'async function stopNdiOutput(');
    const apply = section(source, 'async function applySelectedOutputs()', 'window.addEventListener(\'eclyrics-ndi-output-closed\'');

    assert.match(start, /eclyricsPrepareTextNdiPreview/);
    assert.match(start, /getElementById\('preview-viewfinder-stage'\)/);
    assert.match(start, /startNdiOutput\('text',[\s\S]*?'controller'\)/);
    assert.match(start, /kind:\s*'text',[\s\S]*?stage,/);
    assert.doesNotMatch(start, /openTextOutput|eclyricsEnsureTextOutput|isTextOutputOpen/);
    assert.match(apply, /if\s*\(elements\.externalSelected\.checked[\s\S]*?openExternalDisplay\(\)/);
    assert.match(apply, /if\s*\(elements\.ndiSelected\.checked[\s\S]*?startNdiOutput\(\)/);
});

test('Image NDI renders the controller preview at the exporter 30 fps default without opening a prompt', () => {
    const source = read('public/js/features/image-lyrics/index.js');
    const start = section(source, 'async function startImageNdiOutput()', 'async function stopImageNdiOutput(');

    assert.match(source.slice(0, source.indexOf('async function startImageNdiOutput()')), /stage=\$\('image-lyrics-preview-stage'\)/);
    assert.match(start, /startNdiOutput\('image',[\s\S]*?'controller'\)/);
    assert.match(start, /exporterApi\.create\(\{kind:'image',stage/);
    assert.match(start, /start\(async\(pixels,dimensions\)=>/);
    assert.doesNotMatch(start, /\bopen\(\)|isImageOutputOpen\(\)/);
    assert.match(read('public/js/core/ndi-frame-exporter.js'), /const MAX_FPS\s*=\s*30/);
});

test('Video NDI renders the existing controller preview and does not open the external prompt', () => {
    const source = read('public/js/features/video-lyrics/output.js');
    const start = section(source, 'async function startVideoNdiOutput()', 'async function stopVideoNdiOutput(');

    assert.match(source, /getElementById\('video-lyrics-preview-stage'\)/);
    assert.match(start, /startNdiOutput\('video',[\s\S]*?'controller'\)/);
    assert.match(start, /kind:\s*'video',[\s\S]*?stage:\s*previewHost/);
    assert.match(start, /\.start\(async \(pixels, dimensions\) =>[\s\S]*?\}, \{ fps: 30 \}\)/);
    assert.doesNotMatch(start, /openOutputWindow|isVideoOutputOpen|openExternalDisplay/);
});

test('the Text+Video sync path can keep independent Text and Video NDI outputs active', () => {
    const text = read('public/js/features/prompt-sharing/session.js');
    const video = read('public/js/features/video-lyrics/output.js');
    const bridge = read('public/js/core/tauri-bridge.js');

    assert.match(text, /startNdiOutput\('text',[\s\S]*?'controller'\)/);
    assert.match(video, /startNdiOutput\('video',[\s\S]*?'controller'\)/);
    assert.match(bridge, /const ndiSessions = new Map\(\)/);
    assert.match(bridge, /activeNdiFrameSessionIds = new Map\(\)/);
    assert.match(bridge, /ndiSessions\.get\(kind\)/);
    assert.match(bridge, /ndiSharedFrameBuffers\.get\(sessionId\)/);
});
