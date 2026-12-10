const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const repoRoot = path.resolve(__dirname, '..');
const CACHE_KEY = 'eclyrics-song-library-v1';

function createLibrary({ tauri = false, cacheSongs = [], firebaseMock } = {}) {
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
        ...(firebaseMock ? { firebase: firebaseMock } : {}),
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

test('Tauri waits for signed-in Firebase Auth before reading lyrics and clears rows on sign-out', async () => {
    let authObserver;
    let releaseToken;
    let snapshotObserver;
    let firestoreUnsubscribed = false;
    let authUnsubscribed = false;
    let tokenRequested = false;
    const auth = {
        currentUser: null,
        onAuthStateChanged(callback) {
            authObserver = callback;
            return () => { authUnsubscribed = true; };
        },
    };
    const firebaseMock = {
        apps: [{}],
        auth: () => auth,
        firestore: () => ({
            collection(name) {
                assert.equal(name, 'lyrics');
                return {
                    onSnapshot(callback) {
                        snapshotObserver = callback;
                        return () => { firestoreUnsubscribed = true; };
                    },
                };
            },
        }),
    };
    const library = createLibrary({ tauri: true, cacheSongs: [{ id: 'stale', title: 'Stale' }], firebaseMock });

    await library.api.start();
    assert.equal(typeof authObserver, 'function', 'desktop subscribes to Firebase Auth changes');
    assert.equal(snapshotObserver, undefined, 'desktop does not attach the Firestore lyrics listener before Auth resolves');
    assert.deepEqual(library.storageCalls.get, [], 'desktop never reads the browser song cache');
    assert.deepEqual(library.storageCalls.set, [], 'desktop never writes the browser song cache');

    authObserver({ uid: 'anonymous', isAnonymous: true });
    assert.equal(snapshotObserver, undefined, 'anonymous auth cannot read lyrics');

    const user = {
        uid: 'signed-in-user',
        isAnonymous: false,
        getIdToken() {
            tokenRequested = true;
            return new Promise(resolve => { releaseToken = resolve; });
        },
    };
    auth.currentUser = user;
    authObserver(user);
    for (let index = 0; index < 4; index += 1) await new Promise(resolve => setImmediate(resolve));
    assert.equal(tokenRequested, true, 'the signed-in Firebase user token is refreshed before the read');
    assert.equal(snapshotObserver, undefined, 'Firestore is not read until the auth token is available');

    releaseToken('firebase-id-token');
    for (let index = 0; index < 4; index += 1) await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof snapshotObserver, 'function', 'the lyrics listener attaches after sign-in and token resolution');
    snapshotObserver({
        docs: [{ id: 'song-1', data: () => ({ title: 'A Song', lyrics: 'First line' }) }],
    });
    assert.equal(library.api.getState().count, 1);
    assert.equal(library.api.getSongs()[0].id, 'song-1');
    assert.equal(library.api.getState().fromCache, false);

    auth.currentUser = null;
    authObserver(null);
    assert.equal(firestoreUnsubscribed, true, 'sign-out detaches the Firestore listener');
    assert.equal(library.api.getState().count, 0, 'sign-out clears the in-memory lyrics');
    assert.equal(library.api.getSongs().length, 0);
    assert.equal(library.api.getState().fromCache, false);
    assert.deepEqual(library.storageCalls.get, []);
    assert.deepEqual(library.storageCalls.set, []);
    assert.deepEqual(library.storageCalls.remove, [CACHE_KEY], 'only the one-time legacy desktop cache cleanup touches storage');

    library.api.stop();
    assert.equal(authUnsubscribed, true, 'stopping the library releases the Firebase Auth listener');
});

test('Tauri ignores a stale getIdToken rejection after sign-out or an account switch', async () => {
    let authObserver;
    let snapshotObserver;
    const tokenRequests = new Map();
    const auth = {
        currentUser: null,
        onAuthStateChanged(callback) {
            authObserver = callback;
            return () => {};
        },
    };
    const firebaseMock = {
        apps: [{}],
        auth: () => auth,
        firestore: () => ({
            collection: name => {
                assert.equal(name, 'lyrics');
                return { onSnapshot: callback => { snapshotObserver = callback; return () => {}; } };
            },
        }),
    };
    const library = createLibrary({ tauri: true, firebaseMock });
    const user = uid => ({
        uid,
        isAnonymous: false,
        getIdToken: () => new Promise((resolve, reject) => tokenRequests.set(uid, { resolve, reject })),
    });
    const flush = async () => {
        for (let index = 0; index < 4; index += 1) await new Promise(resolve => setImmediate(resolve));
    };

    await library.api.start();

    const signedOutUser = user('signed-out-before-token');
    auth.currentUser = signedOutUser;
    authObserver(signedOutUser);
    await flush();
    assert.ok(tokenRequests.has(signedOutUser.uid), 'the first account token request is pending');
    auth.currentUser = null;
    authObserver(null);
    tokenRequests.get(signedOutUser.uid).reject(new Error('stale sign-out token failure'));
    await flush();
    assert.equal(library.api.getState().error, '', 'a rejected token from a signed-out account does not show a library error');
    assert.equal(library.api.getState().syncing, false);
    assert.equal(snapshotObserver, undefined, 'the signed-out account never attaches a Firestore listener');

    const oldAccount = user('old-account');
    auth.currentUser = oldAccount;
    authObserver(oldAccount);
    await flush();
    assert.ok(tokenRequests.has(oldAccount.uid), 'the old account token request is pending');

    const currentAccount = user('current-account');
    auth.currentUser = currentAccount;
    authObserver(currentAccount);
    await flush();
    assert.ok(tokenRequests.has(currentAccount.uid), 'the replacement account starts its own token request');
    tokenRequests.get(oldAccount.uid).reject(new Error('stale account-switch token failure'));
    await flush();
    assert.equal(library.api.getState().error, '', 'a rejected token from the prior account does not override the current account state');
    assert.equal(library.api.getState().syncing, true, 'the current account remains in its loading state');
    assert.equal(snapshotObserver, undefined, 'the current account waits for its own token');

    tokenRequests.get(currentAccount.uid).resolve('current-account-token');
    await flush();
    assert.equal(typeof snapshotObserver, 'function', 'the current account attaches after its token resolves');
    snapshotObserver({ docs: [] });
    assert.equal(library.api.getState().error, '');
    assert.equal(library.api.getState().syncing, false);
    library.api.stop();
});

test('Firestore lyrics reads require sign-in and writes require administrator access', () => {
    const rules = fs.readFileSync(path.join(repoRoot, 'firestore.rules'), 'utf8');
    const lyricsRules = rules.match(/match \/lyrics\/\{docId\} \{([\s\S]*?)\n    \}/)?.[1];

    assert.ok(lyricsRules, 'the Firestore rules define the lyrics collection');
    assert.match(lyricsRules, /allow read: if isSignedIn\(\);/);
    assert.match(lyricsRules, /allow create: if isAdmin\(\) && isValidLyricsPayload\(request\.resource\.data\);/);
    assert.match(lyricsRules, /allow update: if isAdmin\(\) && isValidLyricsPayload\(request\.resource\.data\);/);
    assert.match(lyricsRules, /allow delete: if isAdmin\(\);/);
    assert.doesNotMatch(lyricsRules, /allow\s+(?:read|write|create|update|delete)[^;]*:\s*if\s+true\s*;/i);
});
