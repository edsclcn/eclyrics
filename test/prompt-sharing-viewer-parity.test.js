const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const repoRoot = path.resolve(__dirname, '..');
const read = relativePath => fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');

function makeMarkupParser(markup) {
    const root = { childNodes: [] };
    const stack = [root];
    const tokens = String(markup).match(/<[^>]+>|[^<]+/g) || [];

    for (const token of tokens) {
        if (token.startsWith('</')) {
            if (stack.length > 1) stack.pop();
            continue;
        }
        if (!token.startsWith('<')) {
            stack.at(-1).childNodes.push({ nodeType: 3, textContent: token });
            continue;
        }

        const tagName = token.match(/^<\s*([a-z\d-]+)/i)?.[1]?.toUpperCase();
        if (!tagName) continue;
        const attributes = Object.fromEntries(
            [...token.matchAll(/([\w-]+)\s*=\s*["']([^"']*)["']/g)].map((match) => [match[1].toLowerCase(), match[2]]),
        );
        const classes = (attributes.class || '').split(/\s+/).filter(Boolean);
        const element = {
            nodeType: 1,
            tagName,
            childNodes: [],
            classList: classes,
            getAttribute(name) { return attributes[name] ?? null; },
        };
        stack.at(-1).childNodes.push(element);
        if (tagName !== 'BR' && !/\/\s*>$/.test(token)) stack.push(element);
    }

    return { body: root };
}

function serialize(node) {
    if (node.nodeType === 3) return node.textContent;
    const attributes = [];
    if (node.className) attributes.push(`class="${node.className}"`);
    for (const [name, value] of Object.entries(node.attributes || {})) {
        attributes.push(`${name}="${value}"`);
    }
    const open = `<${node.tagName.toLowerCase()}${attributes.length ? ` ${attributes.join(' ')}` : ''}`;
    if (node.tagName === 'BR') return `${open}>`;
    return `${open}>${node.childNodes.map(serialize).join('')}</${node.tagName.toLowerCase()}>`;
}

function makeOutputElement(tagName) {
    return {
        tagName: tagName.toUpperCase(),
        childNodes: [],
        className: '',
        attributes: {},
        append(node) { this.childNodes.push(node); },
        setAttribute(name, value) { this.attributes[name] = String(value); },
        get innerHTML() { return this.childNodes.map(serialize).join(''); },
    };
}

function cleanSharedMarkup(markup) {
    const source = read('public/js/features/prompt-sharing/viewer.js');
    const start = source.indexOf('    function cleanMarkup(markup) {');
    const end = source.indexOf('\n    function validState(', start);
    assert.ok(start >= 0 && end > start, 'the viewer sanitizer function is present');
    const allowedClasses = source.match(/const VALID_COLOR_CLASSES = new Set\((\[[^\]]+\])\)/)?.[1];
    assert.ok(allowedClasses, 'the sanitizer class allowlist is present');
    const cleanMarkup = vm.runInNewContext(`(${source.slice(start, end).trim()})`, {
        MAX_PROMPT_HTML_LENGTH: 100_000,
        VALID_COLOR_CLASSES: new Set(vm.runInNewContext(allowedClasses)),
        DOMParser: class {
            parseFromString(value) { return makeMarkupParser(value); }
        },
        Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
        document: {
            createElement: makeOutputElement,
            createTextNode: textContent => ({ nodeType: 3, textContent }),
        },
    });
    return cleanMarkup(markup);
}

test('Text Broadcast uses the same fixed 1920 CSS-pixel viewport and prompt stylesheet as the external output', () => {
    const external = read('public/prompter.html');
    const shared = read('public/share-prompter.html');
    const viewport = /<meta\s+name="viewport"\s+content="([^"]+)"/i;
    const externalViewport = external.match(viewport)?.[1];
    const sharedViewport = shared.match(viewport)?.[1];

    assert.equal(externalViewport, 'width=1920, initial-scale=1');
    assert.equal(sharedViewport, externalViewport);
    assert.match(external, /assets\/css\/prompter\.css/);
    assert.match(shared, /assets\/css\/prompter\.css/);
});

test('Text Broadcast keeps the EC Lyrics title class while stripping unapproved classes', () => {
    assert.match(read('public/assets/css/prompter.css'), /\.blackwhite\s+\.lyricTitle\s*\{/);
    assert.equal(
        cleanSharedMarkup('<span class="lyricTitle r unexpected">Song title</span>'),
        '<span class="lyricTitle r">Song title</span>',
    );
});
