const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const repoRoot = path.resolve(__dirname, '..');
const readRepoFile = (relativePath) => fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');

test('desktop sign-in exposes a safe Google token error code for support', () => {
    const rust = readRepoFile('desktop/src/main.rs');
    const login = readRepoFile('public/js/auth/login.js');

    assert.match(rust, /Some\("invalid_client"\)[\s\S]*Some\("redirect_uri_mismatch"\)\s*=>\s*\{?\s*"GOOGLE_OAUTH_CONFIGURATION_FAILED"/);
    assert.match(rust, /fn safe_google_error_code\(provider_error: Option<&str>\)/);
    assert.match(rust, /code\.len\(\) <= 48/);
    assert.match(rust, /byte\.is_ascii_lowercase\(\) \|\| byte\.is_ascii_digit\(\) \|\| byte == b'_'/);
    assert.match(rust, /format!\("\{error_code\}:\{provider_code\}"\)/);
    assert.match(login, /fullErrorCode\.split\(':', 2\)/);
    assert.match(login, /providerCode && \/\^\[a-z0-9_\]\{1,48\}\$\/\.test\(providerCode\)/);
    assert.match(login, /share code \$\{errorCode\} \(\$\{providerCode\}\)/);
    assert.match(login, /errorCode === 'GOOGLE_AUTHORIZATION_CODE_REJECTED'[\s\S]*?Google rejected the sign-in response \(\$\{providerCode\}\)[\s\S]*?share code \$\{errorCode\} \(\$\{providerCode\}\)/);
});
