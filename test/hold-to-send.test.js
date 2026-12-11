const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('Text Lyrics has no hold-to-send pointer path, indicator, or help copy', () => {
    const editor = read('public/js/features/editor/index.js');
    const html = read('public/modules/text-lyrics.html');
    const css = read('public/assets/css/index.css');

    assert.doesNotMatch(editor, /TEXT_BLOCK_SEND_HOLD|pendingTextBlockSend|textarea-send-hold-indicator|initTextBlockHoldSend/);
    assert.doesNotMatch(editor, /addEventListener\(['"]pointerdown['"][\s\S]{0,500}sendPrompt/,
        'pointerdown should never invoke the Text prompter send path');
    assert.doesNotMatch(html, /Hold to send|Click and hold/i);
    assert.doesNotMatch(css, /textarea-send-hold-indicator|--send-hold-progress/);
    assert.match(html, /id="send-prompter-btn"[\s\S]*?preview-send-btn-label">Broadcast/);
});

test('Text keyboard send entry opens the unified Broadcast chooser', () => {
    const editor = read('public/js/features/editor/index.js');
    const prompter = read('public/js/features/prompter/prompter.js');
    const sharing = read('public/js/features/prompt-sharing/session.js');
    const sendFunction = editor.match(/function sendActiveBlockToPrompter\(\)\s*\{[\s\S]*?\n\}/)?.[0] || '';

    assert.match(sendFunction, /window\.eclyricsOpenTextBroadcast\?\.\(\)/,
        'the Text keyboard send action routes to the Broadcast chooser');
    assert.match(editor, /case 'send':\s*sendActiveBlockToPrompter\(\);/,
        'the Text controller handles the keyboard send message');
    assert.match(prompter, /case 'send':[\s\S]*?notifyOpenerWorkspaceShortcut\('send'\)/,
        'the Text prompter sends its keyboard action back to the controller');
    assert.match(sharing, /elements\.open\.addEventListener\('click',\s*openDialog\)/,
        'the visible Text Broadcast button opens the same chooser');
});

test('hold-to-scroll remains available in Text Lyrics', () => {
    const shortcuts = read('public/js/features/prompter/prompter-shortcuts.js');

    assert.match(shortcuts, /id:\s*'manualScroll'[\s\S]*?codes:\s*\['ArrowUp',\s*'ArrowDown'\][\s\S]*?allowRepeat:\s*true/);
});
