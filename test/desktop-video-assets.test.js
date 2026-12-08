const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const test = require('node:test');

const repoRoot = path.resolve(__dirname, '..');
const hostedVideoFiles = [
    'white-stars.mp4',
    'blue-weightless.mp4',
    'green-lense-glare.mp4',
    'orange-hexagons.mp4',
    'pink-hearts.mp4',
    'purple-fiber.mp4',
    'purple-lense-glare.mp4',
];

async function loadBackgroundCatalogue({ tauri = false, loadError = null } = {}) {
    const backgroundStatuses = [], requestedUrls = [], selectedBackgrounds = [];
    const mediaCalls = { load: 0, probe: 0, save: 0 };
    const panel = {
        classList: { contains: () => false },
        addEventListener() {},
    };
    const mediaApi = {
        async load(entry) {
            mediaCalls.load++;
            requestedUrls.push(entry.url);
            if (loadError) throw loadError;
            return new Blob(['video'], { type: 'video/mp4' });
        },
        async save() { mediaCalls.save++; return true; },
    };
    const window = {
        eclyricsVideoLyrics: {
            panel,
            getState: () => ({ background: selectedBackgrounds.at(-1) || null }),
            setBackground: background => selectedBackgrounds.push(background),
            status() {},
            backgroundStatus: (message, error) => backgroundStatuses.push({ message, error }),
        },
        eclyricsVideoLocalMedia: {
            create: () => mediaApi,
            probe: async () => { mediaCalls.probe++; },
        },
    };
    if (tauri) window.eclyricsTauriBridge = { isTauri: true };

    function element(tag = 'div') {
        const listeners = new Map();
        const node = {
            tagName: tag.toUpperCase(),
            children: [],
            dataset: {},
            attributes: {},
            style: {},
            classList: {
                add(name) { node.className = `${node.className || ''} ${name}`.trim(); },
                contains(name) { return (node.className || '').split(/\s+/).includes(name); },
            },
            setAttribute(name, value) { this.attributes[name] = String(value); },
            addEventListener(name, callback) { listeners.set(name, callback); },
            removeEventListener(name, callback) { if (listeners.get(name) === callback) listeners.delete(name); },
            append(...children) { this.children.push(...children); },
            after() {},
            play() { return Promise.resolve(); },
            pause() {},
            load() {},
            removeAttribute(name) { delete this[name]; },
            listeners,
            querySelector(selector) {
                const matches = candidate => selector.startsWith('.') ? candidate.classList.contains(selector.slice(1))
                    : selector === '[role=status]' ? candidate.attributes.role === 'status'
                        : selector === 'button' ? candidate.tagName === 'BUTTON' : false;
                const find = candidate => {
                    if (matches(candidate)) return candidate;
                    for (const child of candidate.children) {
                        const found = find(child);
                        if (found) return found;
                    }
                    return null;
                };
                return this.children.map(find).find(Boolean) || null;
            },
            close() { this.open = false; listeners.get('close')?.(); },
            showModal() { this.open = true; },
        };
        if (tag === 'dialog') {
            const grid = element('div');
            grid.className = 'video-background-grid';
            const message = element('p');
            message.setAttribute('role', 'status');
            const closeButton = element('button');
            node.append(closeButton, grid, message);
        }
        return node;
    }

    const document = {
        activeElement: { focus() {} },
        body: element('body'),
        createElement: element,
        addEventListener() {},
    };
    const source = fs.readFileSync(path.join(repoRoot, 'public/js/features/video-lyrics/backgrounds.js'), 'utf8');
    vm.runInNewContext(source, {
        window,
        document,
        URL,
        Blob,
        TypeError,
        MutationObserver: class { observe() {} disconnect() {} },
    });

    return { window, requestedUrls, selectedBackgrounds, backgroundStatuses, mediaCalls };
}

test('Tauri stages the existing frontend without packaging the seven built-in videos', async t => {
    const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'eclyrics-desktop-assets-'));
    t.after(() => fs.rmSync(temporaryRoot, { recursive: true, force: true }));
    const sourceDir = path.join(temporaryRoot, 'public');
    const destinationDir = path.join(temporaryRoot, 'desktop-frontend');
    fs.mkdirSync(path.join(sourceDir, 'assets/videos'), { recursive: true });
    fs.mkdirSync(path.join(sourceDir, 'assets/fonts'), { recursive: true });
    fs.mkdirSync(path.join(sourceDir, 'js/features'), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'index.html'), '<main>EC Lyrics</main>');
    fs.writeFileSync(path.join(sourceDir, 'assets/fonts/example.ttf'), 'font');
    fs.writeFileSync(path.join(sourceDir, 'js/features/app.js'), 'window.app = true;');
    fs.writeFileSync(path.join(sourceDir, 'assets/videos/custom.mp4'), 'keep other media');
    for (const filename of hostedVideoFiles) {
        fs.writeFileSync(path.join(sourceDir, 'assets/videos', filename), 'large hosted video');
    }
    fs.mkdirSync(destinationDir, { recursive: true });
    fs.writeFileSync(path.join(destinationDir, 'stale-output.txt'), 'old staging output');

    const { stageDesktopFrontend } = await import(pathToFileURL(path.join(repoRoot, 'desktop/scripts/stage-desktop-frontend.mjs')));
    await stageDesktopFrontend({ sourceDir, destinationDir });

    assert.equal(fs.readFileSync(path.join(destinationDir, 'index.html'), 'utf8'), '<main>EC Lyrics</main>');
    assert.equal(fs.readFileSync(path.join(destinationDir, 'assets/fonts/example.ttf'), 'utf8'), 'font');
    assert.equal(fs.readFileSync(path.join(destinationDir, 'js/features/app.js'), 'utf8'), 'window.app = true;');
    assert.equal(fs.readFileSync(path.join(destinationDir, 'assets/videos/custom.mp4'), 'utf8'), 'keep other media');
    assert.equal(fs.existsSync(path.join(destinationDir, 'stale-output.txt')), false, 'staging replaces stale output');
    for (const filename of hostedVideoFiles) {
        assert.equal(fs.existsSync(path.join(destinationDir, 'assets/videos', filename)), false, `${filename} is fetched from Hosting, not bundled`);
    }

    const config = JSON.parse(fs.readFileSync(path.join(repoRoot, 'desktop/tauri.conf.json'), 'utf8'));
    const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'desktop/package.json'), 'utf8'));
    assert.equal(config.build.frontendDist, 'desktop-frontend', 'Tauri packages the staged frontend');
    assert.match(packageJson.scripts['build:desktop-assets'], /node scripts\/stage-desktop-frontend\.mjs/, 'the Tauri asset build runs the staging step');
});

test('browser backgrounds keep their Blob/cache path while Tauri uses direct Hosting URLs', async () => {
    const browser = await loadBackgroundCatalogue();
    const desktop = await loadBackgroundCatalogue({ tauri: true });
    const expectedPaths = hostedVideoFiles.map(filename => `assets/videos/${filename}`);
    expectedPaths[0] += '?v=2';

    assert.deepEqual(
        Array.from(browser.window.eclyricsVideoBackgrounds.catalogue, entry => entry.url),
        expectedPaths,
        'the website retains its existing relative video asset paths',
    );
    assert.deepEqual(
        Array.from(desktop.window.eclyricsVideoBackgrounds.catalogue, entry => entry.url),
        expectedPaths.map(url => new URL(url, 'https://eclyrics.web.app/').href),
        'Tauri stages only canonical built-in URLs from the existing HTTPS Hosting origin',
    );

    await browser.window.eclyricsVideoBackgrounds.select(browser.window.eclyricsVideoBackgrounds.catalogue[0], { close: false });
    assert.equal(browser.requestedUrls[0], 'assets/videos/white-stars.mp4?v=2');
    assert.deepEqual(browser.mediaCalls, { load: 1, probe: 1, save: 1 }, 'browser playback retains its download, probe, and IndexedDB save path');
    assert.equal(browser.selectedBackgrounds[0].blob.type, 'video/mp4');
    assert.equal(Object.hasOwn(browser.selectedBackgrounds[0], 'url'), false);

    await desktop.window.eclyricsVideoBackgrounds.select(desktop.window.eclyricsVideoBackgrounds.catalogue[0], { close: false });
    assert.deepEqual(desktop.mediaCalls, { load: 0, probe: 0, save: 0 }, 'Tauri never downloads a Blob or touches the persistent media cache for built-in backgrounds');
    assert.deepEqual(JSON.parse(JSON.stringify(desktop.selectedBackgrounds[0])), {
        id: 'white-stars',
        version: '2',
        name: 'Background 1',
        url: 'https://eclyrics.web.app/assets/videos/white-stars.mp4?v=2',
    });
});

test('browser built-in download failures retain the existing retryable offline message', async () => {
    const browser = await loadBackgroundCatalogue({ loadError: new TypeError('Failed to fetch') });
    await browser.window.eclyricsVideoBackgrounds.select(browser.window.eclyricsVideoBackgrounds.catalogue[1], { close: false });

    assert.deepEqual(browser.backgroundStatuses.at(-1), {
        message: 'This background is unavailable offline. Connect and try again, or choose a personal video.',
        error: true,
    });
    assert.deepEqual(browser.mediaCalls, { load: 1, probe: 0, save: 0 });
    assert.deepEqual(browser.selectedBackgrounds, []);
});
