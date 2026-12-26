const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const read = file => fs.readFileSync(`public/js/features/${file}`, 'utf8');
const settings = { fontFamily: 'Satoshi', fontWeight: 700, fontSize: 64, color: '#ffffff', positionUnit: 'stage-px-v1', y: 540, fadeMs: 300, playbackRate: 1 };
const state = (revision, text, extra = {}) => ({ revision, text, settings: { ...settings }, ...extra });
function stageHarness({ reducedMotion = false, fontFamilies = ['Satoshi'], tauri = false } = {}) {
    const nodes = [], fonts = [], errors = [];
    class Node {
        constructor() { this.children = []; this.style = { setProperty(name, value) { this[name] = value; } }; this.listeners = {}; this.textContent = ''; this.classList = { add() {} }; this.clientWidth = 1920; this.clientHeight = 1080; this.plays = 0; this.animations = []; nodes.push(this); }
        append(...nodes) { nodes.forEach(n => { n.parent = this; this.children.push(n); }); }
        prepend(n) { n.parent = this; this.children.unshift(n); }
        insertBefore(n, before) { n.parent = this; this.children.splice(this.children.indexOf(before), 0, n); }
        replaceChildren() { this.children = []; }
        remove() { if (this.parent) this.parent.children = this.parent.children.filter(n => n !== this); }
        addEventListener(name, fn) { this.listeners[name] = fn; }
        play() { this.plays++; return Promise.resolve(); }
        pause() {} load() {} removeAttribute() {}
        cloneNode(deep = false) { const n = new Node(); n.textContent = this.textContent; n.style = { ...this.style }; n.className = this.className; if (deep) this.children.forEach(child => n.append(child.cloneNode(true))); return n; }
        setAttribute() {}
        getBoundingClientRect() { return { width: this.className === 'video-stage-lyric' ? 1600 : 1920 }; }
        get scrollHeight() {
            if (this.className !== 'video-stage-line' || !this.parent) return 0;
            const size = parseFloat(this.parent.style.fontSize) || 64;
            const lineHeight = size * 1.2;
            const charsPerLine = Math.max(1, Math.floor(1600 / (size * .5)));
            const wrappedLines = this.textContent.split('\n').reduce((count, paragraph) => count + Math.max(1, Math.ceil(paragraph.length / charsPerLine)), 0);
            return wrappedLines * lineHeight + size * .44;
        }
        animate(frames, options) { const animation = { frames, options, cancelled: false, cancel() { this.cancelled = true; } }; this.animations.push(animation); return animation; }
    }
    const window = { eclyricsVideoFonts: { allowedFamilies: fontFamilies } }, host = new Node();
    if (tauri) window.eclyricsTauriBridge = { isTauri: true };
    const document = {
        createElement: () => new Node(),
        fonts: { load: () => new Promise(resolve => fonts.push(resolve)) },
    };
    const getComputedStyle = node => {
        const size = parseFloat(node.parent?.style.fontSize) || 64;
        return { width: node.className === 'video-stage-lyric' ? '1600px' : '100%', lineHeight: `${size * 1.2}px`, paddingTop: `${size * .22}px`, paddingBottom: `${size * .22}px` };
    };
    vm.runInNewContext(read('video-lyrics/stage.js'), { window, document, Blob, URL, getComputedStyle, location: { href: 'https://example.org/', origin: 'https://example.org' }, ResizeObserver: class { observe() {} disconnect() {} }, matchMedia: () => ({ matches: reducedMotion }) });
    return { api: window.eclyricsVideoStage, window, renderer: window.eclyricsVideoStage.create(host, message => errors.push(message)), host, nodes, fonts, errors };
}

function prompterHarness({ tauri = false } = {}) {
    const h = stageHarness({ tauri });
    const listeners = {}, updates = [], messages = [], opener = { closed: false, postMessage: message => messages.push(message) };
    let nativeListener;
    const stage = { update: async payload => { updates.push(payload); return true; }, invalidate() {}, destroy() {}, play: async () => {} };
    const renderer = { ...h.api, create: () => stage };
    h.window.eclyricsVideoStage = renderer;
    h.window.eclyricsVideoFonts.validDescriptor = () => false;
    h.window.eclyricsVideoFonts.ensure = async () => true;
    h.window.opener = opener;
    h.window.addEventListener = (type, callback) => { listeners[type] = callback; };
    const location = tauri
        ? { origin: 'tauri://localhost', href: 'tauri://localhost/video-prompter.html' }
        : { origin: 'https://example.org', href: 'https://example.org/video-prompter.html' };
    if (tauri) {
        h.window.eclyricsTauriBridge = {
            isTauri: true,
            isVideoOutput: true,
            listenForVideoCommands(callback) { nativeListener = callback; },
            sendVideoMessage(message) { messages.push(message); },
        };
    }
    const start = { hidden: true };
    const document = {
        getElementById: id => id === 'video-prompter-start' ? start : {},
        addEventListener() {},
    };
    vm.runInNewContext(read('video-prompter/prompter.js'), { window: h.window, document, location, Blob, URL });
    return {
        ...h,
        listeners,
        updates,
        messages,
        start,
        send(payload, origin = location.origin) {
            if (tauri) nativeListener({ type: 'state', payload });
            else listeners.message({ origin, source: opener, data: { channel: renderer.CHANNEL, type: 'state', payload } });
        },
    };
}

test('stage converts legacy percentage vertical positions to the pixel anchor once', () => {
    const payload = state(0, 'Legacy', { settings: { ...settings, positionUnit: undefined, y: 50, x: 16, alignment: 'right' } });
    const { api } = stageHarness();
    assert.equal(api.validate(payload), payload);
    assert.equal(payload.settings.y, 540, 'legacy 50% maps to the 540 px center of the canonical 1080 px stage');
    assert.equal(payload.settings.positionUnit, 'stage-px-v1');
    assert.equal(payload.settings.x, 16, 'the output keeps legacy data harmlessly; placement ignores it');
});
test('stage preserves selected size for natural one/two-line cues and shrinks only cues that exceed two lines', async () => {
    const { api } = stageHarness();
    assert.ok(api.validate(state(0, 'valid')));
    for (const invalid of [
        state(-1, 'bad'), state(1, 5),
        state(1, 'x', { settings: { ...settings, fontFamily: 'Unknown' } }),
        state(1, 'x', { settings: { ...settings, y: -1 } }),
        state(1, 'x', { settings: { ...settings, y: 1081 } }),
        state(1, 'x', { settings: { ...settings, fadeMs: 450 } }),
        state(1, 'x', { settings: { ...settings, playbackRate: 1.25 } }),
        state(1, 'x', { effectiveFontSize: 0 }), state(1, 'x', { effectiveFontSize: 161 }),
        state(1, 'x', { background: { id: 'broken' } }),
    ]) assert.equal(api.validate(invalid), null);
    for (const validSettings of [
        { y: 0, fadeMs: 0, playbackRate: .5 },
        { y: 1080, fadeMs: 2000, playbackRate: 2 },
    ]) assert.ok(api.validate(state(0, 'valid', { settings: { ...settings, ...validSettings } })));
    const h = stageHarness();
    const short = state(1, 'Bless His name');
    const request = h.renderer.update(short); h.fonts[0](); await request;
    const lyric = h.nodes.find(node => node.className === 'video-stage-lyric');
    const line = h.nodes.find(node => node.className === 'video-stage-line');
    assert.equal(line.textContent, short.text);
    assert.equal(lyric.style.left, '50%', 'lyrics stay horizontally centered');
    assert.equal(lyric.style.top, '540px', 'the default vertical anchor is the center of the 1080 px stage');
    assert.equal(lyric.style.transform, 'translate(-50%, -50%)', 'the default anchor centers the content-sized lyric box');
    assert.equal(lyric.style.fontSize, '64px', 'one-line cues retain the selected font size');
    assert.deepEqual(short.settings, settings, 'the selected settings remain unchanged');
    const twoLines = 'Bless His name '.repeat(6);
    const twoLineRequest = h.renderer.update(state(2, twoLines)); h.fonts[1](); await twoLineRequest;
    assert.equal(lyric.style.fontSize, '64px', 'cues that fit two lines retain the selected font size');
    const cue = 'Bless His name '.repeat(30);
    const longRequest = h.renderer.update(state(3, cue)); h.fonts[2](); await longRequest;
    assert.ok(Number.parseFloat(lyric.style.fontSize) < settings.fontSize, 'only cues exceeding two lines shrink');
    assert.equal(line.textContent, cue, 'the full cue text is kept');
    const effectiveSize = Number.parseFloat(lyric.style.fontSize);
    const estimatedLines = Math.ceil(cue.length / Math.floor(1600 / (effectiveSize * .5)));
    assert.ok(estimatedLines <= 2, 'the fitted font size leaves the full cue within two lines');
    assert.equal(Object.hasOwn(short.settings, 'effectiveFontSize'), false, 'effective size is not added to persisted settings');
    const css = require('node:fs').readFileSync('public/assets/css/video-prompter.css', 'utf8');
    const lyricRule = css.match(/\.video-stage-lyric\s*\{([^}]*)\}/)?.[1] || '';
    assert.match(lyricRule, /width:\s*max-content/,
        'the position anchor applies to the measured lyric box instead of a full-stage box');
    assert.match(lyricRule, /max-width:\s*84%/,
        'the content-sized lyric box stays within the stage at edge positions');
    assert.match(css, /\.video-stage-line\s*\{[^}]*box-sizing:\s*content-box/);
    assert.match(css, /\.video-stage-line\s*\{[^}]*padding:\s*\.22em\s+0/);
    assert.match(css, /\.video-stage-line\s*\{[^}]*overflow:\s*hidden/);
    assert.match(css, /\.video-stage-line\s*\{[^}]*-webkit-line-clamp:\s*2/);
    assert.match(css, /\.video-stage-line\s*\{[^}]*max-height:\s*2\.4em/);
    const nextRequest = h.renderer.update(state(4, 'Next cue'));
    h.fonts[3](); await nextRequest;
    const outgoing = h.host.children[0].children.find(node => node !== lyric && node.className === 'video-stage-lyric');
    assert.ok(outgoing, 'the prior fitted cue remains available for its outgoing fade');
    assert.equal(outgoing.style.fontSize, `${effectiveSize}px`, 'the outgoing cue keeps its previous fitted size');
    assert.equal(h.nodes.find(node => node.className === 'video-stage-scrim').style.opacity, .3);
});
test('shared lyric-stage clearance applies to every built-in font family', async () => {
    const families = [
        'Satoshi', 'Inter', 'Poppins', 'DynaPuff', 'Atma',
        'Garamond', 'Times New Roman', 'Lora', 'Merriweather', 'IBM Plex Serif', 'Zen Antique',
        'Rouge Script', 'Birthstone', 'Story Script', 'Parisienne', 'Great Vibes', 'Lobster Two'
    ];
    const h = stageHarness({ fontFamilies: families });
    const css = fs.readFileSync('public/assets/css/video-prompter.css', 'utf8');
    const lineRule = css.match(/\.video-stage-line\s*\{([^}]*)\}/)?.[1] || '';
    assert.match(lineRule, /padding:\s*\.22em\s+0/, 'one font-relative rule provides equal top and bottom clearance');
    assert.doesNotMatch(css, /\.video-stage-line\[[^\]]*font|\.video-stage-line\.[\w-]*font/i, 'clearance is not specialized by font family');

    for (const [index, family] of families.entries()) {
        const cue = state(index + 1, 'Agjpqy descenders and ascenders', { settings: { ...settings, fontFamily: family } });
        const request = h.renderer.update(cue);
        h.fonts[index]();
        await request;
        const lyric = h.nodes.filter(node => node.className === 'video-stage-lyric').at(-1);
        assert.equal(lyric.style.fontFamily, `"${family}"`, `${family} is passed through the common stage renderer`);
        assert.equal(lyric.style.fontSize, `${settings.fontSize}px`, `${family} keeps its selected size when the cue fits two lines`);
    }
});
test('stage honors the preview fitted size when applying the same cue to output', async () => {
    const h = stageHarness();
    const cue = 'I need to be just what You want, standing firm on my ground';
    const payload = state(1, cue, { settings: { ...settings, fontSize: 120 }, effectiveFontSize: 113.2 });
    const request = h.renderer.update(payload); h.fonts[0](); await request;
    const lyric = h.nodes.find(node => node.className === 'video-stage-lyric');
    assert.equal(lyric.style.fontSize, '113.2px');
    assert.equal(payload.settings.fontSize, 120, 'the selected size remains unchanged');
});

test('stage applies vertical pixel anchors and playback speed to current, pending, and newly loaded video', async () => {
    const h = stageHarness();
    const apply = async payload => { const request = h.renderer.update(payload); h.fonts.shift()(); assert.equal(await request, true); };
    const background = { id: 'ambient', version: 1, url: '/ambient.mp4' };
    await apply(state(1, 'Centered', { background, settings: { ...settings, y: 540, playbackRate: 1.2 } }));

    const lyric = h.nodes.find(node => node.className === 'video-stage-lyric');
    const firstVideo = h.nodes.find(node => node.className === 'video-stage-video');
    assert.equal(lyric.style.left, '50%', 'the lyric remains centered on the horizontal axis');
    assert.equal(lyric.style.top, '540px');
    assert.equal(firstVideo.playbackRate, 1.2, 'a pending video starts at the current configured speed');

    await apply(state(2, 'Moved', { background, settings: { ...settings, y: 780, playbackRate: 1.7, alignment: 'left', x: 23 } }));
    assert.equal(lyric.style.left, '50%', 'legacy X and alignment values cannot change centered text');
    assert.equal(lyric.style.top, '780px');
    assert.equal(lyric.style.transform, 'translate(-50%, -72.22222222222221%)', 'pixel position maps to the same vertical anchor on the 1080 px stage');
    assert.equal(firstVideo.playbackRate, 1.7, 'speed changes apply before the pending video loads');
    firstVideo.listeners.loadeddata();
    assert.equal(firstVideo.playbackRate, 1.7, 'the loaded video keeps the latest speed');

    await apply(state(3, 'At top', { background, settings: { ...settings, y: 0, playbackRate: .8 } }));
    assert.equal(lyric.style.left, '50%');
    assert.equal(lyric.style.top, '0px');
    assert.equal(lyric.style.transform, 'translate(-50%, -0%)', 'zero places the lyric box top at the stage top');
    assert.equal(firstVideo.playbackRate, .8, 'speed changes apply to current playback');

    await apply(state(4, 'At bottom', { background, settings: { ...settings, y: 1080, playbackRate: .8 } }));
    assert.equal(lyric.style.left, '50%');
    assert.equal(lyric.style.top, '1080px');
    assert.equal(lyric.style.transform, 'translate(-50%, -100%)', '1080 places the lyric box bottom at the stage bottom');

    const nextBackground = { id: 'second', version: 1, url: '/second.mp4' };
    await apply(state(5, 'New background', { background: nextBackground, settings: { ...settings, playbackRate: 1.4 } }));
    const nextVideo = h.nodes.filter(node => node.className === 'video-stage-video').at(-1);
    assert.equal(nextVideo.playbackRate, 1.4, 'a newly created pending video inherits the current speed');
    await apply(state(6, 'New background updated', { background: nextBackground, settings: { ...settings, playbackRate: .9 } }));
    assert.equal(nextVideo.playbackRate, .9, 'a pending replacement video tracks speed changes');
    nextVideo.listeners.loadeddata();
    assert.equal(nextVideo.playbackRate, .9, 'a newly loaded replacement keeps the latest speed');
});
test('Tauri allows only the seven exact built-in Hosting video URLs', async () => {
    const entries = [
        ['white-stars', '2', 'https://eclyrics.web.app/assets/videos/white-stars.mp4?v=2'],
        ['blue-weightless', '1', 'https://eclyrics.web.app/assets/videos/blue-weightless.mp4'],
        ['green-lense-glare', '1', 'https://eclyrics.web.app/assets/videos/green-lense-glare.mp4'],
        ['orange-hexagons', '1', 'https://eclyrics.web.app/assets/videos/orange-hexagons.mp4'],
        ['pink-hearts', '1', 'https://eclyrics.web.app/assets/videos/pink-hearts.mp4'],
        ['purple-fiber', '1', 'https://eclyrics.web.app/assets/videos/purple-fiber.mp4'],
        ['purple-lense-glare', '1', 'https://eclyrics.web.app/assets/videos/purple-lense-glare.mp4'],
    ];
    const h = stageHarness({ tauri: true });
    for (const [index, [id, version, url]] of entries.entries()) {
        const request = h.renderer.update(state(index + 1, `Background ${id}`, {
            background: { id, version, url },
        }));
        h.fonts.shift()();
        assert.equal(await request, true);
        const video = h.nodes.filter(node => node.className === 'video-stage-video').at(-1);
        assert.equal(video.src, url, `${id} is assigned the canonical Hosting URL`);
    }

    const custom = stageHarness({ tauri: true });
    const customBlob = new Blob(['custom video'], { type: 'video/mp4' });
    const customRequest = custom.renderer.update(state(1, 'Custom', {
        background: { id: 'session-1', version: '1', blob: customBlob },
    }));
    custom.fonts.shift()();
    assert.equal(await customRequest, true);
    assert.match(custom.nodes.find(node => node.className === 'video-stage-video').src, /^blob:/,
        'session-only custom videos keep the existing Blob URL path in Tauri');
});
test('Tauri rejects altered or credentialed remote video URLs and browser output rejects the remote allowlist', async () => {
    const rejected = [
        'https://attacker.example/assets/videos/white-stars.mp4?v=2',
        'https://eclyrics.web.app/assets/videos/other.mp4',
        'https://eclyrics.web.app/assets/videos/white-stars.mp4?v=3',
        'https://eclyrics.web.app/assets/videos/white-stars.mp4?v=2&download=1',
        'https://eclyrics.web.app/assets/videos/white-stars.mp4?v=2#fragment',
        'https://user:password@eclyrics.web.app/assets/videos/white-stars.mp4?v=2',
    ];
    const h = stageHarness({ tauri: true });
    for (const [index, url] of rejected.entries()) {
        const request = h.renderer.update(state(index + 1, 'Rejected', {
            background: { id: `rejected-${index}`, version: '1', url },
        }));
        h.fonts.shift()();
        assert.equal(await request, true);
        assert.equal(h.nodes.some(node => node.className === 'video-stage-video'), false, `${url} must not create a video element`);
    }
    assert.equal(h.errors.length, rejected.length);
    assert.ok(h.errors.every(message => message === 'The video background source is invalid.'));

    const browser = stageHarness();
    const browserRequest = browser.renderer.update(state(1, 'Remote rejected in browser', {
        background: { id: 'white-stars', version: '2', url: 'https://eclyrics.web.app/assets/videos/white-stars.mp4?v=2' },
    }));
    browser.fonts.shift()();
    assert.equal(await browserRequest, true);
    assert.deepEqual(browser.errors, ['The video background source is invalid.'], 'the Hosting allowlist is Tauri-only');
    assert.equal(browser.nodes.some(node => node.className === 'video-stage-video'), false);
});

test('Tauri Video Prompter accepts exact built-in video URLs and Blob videos, rejecting altered URLs', async () => {
    const h = prompterHarness({ tauri: true });
    const altered = [
        'https://attacker.example/assets/videos/white-stars.mp4?v=2',
        'https://eclyrics.web.app/assets/videos/other.mp4',
        'https://eclyrics.web.app/assets/videos/white-stars.mp4?v=3',
        'https://eclyrics.web.app/assets/videos/white-stars.mp4?v=2&download=1',
        'https://user:password@eclyrics.web.app/assets/videos/white-stars.mp4?v=2',
    ];
    for (const url of altered) h.send(state(1, 'Rejected remote video', { background: { id: 'rejected', version: '2', url } }));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.updates.length, 0, 'the native Video Prompter rejects remote URLs outside the exact allowlist');

    const builtInUrl = 'https://eclyrics.web.app/assets/videos/white-stars.mp4?v=2';
    h.send(state(1, 'Built-in video', { background: { id: 'white-stars', version: '2', url: builtInUrl } }));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.updates.length, 1, 'the exact built-in URL reaches the Video Prompter stage');
    assert.equal(h.updates[0].background.url, builtInUrl);

    const customBlob = new Blob(['custom video'], { type: 'video/mp4' });
    h.send(state(2, 'Session video', { background: { id: 'session-custom', version: '1', blob: customBlob } }));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.updates.length, 2, 'custom session Blob videos keep working in the native Video Prompter');
    assert.equal(h.updates[1].background.blob, customBlob);
});

test('browser Video Prompter accepts same-origin video URLs and rejects remote Hosting URLs', async () => {
    const h = prompterHarness();
    const sameOriginUrl = 'https://example.org/assets/videos/local.mp4';
    h.send(state(1, 'Same origin', { background: { id: 'local', version: '1', url: sameOriginUrl } }));
    h.send(state(2, 'Remote rejected', { background: { id: 'white-stars', version: '2', url: 'https://eclyrics.web.app/assets/videos/white-stars.mp4?v=2' } }));
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(h.updates.length, 1, 'only the same-origin browser background reaches the stage');
    assert.equal(h.updates[0].background.url, sameOriginUrl);
});
test('Tauri built-in video errors ask the user to reconnect and retry', async () => {
    const h = stageHarness({ tauri: true });
    const request = h.renderer.update(state(1, 'Built-in video', {
        background: { id: 'white-stars', version: '2', url: 'https://eclyrics.web.app/assets/videos/white-stars.mp4?v=2' },
    }));
    h.fonts.shift()();
    await request;
    const video = h.nodes.find(node => node.className === 'video-stage-video');
    video.listeners.error();
    assert.deepEqual(h.errors, ['The built-in background could not load. Check your internet connection, then choose it again.']);
});
test('latest asynchronous font request wins; cue crossfade does not restart background', async () => {
    const h = stageHarness(), background = { id: 'ambient', version: 1, url: '/ambient.mp4' };
    const first = h.renderer.update(state(1, 'First', { background })); h.fonts.shift()(); assert.equal(await first, true);
    const video = h.nodes.find(n => n.className === 'video-stage-video'); video.listeners.loadeddata();
    const old = h.renderer.update(state(2, 'Stale', { background }));
    const latest = h.renderer.update(state(3, 'Latest', { background }));
    h.fonts[1](); assert.equal(await latest, true); h.fonts[0](); assert.equal(await old, false);
    assert.equal(h.nodes.find(n => n.className === 'video-stage-line').textContent, 'Latest');
    assert.equal(h.nodes.filter(n => n.className === 'video-stage-video').length, 1); assert.equal(video.plays, 1);
    assert.ok(h.nodes.some(n => n.className === 'video-stage-line' && n.textContent === 'First'), 'the previous cue is retained in the crossfade layer');
    const clear = h.renderer.update(state(4, '')); h.fonts[2](); await clear;
    assert.equal(h.nodes.find(n => n.className === 'video-stage-line').textContent, '');
    assert.equal(h.nodes.find(n => n.className === 'video-stage-scrim').style.opacity, .3);
    assert.equal(video.plays, 1); h.renderer.destroy(); assert.equal(h.host.children.length, 0);
});
test('blank fades the current lyric for the configured duration and subsequent lyrics still render', async () => {
    const h = stageHarness();
    const apply = async payload => { const request = h.renderer.update(payload); h.fonts.shift()(); return request; };
    await apply(state(1, 'Current lyric'));
    const line = h.nodes.find(node => node.className === 'video-stage-line');
    assert.equal(line.textContent, 'Current lyric');
    await apply(state(2, '', { settings: { ...settings, fadeMs: 700 } }));

    const outgoing = h.nodes.find(node => node.className === 'video-stage-lyric' && node.animations.some(animation => animation.options.duration === 700));
    assert.equal(line.textContent, '', 'blank removes the lyric from the live layer immediately');
    assert.ok(outgoing, 'the prior lyric remains in an outgoing layer while it fades');
    const fade = outgoing.animations.find(animation => animation.options.duration === 700);
    assert.equal(fade.options.duration, 700);
    assert.deepEqual(Array.from(fade.frames, frame => frame.opacity), [1, 0]);

    await apply(state(3, 'Next lyric'));
    assert.equal(line.textContent, 'Next lyric', 'the next lyric can render after blank');
    assert.equal(fade.cancelled, true, 'a later cue cancels the stale outgoing fade');
});
test('blank stays immediate when fade duration is zero or reduced motion is enabled', async () => {
    for (const { h, fadeMs } of [
        { h: stageHarness(), fadeMs: 0 },
        { h: stageHarness({ reducedMotion: true }), fadeMs: 500 },
    ]) {
        const apply = async payload => { const request = h.renderer.update(payload); h.fonts.shift()(); return request; };
        await apply(state(1, 'Current lyric'));
        await apply(state(2, '', { settings: { ...settings, fadeMs } }));
        assert.equal(h.nodes.find(node => node.className === 'video-stage-line').textContent, '');
        assert.equal(h.host.children[0].children.filter(node => node.className === 'video-stage-lyric').length, 1, 'no outgoing layer is created for an immediate blank');
    }
});
test('popup verifies source and origin, ignores stale revisions and acknowledges only latest applied cue', async () => {
    const listeners = {}, messages = [], pending = [], updates = [];
    const opener = { postMessage: message => messages.push(message) }, location = { origin: 'https://example.org', href: 'https://example.org/video-prompter.html' };
    const stage = { update: payload => { updates.push(payload); return new Promise(resolve => pending.push(resolve)); }, invalidate() {}, destroy() {}, play: async () => {} };
    const window = {
        opener, addEventListener: (type, fn) => { listeners[type] = fn; },
        eclyricsVideoFonts: { allowedFamilies: ['Satoshi'], validDescriptor: () => false, ensure: async () => true },
        eclyricsVideoStage: { CHANNEL: 'video', validate: payload => Number.isSafeInteger(payload?.revision) ? payload : null, create: () => stage },
    };
    const document = { getElementById: () => ({}), addEventListener() {} };
    vm.runInNewContext(read('video-prompter/prompter.js'), { window, document, location, Blob, URL });
    const send = (payload, overrides = {}) => listeners.message({ origin: location.origin, source: opener, data: { channel: 'video', type: 'state', payload }, ...overrides });
    await send(state(1, 'bad'), { origin: 'https://evil.org' }); await send(state(1, 'bad'), { source: {} }); assert.equal(updates.length, 0);
    const background = { id: 'ambient', url: 'https://example.org/ambient.mp4' };
    send(state(1, 'old', { background })); send(state(2, 'new'));
    await new Promise(resolve => setImmediate(resolve));
    pending[0](true); await new Promise(resolve => setImmediate(resolve)); assert.equal(messages.filter(m => m.type === 'ack').length, 0);
    pending[1](true); await new Promise(resolve => setImmediate(resolve)); assert.deepEqual(messages.filter(m => m.type === 'ack').map(m => m.revision), [2]);
    assert.equal(updates[1].background, background); send(state(1, 'stale')); await new Promise(resolve => setImmediate(resolve)); assert.equal(updates.length, 2);
});

test('invalid envelopes do not consume a revision or replace the current background', async () => {
    const listeners = {}, updates = [], messages = [], opener = { postMessage: message => messages.push(message) };
    const stage = { update: async payload => { updates.push(payload); return true; }, invalidate() {}, destroy() {}, play: async () => {} };
    const window = {
        opener, addEventListener: (type, fn) => { listeners[type] = fn; },
        eclyricsVideoFonts: { allowedFamilies: ['Satoshi'], validDescriptor: () => false, ensure: async () => true },
        eclyricsVideoStage: { CHANNEL: 'video', validate: payload => {
            if (!Number.isSafeInteger(payload?.revision) || typeof payload.text !== 'string') return null;
            if (payload.background && typeof payload.background.url !== 'string') return null;
            return payload;
        }, create: () => stage },
    };
    vm.runInNewContext(read('video-prompter/prompter.js'), { window, document: { getElementById: () => ({}), addEventListener() {} }, location: { origin: 'https://example.org', href: 'https://example.org/video-prompter.html' }, Blob, URL });
    const send = payload => listeners.message({ origin: 'https://example.org', source: opener, data: { channel: 'video', type: 'state', payload } });
    await send(state(4, 'bad', { background: { id: 'invalid' } }));
    await send(state(4, 'valid', { background: { id: 'good', url: 'https://example.org/good.mp4' } }));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(updates.length, 1);
    assert.equal(updates[0].text, 'valid');
    assert.equal(updates[0].background.id, 'good');
});

test('a faster cue waits for an in-flight custom font and keeps its earlier background', async () => {
    const listeners = {}, updates = [], opener = { postMessage() {} };
    let finishFont;
    const custom = { family: 'ECVideoFont_1234567890abcdef1234567890abcdef', name: 'Imported', category: 'Serif', blob: new Blob(['font']) };
    let registered = false;
    const fonts = {
        get allowedFamilies() { return registered ? ['Satoshi', custom.family] : ['Satoshi']; },
        validDescriptor: value => value?.family === custom.family && value.blob instanceof Blob,
        register: () => new Promise(resolve => { finishFont = () => { registered = true; resolve(custom); }; }),
        ensure: async family => family === 'Satoshi' || registered,
    };
    const stage = { update: async payload => { updates.push(payload); return true; }, invalidate() {}, destroy() {}, play: async () => {} };
    const window = { opener, eclyricsVideoFonts: fonts, addEventListener: (type, fn) => { listeners[type] = fn; }, eclyricsVideoStage: {
        CHANNEL: 'video', validate: payload => payload.settings.fontFamily === 'Satoshi' || registered ? payload : null, create: () => stage,
    } };
    vm.runInNewContext(read('video-prompter/prompter.js'), { window, document: { getElementById: () => ({}), addEventListener() {} }, location: { origin: 'https://example.org', href: 'https://example.org/video-prompter.html' }, Blob, URL });
    const send = payload => listeners.message({ origin: 'https://example.org', source: opener, data: { channel: 'video', type: 'state', payload } });
    const background = { id: 'ambient', url: 'https://example.org/ambient.mp4' };
    send({ ...state(1, 'Old custom cue', { background }), font: custom, settings: { ...settings, fontFamily: custom.family } });
    send(state(2, 'Latest cue'));
    await new Promise(resolve => setImmediate(resolve));
    finishFont();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(updates.at(-1).text, 'Latest cue');
    assert.equal(updates.at(-1).background.id, 'ambient');
});
function getBroadcastButton(id) {
    if (id === 'video-lyrics-open') {
        return { classList: { toggle() {} }, setAttribute() {}, querySelector: () => ({}) };
    }
}

test('output reconnect sends full background and preview fitted size to reopened popup', async () => {
    const listeners = {}, panelListeners = {}, sent = [], popups = [], changes = [], preview = [];
    const descriptor = { family: 'ECVideoFont_1234567890abcdef1234567890abcdef', name: 'Imported', category: 'Serif', blob: new Blob(['font']) };
    const value = { live: { text: 'Current' }, blackout: false, settings: { ...settings, fontFamily: descriptor.family }, background: { id: 'ambient' } };
    const api = { getState: () => value, status() {}, subscribe: fn => changes.push(fn), advance: delta => sent.push({ delta }), panel: { addEventListener: (type, fn) => { panelListeners[type] = fn; } } };
    const window = { eclyricsVideoLyrics: api, eclyricsVideoFonts: { descriptor: family => family === descriptor.family ? descriptor : null }, eclyricsVideoStage: { CHANNEL: 'video', create: () => ({ update: async payload => { preview.push(payload); return true; }, destroy() {} }) }, addEventListener: (type, fn) => { listeners[type] = fn; }, open: () => { const popup = { closed: false, postMessage: message => sent.push(message), focus() {} }; popups.push(popup); return popup; } };
    const location = { origin: 'https://example.org' };
    vm.runInNewContext(read('video-lyrics/output.js'), { window, location, document: { getElementById: getBroadcastButton, querySelector: () => ({ style: { fontSize: '113.2px' } }) }, setInterval: () => 1, clearInterval() {} });
    api.openOutputWindow();
    const ready = (source, origin = location.origin) => listeners.message({ source, origin, data: { channel: 'video', type: 'ready' } });
    ready({}, location.origin); ready(popups[0], 'https://evil.org'); assert.equal(sent.length, 0);
    ready(popups[0]); await new Promise(resolve => setImmediate(resolve));
    assert.equal(sent[0].payload.background, value.background); assert.equal(sent[0].payload.font.blob, descriptor.blob); assert.equal(sent[0].payload.effectiveFontSize, 113.2);
    changes[0](); await new Promise(resolve => setImmediate(resolve));
    assert.equal(Object.hasOwn(sent[1].payload, 'background'), false); assert.equal(Object.hasOwn(sent[1].payload, 'font'), false);
    value.live = { text: 'Synced lyric cue' };
    changes[0](); await new Promise(resolve => setImmediate(resolve));
    assert.equal(sent[2].payload.text, 'Synced lyric cue', 'the output receives the live cue selected by sync');
    assert.equal(preview.at(-1).text, 'Synced lyric cue', 'the Video Lyrics preview receives the same live cue');
    value.background = { id: 'session-custom', version: '1', name: 'worship-background.mp4', blob: new Blob(['video']) };
    changes[0](); await new Promise(resolve => setImmediate(resolve));
    assert.equal(preview.at(-1).background, value.background, 'selecting a background refreshes the local Video preview');
    assert.equal(sent.at(-1).payload.background, value.background, 'selecting a background updates the open prompter');
    assert.equal(sent.at(-1).payload.background.name, 'worship-background.mp4', 'the custom background descriptor remains intact in the output update');
    popups[0].closed = true; api.openOutputWindow(); ready(popups[1]); await new Promise(resolve => setImmediate(resolve));
    assert.equal(sent.at(-1).payload.background, value.background); assert.equal(sent.at(-1).payload.font.blob, descriptor.blob); assert.equal(sent.at(-1).payload.effectiveFontSize, 113.2);
});

test('video prompter playback errors show in background status, font errors stay separate, and playback start clears it', async () => {
    const listeners = {}, panelListeners = {}, popups = [], statuses = [];
    const visibleStatus = { textContent: '', hidden: true, dataset: {} };
    const api = {
        getState: () => ({ live: null, settings: { ...settings }, background: { id: 'ambient' } }),
        status: (message, error = false) => statuses.push({ message, error }),
        backgroundStatus(message, error = false) {
            visibleStatus.textContent = message;
            visibleStatus.dataset.error = String(error);
            visibleStatus.hidden = !message;
        },
        subscribe() {},
        panel: { addEventListener: (type, callback) => { panelListeners[type] = callback; } },
    };
    const window = {
        eclyricsVideoLyrics: api,
        eclyricsVideoStage: { CHANNEL: 'video', create: () => ({ update: async () => true, destroy() {} }) },
        addEventListener: (type, callback) => { listeners[type] = callback; },
        open: () => {
            const popup = { closed: false, focus() {}, postMessage() {} };
            popups.push(popup);
            return popup;
        },
    };
    const location = { origin: 'https://example.org' };
    vm.runInNewContext(read('video-lyrics/output.js'), {
        window, location,
        document: { getElementById: getBroadcastButton, querySelector: () => null },
        setInterval: () => 1,
        clearInterval() {},
    });

    api.openOutputWindow();
    const popup = popups[0];
    const deliver = message => listeners.message({
        origin: location.origin,
        source: popup,
        data: { channel: 'video', ...message },
    });
    deliver({ type: 'ready' });
    await new Promise(resolve => setImmediate(resolve));

    deliver({ type: 'error', message: 'The custom font could not load.' });
    assert.deepEqual(statuses.at(-1), { message: 'The custom font could not load.', error: true });
    assert.equal(visibleStatus.hidden, true, 'font-only errors do not appear in the video background status');
    assert.equal(visibleStatus.textContent, '');

    for (const message of [
        'This video could not play. Choose another background.',
        'Video playback could not start. Choose another background.',
    ]) {
        deliver({ type: 'error', message });
        assert.equal(visibleStatus.textContent, message);
        assert.equal(visibleStatus.dataset.error, 'true');
        assert.equal(visibleStatus.hidden, false, 'background playback errors are visibly announced');
    }

    deliver({ type: 'error', message: 'The selected font could not load.' });
    assert.equal(visibleStatus.textContent, 'Video playback could not start. Choose another background.', 'font-only errors do not replace the background error');
    assert.equal(visibleStatus.hidden, false);

    deliver({ type: 'playback-started' });
    assert.equal(visibleStatus.textContent, '');
    assert.equal(visibleStatus.dataset.error, 'false');
    assert.equal(visibleStatus.hidden, true, 'successful playback clears the visible background status');
});

test('video prompter Start button reports playback-started after playback succeeds', async () => {
    const listeners = {}, messages = [];
    const opener = { closed: false, postMessage: message => messages.push(message) };
    const start = { hidden: false };
    const window = {
        opener,
        addEventListener: (type, callback) => { listeners[type] = callback; },
        eclyricsVideoStage: {
            CHANNEL: 'video',
            create: () => ({ update: async () => true, destroy() {}, play: async () => {} }),
            validate: payload => payload,
        },
    };
    const document = {
        getElementById: id => id === 'video-prompter-start' ? start : {},
        addEventListener() {},
    };
    vm.runInNewContext(read('video-prompter/prompter.js'), {
        window, document, location: { origin: 'https://example.org' },
    });

    await start.onclick();

    assert.equal(start.hidden, true, 'successful playback hides the Start button');
    assert.deepEqual(messages.map(message => message.type), ['ready', 'playback-started']);
    assert.equal(messages.at(-1).channel, 'video');
    assert.equal(messages.at(-1).type, 'playback-started');
});

test('prompter arrow keys request manual line changes and ignore modified or unrelated keys', () => {
    const listeners = {}, sent = [];
    const opener = { closed: false, postMessage: message => sent.push(message) };
    const window = {
        opener,
        addEventListener(type, fn) { listeners[type] = fn; },
        eclyricsVideoStage: {
            CHANNEL: 'video',
            create: () => ({ update: async () => true, destroy() {}, play: async () => {} }),
            validate: payload => payload,
        },
    };
    const document = {
        getElementById: () => ({ hidden: true }),
        addEventListener(type, fn) { listeners[`document:${type}`] = fn; },
    };
    vm.runInNewContext(read('video-prompter/prompter.js'), { window, document, location: { origin: 'https://example.org' } });

    const keydown = listeners['document:keydown'];
    const down = { key: 'ArrowDown', preventDefault() { this.prevented = true; } };
    const up = { key: 'ArrowUp', preventDefault() { this.prevented = true; } };
    const repeatedDown = { key: 'ArrowDown', repeat: true, preventDefault() { this.prevented = true; } };
    const repeatedUp = { key: 'ArrowUp', repeat: true, preventDefault() { this.prevented = true; } };
    const modified = { key: 'ArrowDown', ctrlKey: true, preventDefault() { this.prevented = true; } };
    const other = { key: 'Enter', preventDefault() { this.prevented = true; } };
    keydown(down); keydown(repeatedDown); keydown(repeatedDown); keydown(up); keydown(repeatedUp); keydown(repeatedUp); keydown(modified); keydown(other);

    assert.deepEqual(sent.map(message => message.type), ['ready', 'advance', 'advance']);
    assert.deepEqual(sent.slice(1).map(message => message.delta), [1, -1]);
    assert.equal(down.prevented, true);
    assert.equal(up.prevented, true);
    assert.equal(repeatedDown.prevented, undefined);
    assert.equal(repeatedUp.prevented, undefined);
    assert.equal(modified.prevented, undefined);
    assert.equal(other.prevented, undefined);
});
