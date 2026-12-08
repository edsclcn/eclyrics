const WINDOWS_INSTALLER_URL = 'https://github.com/edsclcn/eclyrics/releases/latest/download/EC-Lyrics-Windows-Setup.exe';
const RANGE_PATTERN = /^bytes=(?:\d+-\d*|-\d+)$/i;

export async function serveWindowsInstaller(request, fetchImpl = fetch) {
    if (!['GET', 'HEAD'].includes(request.method)) {
        return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
    }

    const sourceHeaders = new Headers();
    const range = request.headers.get('Range');
    if (range && RANGE_PATTERN.test(range)) sourceHeaders.set('Range', range);
    const ifRange = request.headers.get('If-Range');
    if (ifRange && ifRange.length <= 512) sourceHeaders.set('If-Range', ifRange);

    let upstream;
    try {
        upstream = await fetchImpl(WINDOWS_INSTALLER_URL, {
            method: request.method,
            headers: sourceHeaders,
            redirect: 'follow',
            cf: request.method === 'GET' ? { cacheEverything: true, cacheTtl: 300 } : undefined,
        });
    } catch {
        return new Response(null, { status: 502, headers: { 'Cache-Control': 'no-store' } });
    }

    if (upstream.status === 404) {
        return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
    }
    if (![200, 206, 416].includes(upstream.status)) {
        return new Response(null, { status: 502, headers: { 'Cache-Control': 'no-store' } });
    }

    const headers = new Headers({
        'Cache-Control': upstream.status === 416 ? 'no-store' : 'public, max-age=300',
        'Content-Disposition': 'attachment; filename="EC-Lyrics-Windows-Setup.exe"',
        'Content-Type': 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff',
    });
    for (const name of ['Accept-Ranges', 'Content-Length', 'Content-Range', 'ETag', 'Last-Modified']) {
        const value = upstream.headers.get(name);
        if (value) headers.set(name, value);
    }

    return new Response(request.method === 'HEAD' || upstream.status === 416 ? null : upstream.body, {
        status: upstream.status,
        headers,
    });
}
