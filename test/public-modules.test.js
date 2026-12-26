const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const repoRoot = path.resolve(__dirname, '..');

function loadBrowserScript(relativePath, setup = {}) {
    const window = setup.window || {};
    const context = {
        window,
        console,
        setTimeout,
        clearTimeout,
        requestAnimationFrame: () => 0,
        ...setup,
    };
    context.globalThis = context;
    vm.runInNewContext(
        fs.readFileSync(path.join(repoRoot, relativePath), 'utf8'),
        context,
        { filename: relativePath },
    );
    return window;
}

function divById(source, id) {
    const opening = new RegExp(`<div\\b(?=[^>]*\\bid="${id}"(?:\\s|>))[^>]*>`, 'i').exec(source);
    if (!opening) return null;

    const tag = /<\/?div\b[^>]*>/gi;
    tag.lastIndex = opening.index;
    let depth = 0;
    let match;
    while ((match = tag.exec(source))) {
        depth += match[0].startsWith('</') ? -1 : 1;
        if (depth === 0) return source.slice(opening.index, tag.lastIndex);
    }
    return null;
}

test('song model omits original versions and formats named versions in uppercase', () => {
    const window = loadBrowserScript('public/js/library/song-model.js');
    const model = window.eclyricsSongModel;

    assert.equal(model.formatSongVersionDisplay('Original'), '');
    assert.equal(model.formatSongVersionDisplay('Congregational'), 'CONGREGATIONAL');
    assert.equal(model.formatSongVersionDisplay('K&T, Original'), 'K&T, ORIGINAL');
});

test('Text, Image, and Video use the same Broadcast choices with NDI hidden outside desktop', () => {
    const dialogs = [
        {
            kind: 'Text',
            path: 'public/modules/text-lyrics.html',
            dialogId: 'share-text-prompt-dialog',
            legacyPrefix: 'share-text-prompt',
        },
        {
            kind: 'Image',
            path: 'public/modules/image-lyrics.html',
            dialogId: 'image-prompt-share-dialog',
            legacyPrefix: 'image-prompt-share',
        },
        {
            kind: 'Video',
            path: 'public/modules/video-lyrics.html',
            dialogId: 'video-prompt-share-dialog',
            legacyPrefix: 'video-prompt-share',
        },
    ];

    for (const { kind, path: modulePath, dialogId, legacyPrefix } of dialogs) {
        const source = fs.readFileSync(path.join(repoRoot, modulePath), 'utf8');
        const dialog = divById(source, dialogId);
        assert.ok(dialog, `${kind} share dialog is present`);

        const visibleText = dialog.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
        assert.match(visibleText, new RegExp(`Broadcast ${kind} Lyrics`, 'i'));
        assert.match(visibleText, /External display/i);
        assert.match(visibleText, /Broadcast link/i);
        assert.match(visibleText, /Let up to two people follow this prompt in a browser/i);
        assert.match(visibleText, /Revoke a link here to end access/i);
        assert.doesNotMatch(visibleText, /download|helper|credential|private address|one-time/i);
        assert.match(dialog, /id="[a-z-]+-broadcast-ndi-card"[^>]*hidden/,
            `${kind} NDI card starts hidden until Windows desktop capability is confirmed`);
        for (const output of ['display', 'ndi', 'link']) {
            assert.ok(dialog.includes(`id="${kind.toLowerCase()}-broadcast-select-${output}"`), `${kind} can select ${output}`);
        }
        assert.ok(dialog.includes(`id="${kind.toLowerCase()}-broadcast-apply"`), `${kind} applies selected outputs together`);
        for (const suffix of ['copy', 'revoke', 'link', 'status']) {
            assert.ok(dialog.includes(`id="${legacyPrefix}-${suffix}"`), `${kind} retains ${legacyPrefix}-${suffix}`);
        }
    }

    const textController = fs.readFileSync(path.join(repoRoot, 'public/js/features/prompt-sharing/session.js'), 'utf8');
    const imageController = fs.readFileSync(path.join(repoRoot, 'public/js/features/image-lyrics/index.js'), 'utf8');
    const videoController = fs.readFileSync(path.join(repoRoot, 'public/js/features/video-lyrics/output.js'), 'utf8');
    for (const controller of [textController, imageController, videoController]) {
        assert.match(controller, /ndiCard\.hidden\s*=\s*!?(?:supported|windowsSupported)/,
            'NDI visibility follows the platform capability');
        assert.match(controller, /desktop\s*&&\s*tauriBridge\.isWindows/,
            'NDI is offered only in the Windows desktop app; browser options remain display and link');
    }

    assert.match(textController, /async function applySelectedOutputs\(\)[\s\S]*?externalSelected\.checked[\s\S]*?ndiSelected\.checked[\s\S]*?linkSelected\.checked/);
    assert.match(imageController, /async function applyImageBroadcastOutputs\(\)[\s\S]*?externalSelected\.checked[\s\S]*?ndiSelected\.checked[\s\S]*?linkSelected\.checked/);
    assert.match(videoController, /async function applyVideoBroadcastOutputs\(\)[\s\S]*?externalSelected\.checked[\s\S]*?ndiSelected\.checked[\s\S]*?linkSelected\.checked/);
    assert.match(textController, /setOutputChoice\(elements\.externalSelected, externalActive\)/,
        'reopening the chooser reflects an already-active external display');
    assert.match(imageController, /setImageOutputChoice\(shareElements\.externalSelected,\s*imageExternalActive\)/,
        'adding a destination to Image Lyrics reflects the active prompt');
    assert.match(videoController, /setVideoOutputChoice\(shareElements\.externalSelected, hasVideoExternalOutput\(\)\)/,
        'adding a destination to Video Lyrics reflects the active prompt and Text sync state');
    assert.match(videoController, /textSyncExternal[\s\S]*?eclyricsIsTextOutputExternal/,
        'Video sync can use the existing Text prompt as its paired destination');

    const index = fs.readFileSync(path.join(repoRoot, 'public/js/features/prompt-sharing/session.js'), 'utf8');
    assert.match(videoController, /getShareState\?\.\('video'\)/);
    assert.match(index, /text:\s*'share-prompter\.html'/);
    assert.match(videoController, /createShareUrl\('share-video-prompter\.html'\)/);
    assert.match(index, /rooms\.get\('text'\)\?\.ready/);
});

test('Downloads page stays discoverable after sign-in while the shared login fragment omits the app link', () => {
    const downloads = fs.readFileSync(path.join(repoRoot, 'public/downloads.html'), 'utf8');
    const app = fs.readFileSync(path.join(repoRoot, 'public/index.html'), 'utf8');
    const signIn = fs.readFileSync(path.join(repoRoot, 'public/modules/sign-in.html'), 'utf8');
    const config = JSON.parse(fs.readFileSync(path.join(repoRoot, 'firebase.json'), 'utf8'));

    const nav = app.match(/<nav class="sidebar-nav"[^>]*>([\s\S]*?)<\/nav>/)?.[1] || '';
    assert.match(nav, /data-panel="video"[\s\S]*?id="sidebar-desktop-download"[\s\S]*?data-panel="admin"/,
        'desktop downloads appears after Video and before Admin in the sidebar');
    assert.match(app, /href="\/downloads"[^>]*aria-label="Desktop app downloads"/i,
        'the signed-in sidebar keeps its desktop downloads link');
    const bootstrap = fs.readFileSync(path.join(repoRoot, 'public/js/core/app-bootstrap.js'), 'utf8');
    assert.match(bootstrap, /desktopDownloadLink\s*&&\s*window\.eclyricsTauriBridge\?\.isTauri[\s\S]*?desktopDownloadLink\.hidden\s*=\s*true/,
        'the desktop app hides its own download link');
    assert.doesNotMatch(signIn, /href=["'][^"']*downloads/i,
        'the shared sign-in fragment has no desktop download link in browser or Tauri');
    assert.doesNotMatch(signIn, /Looking for the desktop app/i);
    assert.match(downloads, /<h1>Downloads<\/h1>/i);
    assert.match(downloads, /Windows 10\/11[\s\S]*?Coming soon/i);
    assert.match(downloads, /Apple silicon Mac[\s\S]*?Coming soon/i);
    assert.doesNotMatch(downloads, /EC Lyrics Share/i);
    assert.doesNotMatch(downloads, /https?:\/\/[^\s"']*github\.com/i);
    assert.doesNotMatch(downloads, /\.exe|\.dmg|download="/i, 'the WIP page does not advertise unavailable binaries');
    assert.ok(config.hosting.rewrites.some(rewrite => rewrite.source === '/downloads' && rewrite.destination === '/downloads.html'));
});

test('decorative blue toolbar stripes are removed while visible keyboard focus remains', () => {
    const textCss = fs.readFileSync(path.join(repoRoot, 'public/assets/css/index.css'), 'utf8');
    const imageCss = fs.readFileSync(path.join(repoRoot, 'public/assets/css/image-lyrics.css'), 'utf8');
    const ruleBody = (css, selector) => css.match(new RegExp(`${selector}\\s*\\{([^}]+)\\}`))?.[1] || '';
    const textToolbar = ruleBody(textCss, '\\.lyrics-toolbar');
    const imageToolbar = ruleBody(imageCss, '\\.image-lyrics-toolbar');

    assert.ok(textToolbar);
    assert.ok(imageToolbar);
    assert.doesNotMatch(textToolbar, /border-left[^;]*var\(--blue-mid\)/);
    assert.doesNotMatch(imageToolbar, /border-left[^;]*var\(--blue-mid\)/);
    assert.match(textCss, /\.block-toolbar-title-btn:focus-visible\s*\{[^}]*box-shadow:\s*0 0 0 2px var\(--lyrics-focus-ring\)/s);
    assert.match(imageCss, /\.image-lyrics-block:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--blue-mid\)/s);

    const auth = fs.readFileSync(path.join(repoRoot, 'public/js/auth/auth.js'), 'utf8');
    assert.match(auth, /setAdminNavVisibility\(window\.__eclyricsAuth\.isAdmin\)/,
        'Admin navigation remains controlled by the existing admin permission check');
});

test('closing the Text external prompt clears its active display state', () => {
    const editor = fs.readFileSync(path.join(repoRoot, 'public/js/features/editor/index.js'), 'utf8');
    const openCheck = editor.match(/function isPrompterWindowOpen\(\)\s*\{[\s\S]*?\n\}/)?.[0] || '';
    const activeGetter = editor.match(/window\.eclyricsIsTextOutputExternal\s*=\s*\(\)\s*=>\s*\{[\s\S]*?\n\};/)?.[0] || '';
    assert.ok(openCheck && activeGetter, 'Text output tracks its external window state');

    const window = {};
    const context = {
        window,
        prompterPopupWindow: { closed: true },
        prompterBoundTabId: 7,
        hasTextBroadcastLink: () => false,
        textExternalOutputActive: true,
    };
    vm.runInNewContext(`${openCheck}\n${activeGetter}`, context);

    assert.equal(window.eclyricsIsTextOutputExternal(), false);
    assert.equal(context.prompterPopupWindow, null);
    assert.equal(context.prompterBoundTabId, null);
    assert.equal(context.textExternalOutputActive, false);
});

test('stopping Text NDI clears On while preserving an inactive pending Broadcast link choice', () => {
    const controller = fs.readFileSync(path.join(repoRoot, 'public/js/features/prompt-sharing/session.js'), 'utf8');
    const snippets = ['setOutputChoice', 'refreshOutputSelections', 'updateNdiControls'].map(name =>
        controller.match(new RegExp(`function ${name}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n    \\}`))?.[0] || '');
    assert.ok(snippets.every(Boolean), 'Text exposes the output refresh path used by its NDI stop handler');

    const choice = () => ({ checked: false, disabled: false, nextElementSibling: { textContent: '' } });
    const elements = {
        dialog: { hidden: false }, ndiCard: {}, monitorWrap: {}, ndiStop: {}, ndiStatus: { textContent: '' },
        externalSelected: choice(), ndiSelected: choice(), linkSelected: choice(),
    };
    const context = {
        elements,
        externalActive: false,
        ndiActive: true,
        tauriBridge: { isTauri: true, isWindows: true },
        ndiDiagnosticsControls: { refresh() {} },
        rooms: new Map(),
        setNdiStatus() {},
        window: { eclyricsIsTextOutputExternal: () => false },
    };
    vm.runInNewContext(`${snippets.join('\n')}\nthis.refreshOutputSelections = refreshOutputSelections; this.updateNdiControls = updateNdiControls;`, context);
    context.updateNdiControls();
    assert.equal(elements.ndiSelected.checked, true);
    assert.equal(elements.ndiSelected.disabled, true);
    assert.equal(elements.ndiSelected.nextElementSibling.textContent, 'On');

    elements.linkSelected.checked = true;
    context.ndiActive = false;
    context.updateNdiControls();
    assert.equal(elements.ndiSelected.checked, false, 'stopping NDI clears its active On state');
    assert.equal(elements.ndiSelected.disabled, false);
    assert.equal(elements.ndiSelected.nextElementSibling.textContent, 'Add');
    assert.equal(elements.linkSelected.checked, true, 'refreshing NDI does not discard a pending link selection');
});

test('smart quote normalization converts apostrophe and double-quote variants by context', () => {
    const window = loadBrowserScript('public/js/features/editor/smart-quotes.js');
    const normalize = window.eclyricsSmartQuotes.normalizeSmartQuotes;
    const input = `‘Di ‚wag ‛to ＇yan May’rong lumbay sa ‘yong mata H‘wag mangamba Kailan ma’y ‘di ka mag-iisa "My Way" „Another Way‟ ＂Last Way＂`;

    assert.equal(
        normalize(input),
        `’Di ’wag ’to ’yan May’rong lumbay sa ’yong mata H’wag mangamba Kailan ma’y ’di ka mag-iisa “My Way” “Another Way” “Last Way”`,
    );
});

test('smart quote normalization maps every requested single-quote form to an apostrophe', () => {
    const window = loadBrowserScript('public/js/features/editor/smart-quotes.js');
    const normalize = window.eclyricsSmartQuotes.normalizeSmartQuotes;

    assert.equal(normalize("'‘‛＇ʼʻˈ\u0060"), '’’’’’’’’');
    assert.equal(normalize('‘quoted’ \u0060word\u0060'), '’quoted’ ’word’');
    assert.equal(normalize('"quoted"'), '“quoted”');
    assert.equal(normalize('“quoted“'), '“quoted”');
});

test('future Firestore payloads normalize quote variants without changing audit fields', () => {
    const window = loadBrowserScript('public/js/features/editor/smart-quotes.js');
    loadBrowserScript('public/js/library/song-model.js', { window });
    const timestamp = { seconds: 123 };
    const payload = window.eclyricsSongModel.buildFirestorePayload(
        {
            title: '‘Di Ka Mag-iisa',
            lyrics: `Kapatid ko, H‘wag mangamba “Araw”`,
            version: 'Congregational',
            adaptOf: '“My Way”',
        },
        { email: 'admin@example.com' },
        () => timestamp,
    );

    assert.equal(payload.title, '’Di Ka Mag-iisa');
    assert.equal(payload.lyrics, `Kapatid ko, H’wag mangamba “Araw”`);
    assert.equal(payload.version, 'Congregational');
    assert.equal(payload['adapt-of'], '“My Way”');
    assert.equal(payload['last-modified'], timestamp);
});

test('song model labels matching adaptation titles and names their differing source', () => {
    const window = loadBrowserScript('public/js/library/song-model.js');
    const model = window.eclyricsSongModel;
    const adaptation = { title: 'PANGAKO KO', category: ['ADAPTATION'], adaptOf: 'My Way' };
    const sameTitle = { title: 'PANGAKO KO', category: ['ADAPTATION'], adaptOf: 'pangako ko' };
    const nonAdaptation = { title: 'PANGAKO KO', category: ['ORIGINAL'], adaptOf: 'pangako ko' };

    assert.equal(model.getSongAdaptationLabel(adaptation), '(Adaptation of “My Way”)');
    assert.equal(model.getSongAdaptationLabel(sameTitle), '(Adaptation)');
    assert.equal(model.getSongAdaptationLabel(nonAdaptation), '');
});

test('lineup parser omits the adaptation marker from exported lyrics', () => {
    const source = fs.readFileSync(path.join(repoRoot, 'public/js/features/editor/port.js'), 'utf8');
    const window = {};
    const context = {
        window,
        document: { getElementById: () => null, addEventListener: () => {} },
        console,
        setTimeout,
        clearTimeout,
    };
    context.globalThis = context;
    vm.runInNewContext(`${source}\nwindow.testParseBlockSummary = parseBlockSummary;`, context, {
        filename: 'public/js/features/editor/port.js',
    });

    const summary = window.testParseBlockSummary('PANGAKO KO\n(Adaptation)\n\nFirst lyric line');

    assert.equal(summary.title, 'PANGAKO KO');
    assert.equal(summary.lyrics, 'First lyric line');
});

test('Text prompt formatter keeps Interlude, Instrumental, and Adaptation cue lines visible', () => {
    const source = fs.readFileSync(path.join(repoRoot, 'public/js/features/editor/textformatting.js'), 'utf8');
    const window = {};
    const context = { window };
    context.globalThis = context;
    vm.runInNewContext(`${source}\nwindow.testFormatText = formatText;`, context, {
        filename: 'public/js/features/editor/textformatting.js',
    });

    assert.equal(window.testFormatText('(Adaptation)'), '<span data-prompter-source-line="0"><em>(Adaptation)</em></span>');
    assert.equal(window.testFormatText('(Adaptation of “My Way”)'), '<span data-prompter-source-line="0"><em>(Adaptation of “My Way”)</em></span>');
    assert.equal(window.testFormatText('Adaptation\n(Adaptation)'), [
        '<span data-prompter-source-line="0">Adaptation</span>',
        '<span data-prompter-source-line="1"><em>(Adaptation)</em></span>',
    ].join('\n'), 'Text Lyrics keeps bare and parenthesized Adaptation text visible');

    const sourceLyrics = [
        'Opening lyric',
        'Interlude',
        'INSTRUMENTAL',
        '(interlude)',
        ' ( Instrumental ) ',
        ' (  iNTeRlUdE  ) ',
        'The Interlude returns in this mixed-content line',
        'Instrumental cue remains visible here',
        'Closing lyric',
    ].join('\n');
    const originalSourceLyrics = sourceLyrics;
    assert.equal(window.testFormatText(sourceLyrics), [
        '<span data-prompter-source-line="0">Opening lyric</span>',
        '<span data-prompter-source-line="1"><em>Interlude</em></span>',
        '<span data-prompter-source-line="2"><em>INSTRUMENTAL</em></span>',
        '<span data-prompter-source-line="3"><em>(interlude)</em></span>',
        '<span data-prompter-source-line="4"> <em>( Instrumental )</em> </span>',
        '<span data-prompter-source-line="5"> <em>(  iNTeRlUdE  )</em> </span>',
        '<span data-prompter-source-line="6">The <em>Interlude</em> returns in this mixed-content line</span>',
        '<span data-prompter-source-line="7"><em>Instrumental</em> cue remains visible here</span>',
        '<span data-prompter-source-line="8">Closing lyric</span>',
    ].join('\n'), 'bare and parenthesized cues remain visible in Text formatting with source indexes intact');
    assert.equal(sourceLyrics, originalSourceLyrics, 'formatting does not mutate the source lyrics');
});

test('song search fallback matches title, adaptation source, and lyrics with limits', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const search = window.eclyricsSongSearch;
    const songs = [
        { id: '1', title: 'Pangako Ko', adaptOf: 'My Way', hymnNum: '', lyrics: 'A promise in the night' },
        { id: '2', title: 'A New Meaning', adaptOf: '', hymnNum: '12', lyrics: 'A song about hope' },
        { id: '3', title: 'Other Song', adaptOf: '', hymnNum: '', lyrics: 'A promise for tomorrow' },
    ];

    assert.deepEqual(search.search(songs, null, 'my way', 10).map((song) => song.id), ['1']);
    assert.deepEqual(search.search(songs, null, 'promise', 1).map((song) => song.id), ['1']);
    assert.deepEqual(search.search(songs, null, '', 2).length, 2);
});

test('Add Lyrics ranks complete titles, lyric phrases, same-field matches, then scattered fuzzy matches', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const search = window.eclyricsSongSearch;
    const songs = [
        { id: 'scattered-fuzzy', title: 'hope', adaptOf: 'morning', lyrics: 'A juyful song' },
        { id: 'same-field', title: 'Another title', adaptOf: 'hope morning joyful', lyrics: '' },
        { id: 'lyric-phrase', title: 'A different title', lyrics: 'Hope morning joyful brings a new day' },
        { id: 'complete-title', title: 'Hope Morning Joyful', lyrics: '' },
    ];

    assert.deepEqual(
        search.matchSongsForAddLyrics(songs, 'hope morning joyful').map((song) => song.id),
        ['complete-title', 'lyric-phrase', 'same-field', 'scattered-fuzzy'],
    );
});

test('Add Lyrics ranks an unquoted contiguous lyric phrase above noncontiguous same-field terms', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const search = window.eclyricsSongSearch;
    const songs = [
        { id: 'noncontiguous', title: 'A Song', lyrics: 'Hope arrives each day in the morning' },
        { id: 'contiguous', title: 'Another Song', lyrics: 'Hope morning brings a new day' },
    ];

    assert.deepEqual(
        search.matchSongsForAddLyrics(songs, 'hope morning').map((song) => song.id),
        ['contiguous', 'noncontiguous'],
    );
});

test('Add Lyrics mixed queries award lyric-phrase rank only when the full ordered query is contiguous', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const search = window.eclyricsSongSearch;
    const songs = [
        {
            id: 'only-quoted-part-contiguous',
            title: 'A Song',
            lyrics: 'Hope morning begins the day, and joyful voices fill the night',
        },
        { id: 'full-query-contiguous', title: 'Another Song', lyrics: 'Hope morning joyful voices fill the night' },
    ];

    assert.deepEqual(
        search.matchSongsForAddLyrics(songs, '"hope morning" joyful').map((song) => song.id),
        ['full-query-contiguous', 'only-quoted-part-contiguous'],
    );
});

test('Add Lyrics ranks exact same-field matches above fuzzy contiguous lyric phrases', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const search = window.eclyricsSongSearch;
    const songs = [
        { id: 'fuzzy-phrase', title: 'A Song', lyrics: 'Hope mornng brings joy' },
        { id: 'exact-same-field', title: 'Another Song', lyrics: 'Hope arrives each morning with joy' },
    ];

    assert.deepEqual(
        search.matchSongsForAddLyrics(songs, 'hope morning joy').map((song) => song.id),
        ['exact-same-field', 'fuzzy-phrase'],
    );
});

test('Add Lyrics ranks exact same-field matches above prefix-only same-field matches', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const search = window.eclyricsSongSearch;
    const songs = [
        { id: 'prefix', title: 'A Song', lyrics: 'Hopeful mornings bring joy' },
        { id: 'exact', title: 'Another Song', lyrics: 'Hope morning brings joy' },
    ];

    assert.deepEqual(
        search.matchSongsForAddLyrics(songs, 'hope morning joy').map((song) => song.id),
        ['exact', 'prefix'],
    );
});

test('Add Lyrics ranks an exact lyric term above a prefix title term within the same tier', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const search = window.eclyricsSongSearch;
    const songs = [
        { id: 'prefix-title', title: 'Hopeful Song', adaptOf: 'Morning', lyrics: 'Joy' },
        { id: 'exact-lyrics', title: 'Another Song', adaptOf: 'Morning', hymnNum: 'Joy', lyrics: 'Hope' },
    ];

    assert.deepEqual(
        search.matchSongsForAddLyrics(songs, 'hope morning joy').map((song) => song.id),
        ['exact-lyrics', 'prefix-title'],
    );
});

test('Add Lyrics quoted phrases stay within word boundaries and a single field', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const search = window.eclyricsSongSearch;
    const songs = [
        { id: 'exact-phrase', title: 'A Song', lyrics: 'Hope morning brings a new day' },
        { id: 'split-fields', title: 'Hope', adaptOf: 'Morning', lyrics: '' },
        { id: 'inside-word', title: 'A Song', lyrics: 'Unhope morning brings a new day' },
    ];

    assert.deepEqual(
        search.matchSongsForAddLyrics(songs, '"hope morning"').map((song) => song.id),
        ['exact-phrase'],
    );
});

test('Add Lyrics accepts a missing-character typo in multiword titles and lyrics', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const search = window.eclyricsSongSearch;
    const songs = [
        { id: 'title-typo', title: 'Amazing Grace', lyrics: '' },
        { id: 'lyrics-typo', title: 'A Different Song', lyrics: 'Bright morning opens up the sky' },
    ];

    assert.deepEqual(search.matchSongsForAddLyrics(songs, 'amazing grce').map((song) => song.id), ['title-typo']);
    assert.deepEqual(search.matchSongsForAddLyrics(songs, 'bright mornng').map((song) => song.id), ['lyrics-typo']);
});

test('Add Lyrics rejects unrelated words and short non-prefix typo queries', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const search = window.eclyricsSongSearch;
    const songs = [{ id: 'grace', title: 'Amazing Grace', lyrics: 'A song about grace' }];

    assert.deepEqual(search.matchSongsForAddLyrics(songs, 'xylophone').map((song) => song.id), []);
    assert.deepEqual(search.matchSongsForAddLyrics(songs, 'gq').map((song) => song.id), []);
});

test('Add Lyrics matches compact search terms against hyphenated titles without accepting arbitrary infixes', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const search = window.eclyricsSongSearch;
    const song = { id: 'hyphenated-title', title: 'Ama Salamat (Sa Pag-ibig Mong Wagas)', lyrics: '' };

    assert.deepEqual(search.matchSongsForAddLyrics([song], 'pagibig mong wagas').map((match) => match.id), [
        'hyphenated-title',
    ]);
    assert.deepEqual(search.searchAdmin([song], null, 'pagibig mong wagas').map((match) => match.id), [
        'hyphenated-title',
    ]);
    assert.deepEqual(search.matchSongsForAddLyrics([song], 'pag').map((match) => match.id), ['hyphenated-title']);
    assert.deepEqual(search.matchSongsForAddLyrics([song], 'ibig').map((match) => match.id), ['hyphenated-title']);
    assert.deepEqual(search.matchSongsForAddLyrics([song], 'gibi').map((match) => match.id), []);
});

test('Add Lyrics matches and highlights the original hyphenated lyric word', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const search = window.eclyricsSongSearch;
    const song = {
        id: 'hyphenated-lyrics',
        title: 'A Different Song',
        lyrics: 'Ama Salamat, Sa Pag-ibig Mong Wagas.',
    };

    assert.deepEqual(search.matchSongsForAddLyrics([song], 'pagibig mong wagas').map((match) => match.id), [
        'hyphenated-lyrics',
    ]);
    assert.deepEqual(search.searchAdmin([song], null, 'pagibig mong wagas').map((match) => match.id), [
        'hyphenated-lyrics',
    ]);

    const details = search.getLyricsSearchPreviewDetails(song, 'pagibig mong wagas');
    assert.ok(
        details.ranges.some(({ start, end }) => details.text.slice(start, end).includes('Pag-ibig')),
        'a highlight range should cover the original hyphenated lyric word',
    );
});

test('Add Lyrics fully quoted phrase matches a hyphenated compound word', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const song = {
        id: 'hyphenated-phrase',
        title: 'A Different Song',
        lyrics: 'Pag-ibig Mong Wagas is our prayer.',
    };

    assert.deepEqual(
        window.eclyricsSongSearch.matchSongsForAddLyrics([song], '"pagibig mong wagas"').map((match) => match.id),
        ['hyphenated-phrase'],
    );
});

test('Add Lyrics unquoted hyphenated lyric phrase ranks above noncontiguous same-field terms', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const songs = [
        {
            id: 'noncontiguous',
            title: 'A Song',
            lyrics: 'Pag-ibig lights the way; Mong faith remains Wagas.',
        },
        { id: 'contiguous', title: 'Another Song', lyrics: 'Pag-ibig Mong Wagas is our prayer.' },
    ];

    assert.deepEqual(
        window.eclyricsSongSearch.matchSongsForAddLyrics(songs, 'pagibig mong wagas').map((song) => song.id),
        ['contiguous', 'noncontiguous'],
    );
});

test('fully quoted Admin exact search does not compact-match different punctuation', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const song = { id: 'hyphenated', title: 'Ama Salamat (Sa Pag-ibig Mong Wagas)', lyrics: '' };

    assert.deepEqual(
        window.eclyricsSongSearch.matchSongsForAddLyrics([song], '"pagibig mong wagas"').map((match) => match.id),
        ['hyphenated'],
    );
    assert.deepEqual(window.eclyricsSongSearch.searchAdmin([song], null, '"pagibig mong wagas"'), []);
});

test('Add Lyrics treats punctuation-joined Sa Yo as a compound in titles and lyrics', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const search = window.eclyricsSongSearch;
    const songs = [
        { id: 'title-apostrophe', title: "Sa 'Yo", lyrics: '' },
        { id: 'title-hyphen', title: 'Sa-yo', lyrics: '' },
        { id: 'lyrics-apostrophe', title: 'A Song', lyrics: "Singing Sa 'Yo today" },
        { id: 'lyrics-hyphen', title: 'Another Song', lyrics: 'Singing Sa-yo today' },
        { id: 'plain-spaced', title: 'Sa yo', lyrics: '' },
    ];
    const expected = ['title-apostrophe', 'title-hyphen', 'lyrics-apostrophe', 'lyrics-hyphen'];

    assert.deepEqual(search.matchSongsForAddLyrics(songs, 'sayo').map((song) => song.id), expected);
    assert.deepEqual(search.searchAdmin(songs, null, 'sayo').map((song) => song.id), expected);
    assert.deepEqual(search.matchSongsForAddLyrics(songs, '"sayo"').map((song) => song.id), expected);
    assert.deepEqual(search.matchSongsForAddLyrics([songs[4]], 'sayo').map((song) => song.id), []);
});

test('Add Lyrics preview highlights the original punctuation compound and exact Admin stays literal', () => {
    const window = loadBrowserScript('public/js/features/editor/smart-quotes.js');
    loadBrowserScript('public/js/library/song-search.js', { window });
    const search = window.eclyricsSongSearch;
    const song = { id: 'lyrics-apostrophe', title: 'A Song', lyrics: "Singing Sa 'Yo today" };
    const details = search.getLyricsSearchPreviewDetails(song, 'sayo');

    assert.ok(
        details.ranges.some(({ start, end }) => details.text.slice(start, end).includes("Sa 'Yo")),
        'the highlight should include the original apostrophe compound',
    );
    assert.deepEqual(search.matchSongsForAddLyrics([song], '"sayo"').map((match) => match.id), ['lyrics-apostrophe']);
    assert.deepEqual(search.searchAdmin([song], null, '"sayo"'), []);
});

test('Add Lyrics still rejects arbitrary infixes when matching punctuation compounds', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const search = window.eclyricsSongSearch;
    const song = { id: 'pagibig', title: 'Ama Salamat (Sa Pag-ibig Mong Wagas)', lyrics: '' };

    assert.deepEqual(search.matchSongsForAddLyrics([song], 'gibi').map((match) => match.id), []);
});

test('Add Lyrics preview centers a later exact lyric match', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const lyrics = `BEGINNING-ONLY MARKER. ${'pre match filler '.repeat(20)}Here is the promised light for everyone. ${'post match filler '.repeat(20)}`;
    const preview = window.eclyricsSongSearch.getLyricsSearchPreview(
        { title: 'A Song', lyrics },
        '"promised light"',
        100,
    );

    assert.match(preview, /promised light/);
    assert.match(preview, /^…/);
    assert.match(preview, /…$/);
    assert.ok(preview.length <= 100);
    assert.doesNotMatch(preview, /BEGINNING-ONLY MARKER/);
});

test('lyric preview details return excerpt-relative ranges for a later phrase', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const lyrics = `BEGINNING-ONLY MARKER. ${'pre match filler '.repeat(20)}Here is the promised light for everyone. ${'post match filler '.repeat(20)}`;
    const details = window.eclyricsSongSearch.getLyricsSearchPreviewDetails(
        { title: 'A Song', lyrics },
        '"promised light"',
        100,
    );

    assert.match(details.text, /promised light/);
    assert.equal(details.ranges.map(({ start, end }) => details.text.slice(start, end)).join(' '), 'promised light');
    assert.ok(details.ranges[0].start > 0);
    assert.ok(details.text.length <= 100);
});

test('lyric preview details highlight the actual lyric word for a typo query', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const lyrics = `BEGINNING-ONLY MARKER. ${'pre match filler '.repeat(20)}Here is the promised light for everyone. ${'post match filler '.repeat(20)}`;
    const details = window.eclyricsSongSearch.getLyricsSearchPreviewDetails(
        { title: 'A Song', lyrics },
        'promisd',
        100,
    );

    assert.equal(details.ranges.map(({ start, end }) => details.text.slice(start, end)).join(''), 'promised');
    assert.match(details.text, /promised/);
});

test('a title-complete match uses the plain preview instead of a focused lyric excerpt', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const details = window.eclyricsSongSearch.getLyricsSearchPreviewDetails(
        { title: 'Amazing Grace', lyrics: 'Amazing Grace appears again in these lyrics.' },
        'amazing grace',
    );

    assert.equal(details.titleMatch, true);
    assert.equal(details.ranges.length, 0);
    assert.equal(details.text, null);
});

test('Admin exact quoted preview highlights the literal phrase in lyrics only', () => {
    const window = loadBrowserScript('public/js/features/editor/smart-quotes.js');
    loadBrowserScript('public/js/library/song-search.js', { window });
    const details = window.eclyricsSongSearch.getLyricsSearchPreviewDetails(
        { title: 'A Different Title', lyrics: 'Sing SA ’YO today.' },
        `"sa 'yo"`,
        150,
        { exactPhrase: true },
    );

    assert.equal(details.titleMatch, false);
    assert.equal(details.ranges.length, 1);
    const { start, end } = details.ranges[0];
    assert.equal(details.text.slice(start, end), 'SA ’YO');
    assert.equal(details.ranges.length, 1, 'the range should cover the literal lyric phrase only');
});

test('Admin exact quoted preview keeps highlight offsets correct after Unicode lowercase expansions', () => {
    const window = loadBrowserScript('public/js/features/editor/smart-quotes.js');
    loadBrowserScript('public/js/library/song-search.js', { window });
    const details = window.eclyricsSongSearch.getLyricsSearchPreviewDetails(
        { title: 'A Different Title', lyrics: 'İntro\tthen\nExact Phrase appears here.' },
        '"exact phrase"',
        24,
        { exactPhrase: true },
    );

    assert.equal(details.text.slice(details.ranges[0].start, details.ranges[0].end), 'Exact Phrase');
});

test('Add Lyrics preview centers a later close typo match', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const lyrics = `BEGINNING-ONLY MARKER. ${'pre match filler '.repeat(20)}Here is the promised light for everyone. ${'post match filler '.repeat(20)}`;
    const preview = window.eclyricsSongSearch.getLyricsSearchPreview(
        { title: 'A Song', lyrics },
        'promisd',
        100,
    );

    assert.match(preview, /promised/);
    assert.match(preview, /^…/);
    assert.match(preview, /…$/);
    assert.ok(preview.length <= 100);
    assert.doesNotMatch(preview, /BEGINNING-ONLY MARKER/);
});

test('Add Lyrics preview prefers a later complete mixed query over an earlier quoted subphrase', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const lyrics = `EARLY-ONLY. Hope morning. ${'unrelated lyric filler '.repeat(20)}LATER-FULL-QUERY. Hope morning joyful brings light. ${'closing lyric filler '.repeat(20)}`;
    const preview = window.eclyricsSongSearch.getLyricsSearchPreview(
        { title: 'A Song', lyrics },
        '"hope morning" joyful',
        100,
    );

    assert.match(preview, /LATER-FULL-QUERY/);
    assert.match(preview, /Hope morning joyful/);
    assert.doesNotMatch(preview, /EARLY-ONLY/);
    assert.ok(preview.length <= 100);
});

test('metadata-only search preview falls back to the normal lyric preview', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    loadBrowserScript('public/js/library/song-model.js', { window });
    const song = { title: 'Amazing Grace', lyrics: 'First lyric line. Second lyric line.' };
    const matchPreview = window.eclyricsSongSearch.getLyricsSearchPreview(song, 'amazing', 150);

    assert.equal(matchPreview, null);
    assert.equal(
        matchPreview || window.eclyricsSongModel.truncateLyricsPreview(song.lyrics),
        'First lyric line. Second lyric line.',
    );
});

test('Admin unquoted search uses Add Lyrics ranking while shared search keeps the legacy order', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const search = window.eclyricsSongSearch;
    const songs = [
        { id: 'split-fields', title: 'Hope', adaptOf: 'Morning', lyrics: '' },
        { id: 'same-field', title: 'A Song', lyrics: 'Hope arrives each day in the morning' },
    ];

    assert.deepEqual(search.matchSongsForAddLyrics(songs, 'hope morning').map((song) => song.id), [
        'same-field',
        'split-fields',
    ]);
    const legacyResults = search.matchSongs(songs, null, 'hope morning').map((song) => song.id);
    assert.deepEqual(legacyResults, ['split-fields', 'same-field']);
    assert.deepEqual(search.search(songs, null, 'hope morning', 10).map((song) => song.id), legacyResults);
    assert.deepEqual(search.searchAdmin(songs, null, 'hope morning').map((song) => song.id), [
        'same-field',
        'split-fields',
    ]);

    const typoSong = { id: 'typo', title: 'Amazing Grace', lyrics: '' };
    assert.deepEqual(search.searchAdmin([typoSong], null, 'amazing grce').map((song) => song.id), ['typo']);
});

test('Admin quoted search matches an exact phrase across fields without normalizing spacing or punctuation', () => {
    const window = loadBrowserScript('public/js/features/editor/smart-quotes.js');
    loadBrowserScript('public/js/library/song-search.js', { window });
    const search = window.eclyricsSongSearch;
    const songs = [
        { id: 'title', title: 'Sa ’yo, Mahal' },
        { id: 'adapt', title: 'Other', adaptOf: 'SA ’YO' },
        { id: 'hymn', title: 'Other', hymnNum: 'sa ’yo' },
        { id: 'lyrics', title: 'Other', lyrics: 'Sing SA ’YO today' },
        // Quoted search normalizes the input apostrophe to match normalized saved text.
        { id: 'smart-apostrophe', title: 'Other', lyrics: 'sa ’yo' },
        { id: 'missing-apostrophe', title: 'Other', lyrics: 'sa yo' },
        { id: 'extra-space', title: 'Other', lyrics: "sa  'yo" },
        { id: 'different-punctuation', title: 'Other', lyrics: 'sa-yo' },
    ];

    const matches = search.searchAdmin(songs, null, `"sa 'yo"`);
    assert.deepEqual(
        matches.map((song) => song.id),
        ['adapt', 'lyrics', 'smart-apostrophe', 'hymn', 'title'],
    );

    // The shared search still treats quoted text as a normalized phrase.
    assert.ok(search.search(songs, null, `"sa 'yo"`, 10).some((song) => song.id === 'missing-apostrophe'));
});

test('Admin exact search accepts ASCII and smart quote delimiters while preserving hyphens', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const search = window.eclyricsSongSearch;
    const songs = [
        { id: 'hyphenated', title: 'Pag-ibig' },
        { id: 'spaced', title: 'Pag ibig' },
        { id: 'joined', title: 'Pagibig' },
    ];

    for (const query of ['"Pag-ibig"', '“Pag-ibig”']) {
        assert.deepEqual(
            search.searchAdmin(songs, null, query).map((song) => song.id),
            ['hyphenated'],
        );
    }
});

test('Admin exact quoted search is uncapped and alphabetical; unquoted results use Add Lyrics top ten', () => {
    const window = loadBrowserScript('public/js/library/song-search.js');
    const search = window.eclyricsSongSearch;
    const manyMatches = Array.from({ length: 12 }, (_, index) => ({
        id: `song-${index}`,
        title: `Song ${index}`,
        lyrics: `Sa 'yo appears here ${index}`,
    }));

    const exactMatches = search.searchAdmin(manyMatches, null, `"sa 'yo"`);
    assert.equal(exactMatches.length, 12);
    assert.deepEqual(
        exactMatches.map((song) => song.title),
        manyMatches
            .map((song) => song.title)
            .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })),
    );

    const ordinarySongs = Array.from({ length: 14 }, (_, index) => ({
        id: `ordinary-${index}`,
        title: `Unique phrase ${index}`,
        lyrics: 'An ordinary lyric',
    }));
    const query = 'unique phrase';
    assert.deepEqual(
        search.searchAdmin(ordinarySongs, null, query).map((song) => song.id),
        search.matchSongsForAddLyrics(ordinarySongs, query).slice(0, 10).map((song) => song.id),
    );
});

test('Admin rendering uses a query-centered preview for searches and opening preview for browse', () => {
    const source = fs.readFileSync(path.join(repoRoot, 'public/js/features/admin/admin-panel.js'), 'utf8');

    assert.match(
        source,
        /appendLyricsSearchPreview\(\s*metaSpan,\s*q\s*\?\s*songDisplay\(\)\?\.getLyricsSearchPreviewDetails\?\.\(song, q, 150, \{ exactPhrase: exactPhraseSearch \}\)\s*:\s*null,\s*truncateLyricsPreviewForRow\(song\.lyrics\)/,
    );
});

test('Add Lyrics and Admin preview renderers insert highlight text without using innerHTML', () => {
    const renderers = [
        'public/js/features/editor/block-source.js',
        'public/js/features/admin/admin-panel.js',
    ];

    for (const relativePath of renderers) {
        const source = fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
        const helperStart = source.indexOf('function appendLyricsSearchPreview(');
        assert.ok(helperStart >= 0, `${relativePath} should render search highlights`);
        const helperEnd = source.indexOf('function ', helperStart + 1);
        const helper = source.slice(helperStart, helperEnd);

        assert.match(helper, /document\.createTextNode/);
        assert.match(helper, /mark\.textContent/);
        assert.doesNotMatch(helper, /innerHTML/);
    }
});

test('workspace help removes the category step and skip control', () => {
    const html = fs.readFileSync(path.join(repoRoot, 'public/index.html'), 'utf8');
    const tour = fs.readFileSync(path.join(repoRoot, 'public/js/features/editor/workspace-tour.js'), 'utf8');

    assert.match(html, /<span class="sidebar-utility-label">Help<\/span>/);
    assert.match(html, /title="Help" aria-label="Help"/);
    assert.match(html, /aria-label="Close help"/);
    assert.doesNotMatch(html, /Help &amp; tour|Help and workspace tour|workspace-tour-skip|Skip tour/);
    assert.doesNotMatch(tour, /Know the library categories|workspace-tour-skip/);
});

test('block-source module exposes its internal bridge without touching the DOM at load time', () => {
    const window = loadBrowserScript('public/js/features/editor/block-source.js');
    const bridge = window.eclyricsEditorBlockSource;

    assert.equal(typeof bridge.init, 'function');
    assert.equal(typeof bridge.open, 'function');
    assert.equal(typeof bridge.close, 'function');
    assert.equal(typeof bridge.isOpen, 'function');
    assert.equal(bridge.AUTO_PASTE_MIN_CHARS, 50);
});

test('Video song selection uses the shared dialog once and leaves Text Lyrics insertion intact', async () => {
    class Element {
        constructor() {
            this.tagName = 'DIV';
            this.children = [];
            this.listeners = {};
            this.attributes = {};
            this.nextElementSibling = { textContent: '' };
            this.dataset = {};
            this.style = {};
            this.hidden = false;
            this.value = '';
            this.classList = {
                values: new Set(),
                add: (...names) => names.forEach(name => this.classList.values.add(name)),
                remove: (...names) => names.forEach(name => this.classList.values.delete(name)),
                contains: name => this.classList.values.has(name),
                toggle: (name, enabled) => enabled ? this.classList.values.add(name) : this.classList.values.delete(name),
            };
        }
        append(...children) { this.children.push(...children); }
        appendChild(child) { this.children.push(child); return child; }
        replaceChildren(...children) { this.children = children; }
        querySelector(selector) { this.queries ||= new Map(); if (!this.queries.has(selector)) this.queries.set(selector, new Element()); return this.queries.get(selector); }
        contains() { return false; }
        dispatchEvent() {}
        addEventListener(type, callback) { (this.listeners[type] ||= []).push(callback); }
        setAttribute(name, value) { this.attributes[name] = String(value); }
        removeAttribute(name) { delete this.attributes[name]; }
        focus() { this.focused = true; }
        click() { this.onclick?.(); this.listeners.click?.forEach(callback => callback()); }
        getBoundingClientRect() { return { top: 0, height: 20 }; }
        scrollTo() {}
    }
    const elements = new Map();
    const manualOptions = new Element();
    const syncToggles = [new Element()];
    const channelMessages = [], documentListeners = {}, windowListeners = {};
    let positionListener;
    class FakeBroadcastChannel {
        constructor(name) { assert.equal(name, 'eclyrics-prompter'); }
        addEventListener(type, listener) { if (type === 'message') positionListener = listener; }
        postMessage(message) { channelMessages.push(message); }
        close() {}
    }
    const document = {
        activeElement: new Element(),
        body: new Element(),
        getElementById(id) { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); },
        createElement(tagName) { const element = new Element(); element.tagName = String(tagName || 'div').toUpperCase(); return element; },
        createTextNode(text) { return { textContent: text }; },
        querySelector(selector) { return selector === '.block-source-alt' ? manualOptions : null; },
        querySelectorAll(selector) { return selector === '[data-lyrics-sync-toggle]' ? syncToggles : []; },
        addEventListener(type, handler) { documentListeners[type] = handler; },
    };
    document.getElementById('panel-text').classList.add('is-active');
    const song = { id: 'song-1', title: 'Song One', lyrics: 'First line\nInterlude\nSecond line', category: ['Original'] };
    const textInsertions = [];
    const textNavigations = [];
    let boundLineupKey = 'text-tab-a';
    const mirroredLineup = {
        lineupKey: 'text-tab-a',
        title: 'Tab 1',
        blocks: [
            { blockIndex: 0, title: 'Block One', lines: [{ sourceLineIndex: 0, text: 'First line' }, { sourceLineIndex: 1, text: 'Interlude' }, { sourceLineIndex: 2, text: 'Second line' }] },
            { blockIndex: 1, title: 'Block Two', lines: [{ sourceLineIndex: 1, text: 'Bridge line' }, { sourceLineIndex: 2, text: 'Last line' }] },
        ],
    };
    const window = {
        eclyricsEditorPrompter: {
            getBoundLineupKey: () => boundLineupKey,
            getBoundLineup: () => boundLineupKey ? mirroredLineup : null,
            getTextLineupProjection: () => ({
                activeLineupKey: 'text-tab-a', activeBlockIndex: 0, songs: [mirroredLineup],
            }),
            navigateToSourceLine: source => { textNavigations.push(source); return true; },
        },
        eclyricsSongLibrary: {
            getState: () => ({ loaded: true, count: 1 }),
            onChange() {}, start() {}, matchAllSongs: () => [song],
            getPopupSongTitle: entry => entry.title,
            formatSongVersionDisplay: () => '',
            getSongAdaptationSearchLabel: () => '',
            truncateLyricsPreview: lyrics => lyrics,
            sortSongsForCategoryFilters: matches => matches,
        },
        eclyricsSongModel: { categoryToSlug: value => value.toLowerCase() },
        addEventListener(type, handler) { windowListeners[type] = handler; },
        setInterval: () => 1,
        clearInterval() {},
    };
    const setup = { window, document, BroadcastChannel: FakeBroadcastChannel, CustomEvent: class {}, requestAnimationFrame: callback => callback(), setTimeout, clearTimeout, ResizeObserver: class { observe() {} disconnect() {} }, innerWidth: 1024 };
    loadBrowserScript('public/js/features/editor/block-source.js', setup);
    window.eclyricsEditorBlockSource.init({ applyLyricsToBlock: (...args) => textInsertions.push(args) });
    loadBrowserScript('public/js/features/video-lyrics/model.js', setup);
    loadBrowserScript('public/js/features/video-lyrics/fonts.js', setup);
    loadBrowserScript('public/js/features/video-lyrics/index.js', setup);
    window.eclyricsVideoLyrics.openOutputWindow = () => ({ ok: true });
    const blankButton = document.getElementById('video-lyrics-blank');
    assert.equal(blankButton.attributes['aria-pressed'], 'false', 'the Video workspace initializes Blank as off');
    assert.equal(blankButton.classList.contains('is-blank-active'), false);

    document.getElementById('video-lyrics-lineup').children[0].children[0].click();
    await new Promise(resolve => setImmediate(resolve));
    const dialog = document.getElementById('block-source-dialog');
    const result = document.getElementById('block-source-results').children[0].children[0];
    assert.equal(manualOptions.hidden, false, 'Video Lyrics keeps manual entry available alongside library search');
    assert.equal(dialog.classList.contains('block-source-dialog--song-selection'), true);
    result.click();

    assert.equal(window.eclyricsVideoLyrics.getState().lineup.length, 1);
    assert.equal(window.eclyricsVideoLyrics.getState().lineup[0].title, song.title);
    assert.equal(window.eclyricsEditorBlockSource.isOpen(), false);
    assert.equal(dialog.classList.contains('block-source-dialog--song-selection'), false);
    assert.equal(manualOptions.hidden, false);

    const textarea = new Element();
    window.eclyricsEditorBlockSource.open(textarea);
    await new Promise(resolve => setImmediate(resolve));
    document.getElementById('block-source-results').children[0].children[0].click();
    assert.equal(textInsertions.length, 1);
    assert.equal(textInsertions[0][0], textarea);
    assert.equal(textInsertions[0][1], song.lyrics);
    assert.equal(window.eclyricsEditorBlockSource.isOpen(), false);

    const position = (lineupKey, lineText = 'First line', blockIndex = 0, sourceLineIndex = 0) => ({ data: { type: 'eclyrics-prompter-position', lineupKey, blockIndex, sourceLineIndex, lineText } });
    const videoPopupCalls = [];
    window.eclyricsVideoLyrics.openOutputWindow = () => { videoPopupCalls.push('video'); return { ok: true }; };
    positionListener(position('text-tab-a'));
    assert.equal(window.eclyricsVideoLyrics.getState().live, null, 'Text positions are ignored until Sync binds the active lineup');

    boundLineupKey = null;
    syncToggles[0].checked = true;
    syncToggles[0].listeners.change[0]();
    assert.deepEqual(videoPopupCalls, [], 'toggling Sync with no Text window open does not open a popup');
    assert.equal(channelMessages.length, 0, 'a closed Text window receives no position request');
    assert.equal(syncToggles[0].checked, true);
    syncToggles[0].checked = false;
    syncToggles[0].listeners.change[0]();

    boundLineupKey = 'text-tab-a';
    syncToggles[0].checked = true;
    syncToggles[0].listeners.change[0]();
    assert.deepEqual(videoPopupCalls, ['video'], 'an existing Text window causes only the Video window to open');
    assert.deepEqual(channelMessages.map(message => message.type), ['eclyrics-prompter-marker', 'eclyrics-prompter-position-request']);
    assert.equal(window.eclyricsVideoLyrics.getState().sync.projection.length, 2, 'Video mirrors every block from the bound Text tab');

    const videoLineup = document.getElementById('video-lyrics-lineup');
    assert.equal(videoLineup.children.length, 2, 'both Text blocks appear in the Video lineup while Sync is enabled');
    assert.deepEqual(videoLineup.children.map(row => row.children[0].children[1].children.map(label => label.textContent)), [
        ['Tab 1', 'Block One'],
        ['Tab 1', 'Block Two'],
    ], 'projected rows show both their Text tab and block title');

    positionListener(position('text-tab-a', 'Interlude', 0, 1));
    assert.equal(window.eclyricsVideoLyrics.getState().live.text, '', 'a Text-synced cue-only line has blank live output');
    assert.equal(window.eclyricsVideoLyrics.getState().live.index, 1, 'the synced blank cue keeps its source line index');
    const syncedCueRow = document.getElementById('video-lyrics-cues').children[1];
    assert.equal(syncedCueRow.children[0].textContent, '02', 'the synced blank cue keeps its numbered source row');
    assert.equal(syncedCueRow.children[1].textContent, '', 'the synced cue row remains present with blank display text');
    assert.match(syncedCueRow.attributes['aria-label'], /line 2 in Text Lyrics: $/,
        'the synced blank cue retains its source-line identity for access');

    positionListener(position('text-tab-a', 'Bridge line', 1, 1));
    assert.equal(window.eclyricsVideoLyrics.getState().live.text, 'Bridge line', 'a Text position updates the matching Video line across block boundaries');
    assert.equal(document.getElementById('video-lyrics-song-title').textContent, 'Block Two');
    assert.match(document.getElementById('video-lyrics-song-meta').textContent, /Tab 1 · Block Two · 2 source lines/);
    const projectedCues = document.getElementById('video-lyrics-cues');
    assert.equal(projectedCues.children.length, 2, 'the selected Text block renders all of its source lines as Video cues');
    assert.equal(projectedCues.children[1].tagName, 'BUTTON', 'the Video workspace exposes projected lyrics as cues');
    assert.match(projectedCues.children[1].attributes['aria-label'], /Text Lyrics: Last line/);
    const syncedPosition = { ...window.eclyricsVideoLyrics.getState().sync.latestPosition };
    const videoPanel = document.getElementById('panel-video');
    const textPanel = document.getElementById('panel-text');
    textPanel.classList.remove('is-active');
    videoPanel.classList.add('is-active');
    documentListeners.click({ target: { closest: selector => selector === '.sidebar-nav button[data-panel]' ? {} : null } });
    assert.equal(window.eclyricsVideoLyrics.getState().sync.followingText, false, 'Video takes control of projected cues when its workspace opens');
    assert.equal(window.eclyricsVideoLyrics.getState().live.text, 'Bridge line', 'the current projected Text line stays live at handoff');
    assert.match(document.getElementById('video-lyrics-cues').children[1].attributes['aria-label'], /Video Lyrics: Last line/);
    assert.deepEqual(textNavigations, [], 'Video ownership does not request a Text prompter seek');
    const videoPosition = window.eclyricsVideoLyrics.getState().sync.videoPosition;
    assert.deepEqual({ lineupKey: videoPosition.lineupKey, blockIndex: videoPosition.blockIndex, sourceLineIndex: videoPosition.sourceLineIndex }, {
        lineupKey: 'text-tab-a', blockIndex: 1, sourceLineIndex: 1,
    });
    const textPositionBeforeVideoControl = { ...window.eclyricsVideoLyrics.getState().sync.latestPosition };
    document.getElementById('video-lyrics-next').click();
    assert.equal(window.eclyricsVideoLyrics.getState().live.text, 'Last line', 'Video next advances the local projected cue');
    assert.equal(window.eclyricsVideoLyrics.getState().sync.latestPosition.sourceLineIndex, textPositionBeforeVideoControl.sourceLineIndex,
        'Video stepping does not move the Text marker');
    videoLineup.children[0].children[0].children[1].click();
    assert.equal(window.eclyricsVideoLyrics.getState().live.text, 'Last line', 'selecting a projected block leaves video output on its current cue');
    assert.equal(window.eclyricsVideoLyrics.takeBroadcastSelectionLive(), true);
    assert.equal(window.eclyricsVideoLyrics.getState().live.text, 'First line', 'Broadcast takes the selected projected block live');
    assert.equal(window.eclyricsVideoLyrics.getState().sync.latestPosition.sourceLineIndex, textPositionBeforeVideoControl.sourceLineIndex);
    document.getElementById('video-lyrics-next').click();
    assert.equal(window.eclyricsVideoLyrics.getState().live.text, '', 'Video-local next can project a blank cue-only line');
    assert.equal(window.eclyricsVideoLyrics.getState().live.index, 1, 'Video-local blank cue keeps its source index');
    assert.equal(document.getElementById('video-lyrics-song-title').textContent, 'Block One', 'the selected Video projection keeps its block title visible');
    const videoCueRows = document.getElementById('video-lyrics-cues').children;
    assert.equal(videoCueRows.length, 3, 'all projected source rows, including the blank cue placeholder, remain available');
    assert.equal(videoCueRows[1].children[0].textContent, '02');
    assert.equal(videoCueRows[1].children[1].textContent, '');
    assert.match(videoCueRows[1].attributes['aria-label'], /line 2 in Video Lyrics: $/);
    document.getElementById('video-lyrics-next').click();
    assert.equal(window.eclyricsVideoLyrics.getState().live.text, 'Second line');
    assert.equal(window.eclyricsVideoLyrics.getState().live.index, 2, 'the lyric after a blank source row remains reachable');
    assert.equal(window.eclyricsVideoLyrics.getState().sync.latestPosition.sourceLineIndex, textPositionBeforeVideoControl.sourceLineIndex);

    let keyPrevented = false;
    documentListeners.keydown({ key: 'ArrowDown', repeat: false, target: { closest: () => null }, preventDefault() { keyPrevented = true; } });
    assert.equal(keyPrevented, true, 'Video workspace keyboard navigation is active while Sync preference remains enabled');
    assert.equal(window.eclyricsVideoLyrics.getState().live.text, 'Second line', 'keyboard stepping respects the selected block boundary');
    assert.equal(window.eclyricsVideoLyrics.getState().sync.latestPosition.sourceLineIndex, textPositionBeforeVideoControl.sourceLineIndex);

    const outputStates = [];
    const outputPopup = {
        closed: false,
        focus() {},
        postMessage(message) { if (message.type === 'state') outputStates.push(message.payload); },
    };
    window.open = () => outputPopup;
    window.eclyricsVideoStage = { CHANNEL: 'video', create: () => ({ update: async () => true, destroy() {} }) };
    loadBrowserScript('public/js/features/video-lyrics/output.js', {
        window, document, location: { origin: 'https://example.org' }, setInterval: () => 1, clearInterval() {},
    });
    window.eclyricsVideoLyrics.openOutputWindow();
    const sendPopupMessage = data => windowListeners.message({ origin: 'https://example.org', source: outputPopup, data: { channel: 'video', ...data } });
    sendPopupMessage({ type: 'ready' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(outputStates.at(-1).text, 'Second line', 'the output starts with the live cue');
    blankButton.click();
    assert.equal(window.eclyricsVideoLyrics.getState().outputBlanked, true);
    assert.equal(blankButton.attributes['aria-pressed'], 'true');
    assert.equal(blankButton.classList.contains('is-blank-active'), true);
    assert.equal(window.eclyricsVideoLyrics.getState().live.text, 'Second line', 'Blank does not clear the live cue');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(outputStates.at(-1).text, '', 'the popup output payload is empty while Blank is on');
    sendPopupMessage({ type: 'advance', delta: -1 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(window.eclyricsVideoLyrics.getState().live.text, '', 'Video navigation can change the live cue while Blank remains on');
    assert.equal(window.eclyricsVideoLyrics.getState().outputBlanked, true);
    assert.equal(outputStates.at(-1).text, '', 'navigation still cannot leak lyric text into blanked output');
    sendPopupMessage({ type: 'advance', delta: 1 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(window.eclyricsVideoLyrics.getState().live.text, 'Second line', 'navigation restores the latest live cue');
    assert.equal(outputStates.at(-1).text, '', 'the latest cue stays hidden until Blank is turned off');
    blankButton.click();
    assert.equal(window.eclyricsVideoLyrics.getState().outputBlanked, false);
    assert.equal(blankButton.attributes['aria-pressed'], 'false');
    assert.equal(blankButton.classList.contains('is-blank-active'), false);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(outputStates.at(-1).text, 'Second line', 'turning Blank off publishes the latest live cue');
    sendPopupMessage({ type: 'advance', delta: -1 });
    assert.equal(window.eclyricsVideoLyrics.getState().live.text, '', 'Video popup advance changes the local projected cue');
    assert.equal(window.eclyricsVideoLyrics.getState().live.index, 1);
    assert.equal(window.eclyricsVideoLyrics.getState().sync.latestPosition.sourceLineIndex, textPositionBeforeVideoControl.sourceLineIndex,
        'Video popup controls do not move the Text marker during Video ownership');

    positionListener(position('text-tab-a', 'Second line', 0, 2));
    assert.equal(window.eclyricsVideoLyrics.getState().sync.latestPosition.sourceLineIndex, 2, 'the latest Text position is retained while Video is active');
    assert.equal(window.eclyricsVideoLyrics.getState().live.text, '', 'incoming Text movement does not take over Video output');
    videoPanel.classList.remove('is-active');
    textPanel.classList.add('is-active');
    documentListeners.click({ target: { closest: selector => selector === '.sidebar-nav button[data-panel]' ? {} : null } });
    assert.equal(window.eclyricsVideoLyrics.getState().sync.followingText, true, 'Text regains control when its workspace opens');
    assert.equal(window.eclyricsVideoLyrics.getState().live.text, 'Second line', 'Text resumes from its latest projected position');

    positionListener(position('another-text-tab', 'Wrong Text window'));
    assert.equal(window.eclyricsVideoLyrics.getState().live.text, 'Second line', 'a different Text popup cannot take over the active sync session');
    positionListener(position('text-tab-a', 'Wrong source line', 1, 99));
    assert.equal(window.eclyricsVideoLyrics.getState().live.text, 'Second line', 'a position outside the bound Text projection is ignored');

    syncToggles[0].checked = false;
    syncToggles[0].listeners.change[0]();
    assert.equal(window.eclyricsVideoLyrics.getState().sync.enabled, false);
    textPanel.classList.remove('is-active');
    videoPanel.classList.add('is-active');
    documentListeners.click({ target: { closest: selector => selector === '.sidebar-nav button[data-panel]' ? {} : null } });
    const standaloneCues = document.getElementById('video-lyrics-cues');
    assert.equal(standaloneCues.children[1].tagName, 'BUTTON', 'standalone Video cues remain interactive');
    standaloneCues.children[1].click();
    assert.equal(window.eclyricsVideoLyrics.takeBroadcastSelectionLive(), true);
    assert.equal(window.eclyricsVideoLyrics.getState().live.text, 'First line');
    document.getElementById('video-lyrics-next').click();
    assert.equal(window.eclyricsVideoLyrics.getState().live.text, '', 'standalone cue-only lines have blank live output');
    assert.equal(window.eclyricsVideoLyrics.getState().live.index, 2, 'standalone blank cues keep their cue index');
    assert.equal(standaloneCues.children.length, 5, 'the blank cue placeholder remains in the standalone cue list');
    assert.equal(standaloneCues.children[2].children[0].textContent, '03', 'the blank standalone cue keeps its number');
    assert.equal(standaloneCues.children[2].children[1].textContent, '', 'the standalone cue row displays blank text');
    assert.match(standaloneCues.children[2].attributes['aria-label'], /Cue line 3: $/);
    document.getElementById('video-lyrics-next').click();
    assert.equal(window.eclyricsVideoLyrics.getState().live.text, 'Second line');
    assert.equal(window.eclyricsVideoLyrics.getState().live.index, 3, 'the next standalone lyric remains reachable');
    document.getElementById('video-lyrics-prev').click();
    assert.equal(window.eclyricsVideoLyrics.getState().live.text, '');
    keyPrevented = false;
    documentListeners.keydown({ key: 'ArrowDown', repeat: false, target: { closest: () => null }, preventDefault() { keyPrevented = true; } });
    assert.equal(keyPrevented, true, 'Video keyboard navigation works in standalone mode');
    assert.equal(window.eclyricsVideoLyrics.getState().live.text, 'Second line', 'keyboard navigation can move past the blank cue');
    sendPopupMessage({ type: 'advance', delta: -1 });
    assert.equal(window.eclyricsVideoLyrics.getState().live.text, '', 'Video popup advance works again in standalone mode across a blank cue');
});

test('shared picker manual and clipboard callbacks close the picker before opening the instance editor', () => {
    class Element {
        constructor() { this.listeners = {}; this.hidden = false; this.attributes = {}; this.children = []; this.dataset = {}; this.classList = { add() {}, remove() {}, contains: () => false }; }
        addEventListener(type, callback) { (this.listeners[type] ||= []).push(callback); }
        setAttribute(name, value) { this.attributes[name] = value; }
        removeAttribute(name) {}
        replaceChildren(...children) { this.children = children; }
        appendChild(child) { this.children.push(child); return child; }
        classList = { add() {}, remove() {}, contains: () => false };
        focus() {}
        click() { this.listeners.click?.forEach(callback => callback()); }
    }
    const elements = new Map(), dialog = new Element(), manualOptions = new Element();
    elements.set('block-source-dialog', dialog);
    const document = {
        getElementById(id) { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); },
        createElement() { return new Element(); },
        querySelector: selector => selector === '.block-source-alt' ? manualOptions : null,
        addEventListener() {},
    };
    const window = {};
    loadBrowserScript('public/js/features/editor/block-source.js', { window, document, requestAnimationFrame: callback => callback(), setTimeout, clearTimeout });
    const bridge = window.eclyricsEditorBlockSource;
    bridge.init();
    const calls = [];
    bridge.openForSongSelection({ onSelectSong() {}, onManualType: () => calls.push('manual'), onPasteLyrics: text => calls.push(`paste:${text}`), onClose: () => calls.push('closed') });
    elements.get('block-source-type').click();
    assert.deepEqual(calls, ['closed', 'manual']);

    calls.length = 0;
    bridge.openForSongSelection({ onSelectSong() {}, onPasteLyrics: text => calls.push(`paste:${text}`), onClose: () => calls.push('closed') });
    const raw = `A song title\n\n${'A lyric line with enough words to pass the shared paste threshold. '.repeat(2)}`;
    const event = { clipboardData: { getData: () => raw }, preventDefault() { this.prevented = true; } };
    dialog.listeners.paste[0](event);
    assert.equal(event.prevented, true);
    assert.deepEqual(calls, ['closed', `paste:${raw}`]);
    assert.equal(bridge.isOpen(), false);
});

test('Video Lyrics preview keeps its output controls, selected background label, dimming control and font registry', () => {
    const html = fs.readFileSync(path.join(repoRoot, 'public/modules/video-lyrics.html'), 'utf8');
    const css = fs.readFileSync(path.join(repoRoot, 'public/assets/css/video-lyrics.css'), 'utf8');
    const actionStart = html.indexOf('<div class="video-lyrics-preview-actions">');
    const actions = html.slice(actionStart, html.indexOf('<section class="video-lyrics-appearance">', actionStart));
    assert.match(actions, /id="video-lyrics-open"[^>]*class="[^"]*video-lyrics-action--primary/);
    assert.match(actions, /id="video-lyrics-blank"[^>]*aria-pressed="false"/,
        'Blank starts off with an exposed pressed state');
    assert.match(css, /\.video-lyrics-action--blank\.is-blank-active\s*\{[^}]*animation:\s*video-lyrics-blank-pulse 1\.2s ease-in-out infinite/s,
        'the active Blank control pulses to show output is blanked');
    assert.match(css, /@keyframes\s+video-lyrics-blank-pulse\s*\{/,
        'the Blank pulse animation is defined');
    assert.match(css, /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)\s*\{\s*\.video-lyrics-action--blank\.is-blank-active\s*\{\s*animation:\s*none;/,
        'reduced-motion users do not receive the Blank pulse');
    assert.match(actions, /id="video-lyrics-font-trigger"/);
    assert.match(actions, /id="video-lyrics-background"/);
    assert.doesNotMatch(actions, /clear|blackout/i);
    assert.match(html, /id="video-lyrics-background-name"[^>]*>No background selected/);
    assert.match(html, /id="video-lyrics-background-status"[^>]*role="status"[^>]*aria-live="polite"/);
    assert.match(html, /id="video-lyrics-dimming"/);
    const lineupRail = html.match(/<aside class="video-lyrics-lineup-rail"[\s\S]*?<\/aside>/)?.[0] || '';
    assert.doesNotMatch(lineupRail, /id="video-lyrics-add"/);
    assert.doesNotMatch(html, /video-lyrics-keyhint|Whole lineup/);
    assert.match(html, /id="video-lyrics-size"[^>]*step="5"[^>]*value="120"/);
    assert.match(html, /id="video-lyrics-fade"[^>]*type="range"[^>]*step="100"[^>]*value="400"/);
    assert.match(html, /id="video-lyrics-fade-value"[^>]*type="number"[^>]*min="0"[^>]*max="2000"[^>]*step="100"[^>]*value="400"/);
    assert.doesNotMatch(html, /video-lyrics-alignment|video-lyrics-x/);
    assert.match(html, /id="video-lyrics-y"[^>]*type="number"[^>]*min="0"[^>]*max="1080"[^>]*step="10"[^>]*value="540"/);
    assert.match(html, /id="video-lyrics-playback-rate"[^>]*type="range"[^>]*min="0\.5"[^>]*max="2"[^>]*step="0\.1"[^>]*value="1"/);
    assert.match(html, /id="video-lyrics-playback-rate-value"[^>]*for="video-lyrics-playback-rate">1\.0×/);
    assert.match(html, /id="video-lyrics-dimming"[^>]*value="0\.3"/);
    const controller = fs.readFileSync(path.join(repoRoot, 'public/js/features/video-lyrics/index.js'), 'utf8');
    assert.match(controller, /syncing \? displayLineup\.length : Math\.max\(3, displayLineup\.length \+ 1\)/, 'standalone mode keeps empty add slots while Sync shows only projected Text blocks');
    assert.match(controller, /video-lyrics-lineup-slot-button/);
    assert.match(controller, /fa-grip-vertical/);
    assert.match(controller, /pointerdown/);
    assert.match(controller, /moveSongToTarget/);
    assert.match(controller, /actions\.append\(edit, remove\)/, 'edit and delete controls stay grouped at the right of each row');
    assert.match(controller, /item\.append\(content\)/, 'each lineup entry keeps its content row');
    assert.match(controller, /if \(!syncing\) item\.append\(actions\)/, 'standalone actions stay available while mirrored Text entries do not expose independent edit controls');
    assert.match(controller, /event\.key === 'ArrowUp' \? -1 : 1/);
    assert.doesNotMatch(controller, /<span>Add lyrics<\/span>/, 'empty slots show only the plus icon');
    assert.match(controller, /button\('', `Edit \$\{entry\.title\}`, \(\) => openLyricsEditor\(entry\.id\)\)/);
    assert.match(controller, /button\('', `Remove \$\{entry\.title\}`, \(\) => model\.remove\(entry\.id\)\)/);
    assert.doesNotMatch(controller, /Move \$\{entry\.title\} earlier|Move \$\{entry\.title\} later/);
    assert.match(controller, /navigator\.clipboard\.readText\(\)/);
    assert.match(controller, /function addSongFromClipboard\(raw\)/);
    assert.match(controller, /const addedId = model\.add\(\{ title, lyrics, category: \[\] \}\)/, 'clipboard paste adds straight to the lineup');
    assert.match(controller, /onPasteLyrics: raw => void pasteLyricsToLineup\(raw\)/);
    const backgrounds = fs.readFileSync(path.join(repoRoot, 'public/js/features/video-lyrics/backgrounds.js'), 'utf8');
    assert.match(backgrounds, /card\('Add your own video', 'Choose a file · Session only'/, 'own-video picker is a background card');
    assert.match(backgrounds, /upload\.button\.addEventListener\('drop'/);
    assert.doesNotMatch(backgrounds, /classList\.add\('video-background-upload'\)/, 'the own-video card does not rely on the obsolete upload-card modifier');
    assert.match(css, /\.video-lyrics-lineup-slot\s*\{[^}]*height:62px/s, 'plus-only lineup slots stay compact');
    assert.match(css, /\.video-lyrics-lineup-entry\s*\{[^}]*grid-template-columns:1\.1rem minmax\(0,1fr\) auto/s, 'lineup controls remain inside a centered grid row');
    assert.match(css, /\.video-lyrics-lineup-entry\.is-text-sync-entry\s*\{[^}]*grid-template-columns:\s*minmax\(0,1fr\);/s,
        'projected Text lineup entries override the standalone columns with one full-width column');
    const panelStart = html.indexOf('<section id="panel-video"');
    const sectionTokens = [...html.slice(panelStart).matchAll(/<section\b[^>]*>|<\/section>/g)];
    let depth = 0, panelEnd = -1;
    for (const token of sectionTokens) {
        if (token[0].startsWith('</')) depth--;
        else depth++;
        if (depth === 0) { panelEnd = panelStart + token.index + token[0].length; break; }
    }
    const editorPosition = html.indexOf('id="video-lyrics-editor-form"');
    assert.ok(panelStart >= 0 && editorPosition > panelStart && editorPosition < panelEnd, 'the editor must be inside the panel fragment that app-bootstrap mounts');
    assert.doesNotMatch(css, /\.video-lyrics-inspector\s*\{[^}]*overflow-y\s*:\s*auto/i);

    const previewActionStart = html.indexOf('<div class="video-lyrics-preview-actions">');
    const previewActions = html.slice(previewActionStart, html.indexOf('<section class="video-lyrics-appearance">', previewActionStart));
    assert.match(previewActions, /id="video-lyrics-open"[^>]*>[\s\S]*?Broadcast/);
    assert.match(previewActions, /id="video-lyrics-blank"/);
    assert.match(previewActions, /id="video-lyrics-font-trigger"/);
    assert.match(previewActions, /id="video-lyrics-background"/);
    assert.ok(previewActions.indexOf('id="video-lyrics-open"') < previewActions.indexOf('id="video-lyrics-blank"'));
    assert.ok(previewActions.indexOf('id="video-lyrics-blank"') < previewActions.indexOf('id="video-lyrics-font-trigger"'));
    assert.ok(previewActions.indexOf('id="video-lyrics-font-trigger"') < previewActions.indexOf('id="video-lyrics-background"'));
    assert.match(css, /\.video-lyrics-preview-actions\s*\{[^}]*grid-template-columns:\s*repeat\(2,minmax\(0,1fr\)\)/s);

    const window = {};
    loadBrowserScript('public/js/features/video-lyrics/fonts.js', { window, Blob });
    const families = window.eclyricsVideoFonts.metadata().map(font => font.family);
    assert.equal(families.length, 17, 'provide the requested built-in font catalogue');
    assert.deepEqual(Array.from(families), [...families].sort((a, b) => a.localeCompare(b)));
    assert.ok(window.eclyricsVideoFonts.metadata().every(font => ['Sans Serif', 'Serif', 'Cursive'].includes(font.category)));
});

test('Video Lyrics keyboard navigation ignores held-arrow repeats', () => {
    const source = fs.readFileSync(path.join(repoRoot, 'public/js/features/video-lyrics/index.js'), 'utf8');
    const handlerSource = source.match(/document\.addEventListener\('keydown', (event => \{[\s\S]*?\n    \})\);/)?.[1];
    assert.ok(handlerSource, 'the Video Lyrics document key handler is present');

    const advances = [];
    const panel = { classList: { contains: () => true } };
    const document = { querySelector: () => null };
    const model = { getState: () => ({ sync: { enabled: false } }) };
    const handler = vm.runInNewContext(`(${handlerSource})`, { panel, document, model, advanceVideoLyrics: delta => advances.push(delta) });
    const key = (key, repeat = false) => handler({
        key,
        repeat,
        target: { closest: () => null },
        preventDefault() {},
    });

    key('ArrowUp');
    key('ArrowUp', true);
    key('ArrowUp', true);
    key('ArrowDown');
    key('ArrowDown', true);
    key('ArrowDown', true);

    assert.deepEqual(advances, [-1, 1], 'each initial press advances one cue; holding either key does not repeat');
});

test('Video Lyrics controls remain wired after preview reparenting and selected background labels update', () => {
    const elements = new Map();
    const makeElement = () => ({
        value: '', textContent: '', hidden: false, dataset: {}, listeners: {}, children: [],
        style: {}, className: '', open: false,
        classList: { toggle() {}, contains: () => false },
        addEventListener(type, listener) { this.listeners[type] = listener; },
        setAttribute() {}, append(...children) { this.children.push(...children); }, replaceChildren(...children) { this.children = children; }, removeAttribute() {},
        querySelector() { this.queries ||= new Map(); const key = arguments[0]; if (!this.queries.has(key)) this.queries.set(key, makeElement()); return this.queries.get(key); },
        showModal() { this.open = true; }, close() { this.open = false; this.listeners.close?.(); }, scrollTo() {},
        getBoundingClientRect() { return { top: 0, left: 0, right: 100, bottom: 100 }; },
        focus() {},
    });
    const suffixes = ['prev', 'next', 'status', 'count', 'lineup', 'lineup-pages', 'song-title', 'song-meta', 'cue-empty', 'cues', 'live-label', 'background-name', 'background-status', 'font', 'font-trigger', 'weight', 'size', 'color', 'hex', 'fade', 'fade-value', 'y', 'playback-rate', 'playback-rate-value', 'dimming', 'open', 'background', 'blank', 'editor-form', 'editor-title', 'editor-body', 'editor-heading', 'editor-message', 'editor', 'editor-close', 'editor-cancel'];
    suffixes.forEach(suffix => elements.set(`video-lyrics-${suffix}`, makeElement()));
    const panel = makeElement();
    panel.contains = () => false;
    panel.dispatchEvent = () => {};
    elements.set('panel-video', panel);
    const document = {
        activeElement: null,
        body: makeElement(),
        getElementById: id => elements.get(id) || null,
        createElement: makeElement,
        addEventListener() {},
        querySelector: () => null,
        querySelectorAll: () => [],
    };
    const openedWith = [];
    const window = { addEventListener() {}, eclyricsVideoBackgrounds: { openDialog: trigger => openedWith.push(trigger) } };
    loadBrowserScript('public/js/features/video-lyrics/model.js', { window });
    loadBrowserScript('public/js/features/video-lyrics/fonts.js', { window, Blob });
    loadBrowserScript('public/js/features/video-lyrics/index.js', {
        window, document, CustomEvent: class {}, requestAnimationFrame: callback => callback(), Blob,
        ResizeObserver: class { observe() {} disconnect() {} }, innerWidth: 1024,
    });

    const size = elements.get('video-lyrics-size');
    size.value = '999'; document.activeElement = size;
    size.listeners.input();
    assert.equal(size.value, '999', 'preserve the active field while typing');
    size.listeners.change();
    assert.equal(size.value, 160, 'show the model-clamped size after committing');

    const fade = elements.get('video-lyrics-fade');
    fade.value = '500'; document.activeElement = fade;
    fade.listeners.input();
    assert.equal(elements.get('video-lyrics-fade-value').value, 500, 'the editable duration follows normalized 100 ms slider stops');
    assert.equal(window.eclyricsVideoLyrics.getState().settings.fadeMs, 500, 'range input snaps the model to a 100 ms stop');

    const fadeValue = elements.get('video-lyrics-fade-value');
    fadeValue.value = '755'; document.activeElement = fadeValue;
    fadeValue.listeners.change();
    assert.equal(window.eclyricsVideoLyrics.getState().settings.fadeMs, 800, 'the editable duration commits to the nearest slider stop');
    assert.equal(fadeValue.value, 800, 'the numeric field reflects the snapped millisecond value after commit');
    assert.equal(fade.value, 800, 'the range follows a committed numeric duration');

    fadeValue.value = '2400'; document.activeElement = fadeValue;
    fadeValue.listeners.change();
    assert.equal(fadeValue.value, 2000, 'numeric entry clamps at the maximum fade duration');

    const y = elements.get('video-lyrics-y');
    y.value = '280'; document.activeElement = y; y.listeners.input();
    assert.equal(y.value, '280', 'vertical position is entered directly in pixels');
    const playbackRate = elements.get('video-lyrics-playback-rate');
    playbackRate.value = '1.6'; document.activeElement = playbackRate; playbackRate.listeners.input();
    assert.equal(elements.get('video-lyrics-playback-rate-value').textContent, '1.6×', 'the speed readout updates while dragging');
    assert.equal(window.eclyricsVideoLyrics.getState().settings.y, 280);
    assert.equal(Object.hasOwn(window.eclyricsVideoLyrics.getState().settings, 'x'), false);
    assert.equal(Object.hasOwn(window.eclyricsVideoLyrics.getState().settings, 'alignment'), false);
    assert.equal(window.eclyricsVideoLyrics.getState().settings.playbackRate, 1.6);

    const backgroundButton = elements.get('video-lyrics-background');
    backgroundButton.listeners.click({ currentTarget: backgroundButton });
    assert.deepEqual(openedWith, [backgroundButton], 'the reparented Background control opens the shared picker with itself as the focus-return target');

    const backgroundName = elements.get('video-lyrics-background-name');
    const embeddedBackgroundNameSlot = { children: [backgroundName] };
    backgroundName.parentNode = embeddedBackgroundNameSlot;
    window.eclyricsVideoLyrics.setBackground({ id: 'session-video', version: '1', name: 'worship-background.mp4', blob: new Blob(['video']) });
    assert.equal(backgroundName.parentNode, embeddedBackgroundNameSlot, 'background selection leaves the label in its embedded slot');
    assert.equal(backgroundName.textContent, 'worship-background.mp4', 'the selected custom background name stays visible after reparenting');
    assert.equal(backgroundName.title, 'worship-background.mp4', 'the title stays current after reparenting');
    window.eclyricsVideoLyrics.backgroundStatus('worship-background.mp4 selected for this session. Nothing was uploaded.');
    assert.equal(elements.get('video-lyrics-background-status').textContent, '', 'successful background selection text is suppressed because the selected name is already visible');
    assert.equal(elements.get('video-lyrics-background-status').hidden, true);

    window.eclyricsVideoLyrics.backgroundStatus('Loading Background 2…');
    assert.equal(elements.get('video-lyrics-background-status').textContent, 'Loading Background 2…', 'loading feedback remains visible');
    assert.equal(elements.get('video-lyrics-background-status').hidden, false);
    assert.equal(elements.get('video-lyrics-background-status').dataset.error, 'false');

    window.eclyricsVideoLyrics.backgroundStatus('The video could not be loaded.', true);
    assert.equal(elements.get('video-lyrics-background-status').textContent, 'The video could not be loaded.', 'background errors remain visible');
    assert.equal(elements.get('video-lyrics-background-status').hidden, false);
    assert.equal(elements.get('video-lyrics-background-status').dataset.error, 'true');
});

test('Video Lyrics background picker places seven presets and upload card in one grid', () => {
    const backgrounds = fs.readFileSync(path.join(repoRoot, 'public/js/features/video-lyrics/backgrounds.js'), 'utf8');
    const css = fs.readFileSync(path.join(repoRoot, 'public/assets/css/video-lyrics.css'), 'utf8');

    const expectedEntries = [
        ["id: 'white-stars'", "name: 'Background 1'", "description: 'White Stars'"],
        ["id: 'blue-weightless'", "name: 'Background 2'", "description: 'Blue Weightless'"],
        ["id: 'green-lense-glare'", "name: 'Background 3'", "description: 'Green Lens'"],
        ["id: 'orange-hexagons'", "name: 'Background 4'", "description: 'Orange Hexagons'"],
        ["id: 'pink-hearts'", "name: 'Background 5'", "description: 'Pink Hearts'"],
        ["id: 'purple-fiber'", "name: 'Background 6'", "description: 'Purple Fiber'"],
        ["id: 'purple-lense-glare'", "name: 'Background 7'", "description: 'Purple Lens Glare'"],
    ];
    let previousIndex = -1;
    for (const fields of expectedEntries) {
        const entryIndex = backgrounds.indexOf(fields[0]);
        assert.ok(entryIndex > previousIndex, `${fields[0]} appears in the expected catalogue order`);
        for (const field of fields.slice(1)) assert.ok(backgrounds.indexOf(field, entryIndex) > entryIndex, `${field} is defined for ${fields[0]}`);
        previousIndex = entryIndex;
    }
    assert.doesNotMatch(backgrounds, /ambient-worship|id: 'ambient'/,
        'the former ambient-worship default has been removed');
    assert.match(backgrounds, /card\(entry\.name, entry\.description, entry\)/,
        'preset cards use concise catalogue descriptions');
    assert.match(backgrounds, /video-background-grid"><\/div>/,
        'the dialog contains a single background grid');
    assert.doesNotMatch(backgrounds, /video-background-upload-row/,
        'there is no separate upload row');
    const presetCards = backgrounds.indexOf('const cards = catalogue.map(');
    const uploadCard = backgrounds.indexOf("card('Add your own video', 'Choose a file · Session only', { custom: true })");
    assert.ok(presetCards >= 0 && uploadCard > presetCards,
        'the own-video card is appended after all seven preset tiles in the same grid');

    assert.match(css, /\.video-background-grid\s*\{[^}]*grid-template-columns:\s*repeat\(4,minmax\(0,1fr\)\)/s,
        'desktop layout places four preset cards in the first row');
    assert.match(css, /@media\(max-width:900px\)\s*\{\s*\.video-background-grid\s*\{\s*grid-template-columns:\s*repeat\(3,minmax\(0,1fr\)\)/,
        'the narrower layout fits three presets per row');
    assert.match(css, /\.video-background-dialog\s*\{[^}]*width:min\(1000px,calc\(100vw - 2rem\)\)[^}]*max-height:min\(92d?vh,820px\)/s,
        'the expanded picker remains bounded by the viewport');
});
