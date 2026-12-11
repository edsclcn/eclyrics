const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('Image Lyrics has no hold-to-send pointer path, indicator, or help copy', () => {
    const editor = read('public/js/features/image-lyrics/index.js');
    const html = read('public/modules/image-lyrics.html');
    const css = read('public/assets/css/image-lyrics.css');

    assert.doesNotMatch(editor, /IMAGE_SEND_HOLD|pendingImageSendHold|image-lyrics-send-hold-indicator|initImageBlockHoldSend/);
    assert.doesNotMatch(editor, /addEventListener\(['"]pointerdown['"][\s\S]{0,500}open\(/,
        'pointerdown should never open or send the Image prompt');
    assert.doesNotMatch(html, /Hold to send|Click and hold/i);
    assert.doesNotMatch(css, /image-lyrics-send-hold-indicator|--image-send-hold-progress/);
    assert.match(html, /id="image-lyrics-send"[^>]*>[\s\S]*?preview-send-btn-label">Broadcast/);
});

test('Image Lyrics Backquote shortcut opens the unified Broadcast chooser', () => {
    const editor = read('public/js/features/image-lyrics/index.js');
    const handler = editor.match(/document\.addEventListener\('keydown',[\s\S]*?\n\}, true\);/)?.[0] || '';

    assert.match(handler, /event\.code === 'Backquote'\) action = 'send'/);
    assert.match(handler, /if \(action === 'send'\) openImageShareDialog\(\);/,
        'Backquote opens the chooser instead of opening an output window directly');
    assert.doesNotMatch(handler, /if \(action === 'send'\) open\(\)/);
});

test('ordinary Image Lyrics block selection, file selection, and hold-to-scroll behavior remain', () => {
    const editor = read('public/js/features/image-lyrics/index.js');
    const shortcuts = read('public/js/features/prompter/prompter-shortcuts.js');

    assert.match(editor, /a\.onclick=e=>\{if\(e\.target\.closest\('button,label,input'\)\)return;choose\(i\)\}/);
    assert.match(editor, /input\.type='file';input\.accept='image\/\*'/);
    assert.match(shortcuts, /id:\s*'manualScroll'[\s\S]*?codes:\s*\['ArrowUp',\s*'ArrowDown'\][\s\S]*?allowRepeat:\s*true/);
});
