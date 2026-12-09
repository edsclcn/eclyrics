const assert = require('node:assert/strict');
const fs = require('node:fs');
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

function runDesktopDownloadConfiguration({ installerExists, endpoint }) {
    const script = fs.readFileSync(path.join(repoRoot, 'scripts/configure-desktop-downloads.js'), 'utf8');
    const page = fs.readFileSync(path.join(repoRoot, 'public/downloads.html'), 'utf8');
    const installerPath = path.join(repoRoot, 'installer.exe');
    const output = { html: page, writes: 0 };
    const mockFs = {
        existsSync: value => value === installerPath && installerExists,
        readFileSync: () => output.html,
        writeFileSync(_file, html) { output.html = html; output.writes += 1; },
    };
    const context = {
        require(id) {
            if (id === 'node:fs') return mockFs;
            if (id === 'node:path') return path;
            throw new Error(`Unexpected module: ${id}`);
        },
        process: { env: { WINDOWS_INSTALLER_PATH: installerPath, EC_LYRICS_SHARE_ENDPOINT: endpoint } },
        __dirname: path.join(repoRoot, 'scripts'),
        URL,
    };
    vm.runInNewContext(script, context, { filename: 'configure-desktop-downloads.js' });
    return output;
}

test('downloads page stays in Coming soon state until a published installer and Worker endpoint are provided', () => {
    const page = fs.readFileSync(path.join(repoRoot, 'public/downloads.html'), 'utf8');
    assert.match(page, /<!-- WINDOWS_DOWNLOAD_SLOT -->\s*<span>Coming soon<\/span>/);
    assert.match(page, /Apple silicon Mac[\s\S]*?Coming soon/);
    assert.doesNotMatch(page, /href="[^"]*\/downloads\/windows"/);
    assert.throws(() => runDesktopDownloadConfiguration({ installerExists: false, endpoint: 'https://worker.example' }),
        /published Windows installer is required/i);
});

test('published installer plus Worker endpoint enables the Windows download link only', () => {
    const configured = runDesktopDownloadConfiguration({ installerExists: true, endpoint: 'https://worker.example/' });
    assert.equal(configured.writes, 1);
    assert.match(configured.html, /<a class="downloads-platform__download" href="https:\/\/worker\.example\/downloads\/windows">Download for Windows 10\/11<\/a>/);
    assert.match(configured.html, /Windows 10\/11 x64 installer/);
    assert.match(configured.html, /Windows available/);
    assert.match(configured.html, /Apple silicon Mac[\s\S]*?Coming soon/);
    assert.doesNotMatch(configured.html, /github\.com\/edsclcn\/eclyrics\/releases/);
});

test('desktop release publishes the stable installer name required by the Worker alias', () => {
    const release = fs.readFileSync(path.join(repoRoot, '.github/workflows/desktop-release.yml'), 'utf8');
    const production = fs.readFileSync(path.join(repoRoot, '.github/workflows/firebase-hosting-merge.yml'), 'utf8');
    const worker = fs.readFileSync(path.join(repoRoot, 'signaling-worker/src/windows-download.js'), 'utf8');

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
    assert.match(production, /release:\s+types:\s+- published/);
    assert.match(production, /gh release download[\s\S]*?--pattern "EC-Lyrics-Windows-Setup\.exe"/);
    assert.match(production, /Configure Windows download link[\s\S]*?WINDOWS_INSTALLER_PATH/);
    assert.match(worker, /releases\/latest\/download\/EC-Lyrics-Windows-Setup\.exe/);
});
