const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const repoRoot = path.resolve(__dirname, '..');

async function loadDownloadProxy() {
    return import('../signaling-worker/src/windows-download.js');
}

test('Windows download proxy forwards a valid byte range and streams the partial response with safe attachment headers', async () => {
    const { serveWindowsInstaller } = await loadDownloadProxy();
    let requestedUrl = '';
    let requestOptions;
    const request = new Request('https://worker.example/downloads/windows', {
        headers: { Range: 'bytes=10-29', 'If-Range': '"version-1"' },
    });
    const response = await serveWindowsInstaller(request, async (url, options) => {
        requestedUrl = url;
        requestOptions = options;
        return new Response('installer bytes', { status: 206, headers: {
            'Accept-Ranges': 'bytes',
            'Content-Length': '15',
            'Content-Range': 'bytes 10-24/100',
            ETag: '"version-1"',
            'Last-Modified': 'Tue, 01 Dec 2026 00:00:00 GMT',
        } });
    });

    assert.equal(requestedUrl, 'https://github.com/edsclcn/eclyrics/releases/latest/download/EC-Lyrics-Windows-Setup.exe');
    assert.equal(requestOptions.method, 'GET');
    assert.equal(requestOptions.redirect, 'follow');
    assert.equal(requestOptions.headers.get('Range'), 'bytes=10-29');
    assert.equal(requestOptions.headers.get('If-Range'), '"version-1"');
    assert.equal(requestOptions.cf.cacheTtl, 300);
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Disposition'), 'attachment; filename="EC-Lyrics-Windows-Setup.exe"');
    assert.equal(response.headers.get('Content-Type'), 'application/octet-stream');
    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(response.headers.get('Cache-Control'), 'public, max-age=300');
    assert.equal(response.headers.get('Accept-Ranges'), 'bytes');
    assert.equal(response.headers.get('Content-Range'), 'bytes 10-24/100');
    assert.equal(response.headers.get('Content-Length'), '15');
    assert.equal(response.headers.get('ETag'), '"version-1"');
    assert.equal(response.headers.get('Last-Modified'), 'Tue, 01 Dec 2026 00:00:00 GMT');
    assert.equal(await response.text(), 'installer bytes');
});

test('Windows download proxy supports HEAD without a body and preserves a missing-release 404', async () => {
    const { serveWindowsInstaller } = await loadDownloadProxy();
    let requestOptions;
    const head = await serveWindowsInstaller(new Request('https://worker.example/downloads/windows', { method: 'HEAD' }), async (_url, options) => {
        requestOptions = options;
        return new Response(null, { status: 200, headers: { 'Content-Length': '500' } });
    });
    assert.equal(requestOptions.method, 'HEAD');
    assert.equal(requestOptions.cf, undefined);
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('Content-Length'), '500');
    assert.equal(await head.text(), '');

    const missing = await serveWindowsInstaller(new Request('https://worker.example/downloads/windows'), async () => (
        new Response(null, { status: 404 })
    ));
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('Cache-Control'), 'no-store');
    assert.equal(await missing.text(), '');
});

test('Windows download proxy rejects unsupported methods and maps upstream failures safely', async () => {
    const { serveWindowsInstaller } = await loadDownloadProxy();
    const rejected = await serveWindowsInstaller(new Request('https://worker.example/downloads/windows', { method: 'POST' }), async () => {
        assert.fail('unsupported methods must not be forwarded');
    });
    assert.equal(rejected.status, 405);
    assert.equal(rejected.headers.get('Allow'), 'GET, HEAD');

    const failed = await serveWindowsInstaller(new Request('https://worker.example/downloads/windows'), async () => {
        throw new Error('upstream unavailable');
    });
    assert.equal(failed.status, 502);
    assert.equal(failed.headers.get('Cache-Control'), 'no-store');
});

function createDesktopDownloadFixture({ installerExists = true, html } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eclyrics-download-test-'));
    const scriptsDir = path.join(root, 'scripts');
    const publicDir = path.join(root, 'public');
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.mkdirSync(publicDir, { recursive: true });

    const scriptPath = path.join(scriptsDir, 'configure-desktop-downloads.js');
    const script = fs.readFileSync(path.join(repoRoot, 'scripts/configure-desktop-downloads.js'), 'utf8');
    fs.writeFileSync(scriptPath, script);
    fs.writeFileSync(path.join(publicDir, 'downloads.html'), html ?? fs.readFileSync(path.join(repoRoot, 'public/downloads.html'), 'utf8'));

    const installerPath = path.join(root, 'fixture-installer.exe');
    const installerBytes = Buffer.from([0x4d, 0x5a, 0x01, 0x02, 0x03, 0xff]);
    if (installerExists) fs.writeFileSync(installerPath, installerBytes);

    return {
        installerBytes,
        installerPath,
        publicDir,
        run() {
            vm.runInNewContext(script, {
                require(id) {
                    if (id === 'node:fs') return fs;
                    if (id === 'node:path') return path;
                    throw new Error(`Unexpected module: ${id}`);
                },
                process: { env: { WINDOWS_INSTALLER_PATH: installerPath } },
                __dirname: scriptsDir,
            }, { filename: 'configure-desktop-downloads.js' });
        },
        cleanup() {
            fs.rmSync(root, { recursive: true, force: true });
        },
    };
}

test('downloads page stays in Coming soon state until a published installer is available', () => {
    const page = fs.readFileSync(path.join(repoRoot, 'public/downloads.html'), 'utf8');
    assert.match(page, /<!-- WINDOWS_DOWNLOAD_SLOT -->\s*<span>Coming soon<\/span>/);
    assert.match(page, /Apple silicon Mac[\s\S]*?Coming soon/);
    assert.doesNotMatch(page, /href="\/downloads\/EC-Lyrics-Windows-Setup\.exe"/);
    const fixture = createDesktopDownloadFixture({ installerExists: false });
    try {
        assert.throws(() => fixture.run(), /published Windows installer is required/i);
        assert.equal(fs.existsSync(path.join(fixture.publicDir, 'downloads', 'EC-Lyrics-Windows-Setup.exe')), false);
    } finally {
        fixture.cleanup();
    }
});

test('published installer is copied and linked from the same origin without a Worker', () => {
    const fixture = createDesktopDownloadFixture();
    try {
        fixture.run();
        const html = fs.readFileSync(path.join(fixture.publicDir, 'downloads.html'), 'utf8');
        const copiedInstaller = fs.readFileSync(path.join(fixture.publicDir, 'downloads', 'EC-Lyrics-Windows-Setup.exe'));
        assert.deepEqual(copiedInstaller, fixture.installerBytes);
        assert.match(html, /<a class="downloads-platform__download" href="\/downloads\/EC-Lyrics-Windows-Setup\.exe">Download for Windows 10\/11<\/a>/);
        assert.match(html, /Windows 10\/11 x64 installer/);
        assert.match(html, /Windows available/);
        assert.match(html, /Apple silicon Mac[\s\S]*?Coming soon/);
        assert.doesNotMatch(html, /workers\.dev|\/downloads\/windows|github\.com\/edsclcn\/eclyrics\/releases/);
        assert.doesNotMatch(fs.readFileSync(path.join(repoRoot, 'scripts/configure-desktop-downloads.js'), 'utf8'), /EC_LYRICS_SHARE_ENDPOINT/);
    } finally {
        fixture.cleanup();
    }
});

test('download configuration fails safely when the Windows download slot is missing', () => {
    const fixture = createDesktopDownloadFixture({ html: '<!doctype html><p>No download slot</p>' });
    try {
        assert.throws(() => fixture.run(), /Windows download slot is missing/i);
        assert.equal(fs.existsSync(path.join(fixture.publicDir, 'downloads', 'EC-Lyrics-Windows-Setup.exe')), false);
        assert.equal(fs.readFileSync(path.join(fixture.publicDir, 'downloads.html'), 'utf8'), '<!doctype html><p>No download slot</p>');
    } finally {
        fixture.cleanup();
    }
});

test('Firebase serves the Windows installer as a safe attachment', () => {
    const config = JSON.parse(fs.readFileSync(path.join(repoRoot, 'firebase.json'), 'utf8'));
    const cacheControlledPaths = ['/downloads', '/downloads.html', '/downloads/EC-Lyrics-Windows-Setup.exe'];
    for (const source of cacheControlledPaths) {
        const cacheRule = config.hosting.headers.find(rule => rule.source === source);
        assert.ok(cacheRule, `Firebase Hosting has a cache rule for ${source}`);
        const cacheHeaders = Object.fromEntries(cacheRule.headers.map(({ key, value }) => [key, value]));
        assert.equal(cacheHeaders['Cache-Control'], 'no-cache, max-age=0, must-revalidate');
    }

    const rule = config.hosting.headers.find(({ source }) => source === '/downloads/EC-Lyrics-Windows-Setup.exe');
    assert.ok(rule, 'Firebase Hosting has a header rule for the installer');
    const headers = Object.fromEntries(rule.headers.map(({ key, value }) => [key, value]));
    assert.equal(headers['Content-Disposition'], 'attachment; filename="EC-Lyrics-Windows-Setup.exe"');
    assert.equal(headers['Content-Type'], 'application/octet-stream');
    assert.equal(headers['X-Content-Type-Options'], 'nosniff');
});

test('Firebase workflow keeps prompt sharing on its Worker and downloads the installer locally', () => {
    const release = fs.readFileSync(path.join(repoRoot, '.github/workflows/desktop-release.yml'), 'utf8');
    const production = fs.readFileSync(path.join(repoRoot, '.github/workflows/firebase-hosting-merge.yml'), 'utf8');
    const promptStepStart = production.indexOf('name: Configure browser prompt sharing');
    const downloadStepStart = production.indexOf('name: Configure Windows download link');
    const credentialsStepStart = production.indexOf('name: Configure Firebase credentials');
    assert.ok(promptStepStart >= 0 && downloadStepStart > promptStepStart && credentialsStepStart > downloadStepStart);
    const promptStep = production.slice(promptStepStart, downloadStepStart);
    const downloadStep = production.slice(downloadStepStart, credentialsStepStart);

    assert.match(release, /Attach stable Windows installer and remove legacy helper/);
    assert.match(release, /EC-Lyrics-Windows-Setup\.exe/);
    assert.match(release, /releases\?per_page=100/);
    assert.match(release, /\$release\.upload_url/);
    assert.match(release, /\$uploadUriBuilder\s*=\s*\[System\.UriBuilder\]::new\(\$uploadBase\)/);
    assert.match(release, /\$uploadUriBuilder\.Scheme -ne 'https' -or \$uploadUriBuilder\.Host -ne 'uploads\.github\.com'/);
    assert.match(release, /\$uploadUriBuilder\.Query = "name=\$assetName"/);
    assert.match(release, /\$uploadUri = \$uploadUriBuilder\.Uri\.AbsoluteUri/);
    assert.doesNotMatch(release, /\$uploadUri\s*=\s*"\$uploadBase\?name=/);
    assert.ok(release.indexOf("$uploadUriBuilder.Host -ne 'uploads.github.com'")
        < release.indexOf('$obsoleteAssets ='), 'validate the upload host before deleting existing assets');
    assert.match(release, /Invoke-RestMethod -Method Post/);
    assert.match(production, /gh release download[\s\S]*?--pattern "EC-Lyrics-Windows-Setup\.exe"/);
    assert.match(downloadStep, /WINDOWS_INSTALLER_PATH/);
    assert.match(promptStep, /EC_LYRICS_SHARE_ENDPOINT:\s*\$\{\{ vars\.EC_LYRICS_SHARE_ENDPOINT \}\}/);
    assert.match(promptStep, /node scripts\/configure-prompt-sharing\.js/);
    assert.doesNotMatch(downloadStep, /EC_LYRICS_SHARE_ENDPOINT|workers\.dev/);
    assert.match(production, /release:\s+types:\s+- published/);
});

test('Firebase PR preview optionally stages the latest installer before deploying', () => {
    const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/firebase-hosting-pull-request.yml'), 'utf8');
    const promptStart = workflow.indexOf('name: Configure browser prompt sharing');
    const lookupStart = workflow.indexOf('name: Find a published Windows installer');
    const stageStart = workflow.indexOf('name: Configure Windows download link');
    const credentialsStart = workflow.indexOf('name: Configure Firebase credentials');
    const deployStart = workflow.indexOf('uses: FirebaseExtended/action-hosting-deploy@v0');
    assert.ok(promptStart >= 0 && lookupStart > promptStart && stageStart > lookupStart);
    assert.ok(credentialsStart > stageStart && deployStart > credentialsStart);

    const promptStep = workflow.slice(promptStart, lookupStart);
    const lookupAndStage = workflow.slice(lookupStart, stageStart);
    const stageStep = workflow.slice(stageStart, credentialsStart);
    assert.match(promptStep, /EC_LYRICS_SHARE_ENDPOINT:\s*\$\{\{ vars\.EC_LYRICS_SHARE_ENDPOINT \}\}/);
    assert.match(promptStep, /node scripts\/configure-prompt-sharing\.js/);

    assert.match(lookupAndStage, /gh release download[\s\S]*--pattern "EC-Lyrics-Windows-Setup\.exe"/);
    assert.doesNotMatch(lookupAndStage, /--tag/);
    assert.match(lookupAndStage, /No published Windows installer found; keeping the download page in work-in-progress state/);
    assert.match(lookupAndStage, /echo "available=false"/);
    assert.match(stageStep, /if: steps\.windows-installer\.outputs\.available == 'true'/);
    assert.match(stageStep, /WINDOWS_INSTALLER_PATH:/);
    assert.match(stageStep, /run: node scripts\/configure-desktop-downloads\.js/);
    assert.doesNotMatch(stageStep, /EC_LYRICS_SHARE_ENDPOINT|workers\.dev/);
    assert.ok(stageStart < deployStart, 'stage the installer before Firebase Hosting deploys the preview');
});
