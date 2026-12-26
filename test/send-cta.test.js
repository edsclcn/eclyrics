const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const repoRoot = path.resolve(__dirname, '..');
const editorSource = fs.readFileSync(path.join(repoRoot, 'public/js/features/editor/index.js'), 'utf8');
const imageSource = fs.readFileSync(path.join(repoRoot, 'public/js/features/image-lyrics/index.js'), 'utf8');

function sourceFunction(source, declaration, nextDeclaration) {
    const start = source.indexOf(declaration);
    const end = source.indexOf(nextDeclaration, start);
    assert.ok(start >= 0 && end > start, `expected ${declaration}`);
    return source.slice(start, end);
}

function createBroadcastButton() {
    const label = {};
    const classes = new Set();
    const attributes = {};
    return {
        label, classes, attributes,
        classList: {
            toggle(name, value) { if (value) classes.add(name); else classes.delete(name); },
        },
        querySelector: () => label,
        setAttribute(name, value) { attributes[name] = value; },
    };
}

function createTextSendButtonHarness() {
    const activeTabElement = { dataset: { tabId: '2' } };
    const textarea = (id, value) => ({ id, value, dataset: {}, closest: () => null });
    const tabs = {
        1: [textarea('textarea-1-1', ''), textarea('textarea-1-2', 'filled lyric')],
        2: [textarea('textarea-2-1', '')],
    };
    const textNum = { 1: [2, 0, tabs[1][0]], 2: [1, 0, tabs[2][0]] };
    const sendButton = createBroadcastButton();
    const title = { textContent: '', title: '' };
    const titleButton = { disabled: false };
    const document = {
        body: { contains: (element) => Object.values(tabs).flat().includes(element) },
        querySelector: (selector) => selector === '#tabs-list .tab.active'
            ? activeTabElement
            : selector.startsWith('#tab-') ? tabs[Number(selector.match(/^#tab-(\d+)/)[1])]?.[0] || null : null,
        querySelectorAll: (selector) => {
            const match = selector.match(/^#tab-(\d+) textarea$/);
            return match ? tabs[Number(match[1])] || [] : [];
        },
        getElementById: (id) => ({
            'send-prompter-btn': sendButton,
            'selected-block-title': title,
            'selected-block-title-btn': titleButton,
        })[id] || null,
    };
    const helpers = [
        sourceFunction(editorSource, 'function getActiveTabId()', '\nconst BLOCK_TITLE_MAX_LEN'),
        sourceFunction(editorSource, 'function isBlockEmpty(textarea)', '\nfunction getTabIdFromTextarea'),
        sourceFunction(editorSource, 'function getSelectedTextareaForActiveTab()', '\nfunction updateLiveViewfinder'),
        sourceFunction(editorSource, 'function updateActiveBlockToolbar()', '\nfunction closeBlockTabsForTextarea'),
    ].join('\n');
    let live = null;
    const window = { eclyricsHasTextBroadcastOutput: () => Boolean(live) };
    const context = {
        document,
        window,
        textNum,
        selectTextarea: () => {},
        getLivePrompterTextarea: () => live,
        getBlockTitleFull: (ta) => ta.value || ta.id,
        updatePreviewAdjacentBlockButtons: () => {},
    };
    vm.runInNewContext(`${helpers}\nwindow.updateActiveBlockToolbar = updateActiveBlockToolbar;`, context);

    return {
        update: () => window.updateActiveBlockToolbar(),
        activateTab: (id) => { activeTabElement.dataset.tabId = String(id); },
        takeLive: (tabId, index) => { live = tabs[tabId][index]; },
        selected: (tabId, index) => { textNum[tabId][2] = tabs[tabId][index]; },
        button: sendButton,
    };
}

test('Text Broadcast is actionable for a different populated cue and muted for the live cue', () => {
    const harness = createTextSendButtonHarness();

    harness.update();
    assert.equal(harness.button.disabled, true, 'an empty selection disables Broadcast');
    harness.activateTab(1);
    harness.update();
    assert.equal(harness.button.disabled, true, 'other blocks do not enable Broadcast for an empty selection');

    harness.selected(1, 1);
    harness.update();
    assert.equal(harness.button.disabled, false);
    assert.equal(harness.button.attributes['aria-disabled'], 'false');
    assert.equal(harness.button.label.textContent, 'Broadcast');

    harness.takeLive(1, 1);
    harness.update();
    assert.equal(harness.button.classes.has('is-current-live'), true);
    assert.equal(harness.button.attributes['aria-disabled'], 'true');
    assert.equal(harness.button.label.textContent, 'On air');

    harness.activateTab(2);
    harness.update();
    assert.equal(harness.button.disabled, true, 'switching tabs evaluates the selected cue on that tab');
    assert.equal(harness.button.classes.has('is-current-live'), false);
});

test('Image Broadcast is actionable for a pending image and muted for the live image', () => {
    const button = createBroadcastButton();
    const block = { file: null };
    let live = false;
    const update = sourceFunction(imageSource, 'function updateImagePrimary()', '\nfunction render()');
    const window = {};
    vm.runInNewContext(`${update}\nwindow.update = updateImagePrimary;`, {
        window,
        sendBtn: button,
        block: () => block,
        hasImageOutput: () => live,
        isSelectedImageLive: () => live,
    });

    window.update();
    assert.equal(button.disabled, true);
    block.file = { name: 'photo.png', type: 'image/png' };
    window.update();
    assert.equal(button.disabled, false);
    assert.equal(button.label.textContent, 'Broadcast');
    live = true;
    window.update();
    assert.equal(button.classes.has('is-current-live'), true);
    assert.equal(button.attributes['aria-disabled'], 'true');
    assert.equal(button.label.textContent, 'On air');
});

test('Text and Image Broadcast CTAs share label, dimensions, and disabled styling', () => {
    const textHtml = fs.readFileSync(path.join(repoRoot, 'public/modules/text-lyrics.html'), 'utf8');
    const imageHtml = fs.readFileSync(path.join(repoRoot, 'public/modules/image-lyrics.html'), 'utf8');
    const css = fs.readFileSync(path.join(repoRoot, 'public/assets/css/index.css'), 'utf8');
    const textButton = textHtml.match(/<button[^>]*id="send-prompter-btn"[^>]*>([\s\S]*?)<\/button>/);
    const imageButton = imageHtml.match(/<button[^>]*id="image-lyrics-send"[^>]*>([\s\S]*?)<\/button>/);
    const dimensions = [...css.matchAll(/\.preview-send-btn\s*\{([^}]+)\}/g)]
        .find((match) => /width:\s*10rem/.test(match[1]));
    const disabledStyle = css.match(/\.preview-send-btn:disabled\s*\{([^}]+)\}/);

    assert.ok(textButton && imageButton);
    assert.match(textButton[0], /class="[^"]*preview-send-btn/);
    assert.match(imageButton[0], /class="[^"]*preview-send-btn/);
    assert.match(textButton[1], /<span class="preview-send-btn-label">Broadcast<\/span>/);
    assert.match(imageButton[1], /<span class="preview-send-btn-label">Broadcast<\/span>/);
    assert.ok(dimensions && disabledStyle);
    for (const expected of ['width: 10rem', 'min-width: 10rem', 'height: 2.5rem']) {
        assert.ok(dimensions[1].includes(expected), `shared CTA style should include ${expected}`);
    }
    assert.match(disabledStyle[1], /opacity:\s*0\.55/);
    assert.match(disabledStyle[1], /cursor:\s*not-allowed/);
    assert.match(disabledStyle[1], /border-color:\s*var\(--border\)/);
});

test('Image speed control group border height follows normal and narrow CTA dimensions', () => {
    const css = fs.readFileSync(path.join(repoRoot, 'public/assets/css/index.css'), 'utf8');

    assert.match(css, /#image-lyrics-dock \.preview-toolbar-group--stage\s*\{\s*height:\s*calc\(2\.5rem \+ 6px\);\s*\}/);
    assert.match(css, /@container preview-dock \(max-width: 360px\)\s*\{[\s\S]*?#image-lyrics-dock \.preview-toolbar-group--stage\s*\{\s*height:\s*calc\(2\.35rem \+ 6px\);\s*\}/);
});
