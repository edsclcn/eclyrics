import { errors, importX509, jwtVerify } from 'jose';

const CERT_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
let cachedCerts;
let refresh;

async function loadCerts() {
    if (cachedCerts?.expires > Date.now()) return cachedCerts.keys;
    refresh ??= (async () => {
        const response = await fetch(CERT_URL, { signal: AbortSignal.timeout(5000) });
        if (!response.ok) throw new Error('Firebase signing keys unavailable');
        const certificates = await response.json();
        const keys = new Map(await Promise.all(Object.entries(certificates).map(async ([kid, cert]) => (
            [kid, await importX509(cert, 'RS256')]
        ))));
        const maxAge = Number(response.headers.get('Cache-Control')?.match(/\bmax-age=(\d+)/i)?.[1] ?? 0);
        const age = Number(response.headers.get('Age') || 0);
        cachedCerts = { keys, expires: Date.now() + Math.max(0, maxAge - age) * 1000 };
        return keys;
    })().finally(() => { refresh = undefined; });
    return refresh;
}

export async function isGoogleController(authorization, projectId) {
    const token = authorization?.match(/^Bearer ([A-Za-z0-9._-]{1,8192})$/)?.[1];
    if (!token) return false;
    try {
        const { payload } = await jwtVerify(token, async ({ kid }) => {
            if (typeof kid !== 'string' || !/^[a-f0-9]{40}$/.test(kid)) {
                throw new errors.JWTInvalid('Invalid signing key identifier');
            }
            const keys = await loadCerts();
            if (!keys.has(kid)) throw new errors.JWTInvalid('Unknown signing key');
            return keys.get(kid);
        }, {
            algorithms: ['RS256'],
            issuer: `https://securetoken.google.com/${projectId}`,
            audience: projectId,
            requiredClaims: ['exp', 'iat', 'auth_time', 'sub'],
        });
        const now = Date.now() / 1000;
        return payload.aud === projectId && typeof payload.sub === 'string'
            && payload.sub.length > 0 && payload.sub.length <= 128
            && Number.isSafeInteger(payload.iat) && payload.iat <= now
            && Number.isSafeInteger(payload.auth_time) && payload.auth_time <= now
            && payload.firebase?.sign_in_provider === 'google.com';
    } catch (error) {
        if (error instanceof errors.JOSEError) return false;
        throw error;
    }
}
