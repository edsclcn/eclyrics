const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const repoRoot = path.resolve(__dirname, '..');
const CACHE_KEY = 'eclyrics-song-library-v1';

function createLibrary({ tauri = false, cacheSongs = [] } = {}) {
    const storage = new Map([[CACHE_KEY, JSON.stringify({ version: 1, savedAt: 123, songs: cacheSongs })]]);
    const storageCalls = { get: [], set: [], remove: [] };
    const timers = new Map();
    let nextTimer = 1;
    const localStorage = {
        getItem(key) {
            storageCalls.get.push(key);
            return storage.get(key) ?? null;
        },
        setItem(key, value) {
            storageCalls.set.push(key);
            storage.set(key, value);
        },
        removeItem(key) {
            storageCalls.remove.push(key);
            storage.delete(key);
        },
    };
    const window = { eclLyricsPlaceholder: true };
    window.eclyricsTauriBridge = { isTauri: tauri };
    const context = {
        window,
        localStorage,
        console,
        MiniSearch: undefined,
        setTimeout(callback, delay) {
            const id = nextTimer++;
            timers.set(id, { callback, delay });
            return id;
        },
        clearTimeout(id) { timers.delete(id); },
    };
    context.globalThis = context;

    for (const relativePath of [
        'public/js/library/song-model.js',
        'public/js/library/song-search.js',
        'public/js/library/song-library.js',
    ]) {
        vm.runInNewContext(
            fs.readFileSync(path.join(repoRoot, relativePath), 'utf8'),
            context,
            { filename: relativePath },
        );
    }

    return {
        api: window.eclyricsSongLibrary,
        storage,
        storageCalls,
        runTimers() {
            const pending = [...timers.values()];
            timers.clear();
            for (const timer of pending) timer.callback();
        },
    };
}

test('browser song library hydrates and rewrites its versioned local cache', async () => {
    const song = {
        id: 'cached-song',
        title: 'Cached Song',
        lyrics: 'First lyric line',
        hymnNum: '12',
        category: ['ORIGINAL'],
        version: 'Original',
        adaptOf: '',
    };
    const library = createLibrary({ cacheSongs: [song] });

    await library.api.start({ sync: false });

    assert.deepEqual(library.storageCalls.get, [CACHE_KEY]);
    assert.deepEqual(library.storageCalls.remove, []);
    assert.equal(library.api.getState().fromCache, true);
    assert.equal(library.api.getState().count, 1);
    assert.equal(library.api.getSongs()[0].id, 'cached-song');
    assert.equal(library.api.getSongs()[0].title, 'Cached Song');

    library.runTimers();

    assert.deepEqual(library.storageCalls.set, [CACHE_KEY]);
    const saved = JSON.parse(library.storage.get(CACHE_KEY));
    assert.equal(saved.version, 1);
    assert.equal(saved.songs[0].id, song.id);
    assert.equal(saved.songs[0].lyrics, song.lyrics);
});

test('Tauri song library skips cache reads and writes and removes the legacy desktop cache once', async () => {
    const library = createLibrary({ tauri: true, cacheSongs: [{ id: 'stale', title: 'Stale' }] });

    await library.api.start({ sync: false });
    library.runTimers();
    assert.equal(library.api.getState().count, 0);
    assert.deepEqual(library.storageCalls.get, []);
    assert.deepEqual(library.storageCalls.set, []);
    assert.deepEqual(library.storageCalls.remove, [CACHE_KEY]);
    assert.equal(library.storage.has(CACHE_KEY), false);

    library.api.stop();
    await library.api.start({ sync: false });
    library.runTimers();
    assert.deepEqual(library.storageCalls.get, []);
    assert.deepEqual(library.storageCalls.set, []);
    assert.deepEqual(library.storageCalls.remove, [CACHE_KEY]);
});
