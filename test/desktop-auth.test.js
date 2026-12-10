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
    assert.match(login, /errorCodeText\.split\(':', 2\)/);
    assert.match(login, /providerCode && \/\^\[a-z0-9_\]\{1,48\}\$\/\.test\(providerCode\)/);
    assert.match(login, /share code \$\{errorCode\} \(\$\{providerCode\}\)/);
    assert.match(login, /errorCode === 'GOOGLE_AUTHORIZATION_CODE_REJECTED'[\s\S]*?Google rejected the sign-in response \(\$\{providerCode\}\)[\s\S]*?share code \$\{errorCode\} \(\$\{providerCode\}\)/);
});

test('desktop sign-in requires a nonblank client secret and sends it only in the token form', () => {
    const rust = readRepoFile('desktop/src/main.rs');
    const secretName = 'EC_LYRICS_GOOGLE_DESKTOP_CLIENT_SECRET';

    assert.match(rust, new RegExp(
        `option_env!\\("${secretName}"\\)[\\s\\S]*?map\\(str::trim\\)[\\s\\S]*?filter\\(\\|client_secret\\| !client_secret\\.is_empty\\(\\)\\)[\\s\\S]*?ok_or_else\\(\\|\\| "GOOGLE_DESKTOP_CLIENT_SECRET_MISSING"\\.to_owned\\(\\)\\)`
    ), 'unset and whitespace-only build values must use the safe missing-secret code');
    assert.match(
        rust,
        /\.post\(GOOGLE_TOKEN_URL\)[\s\S]*?\.form\(&\[[\s\S]*?\("client_secret", client_secret\)/,
        'the configured secret must be included in the OAuth token form',
    );
    assert.doesNotMatch(rust, /(?:println!|eprintln!)\([^)]*client_secret/);
    assert.doesNotMatch(rust, /(?:dbg!|debug!)\([^)]*client_secret/);
});

test('Rust sanitizes and bounds Google error descriptions before returning them', () => {
    const rust = readRepoFile('desktop/src/main.rs');

    assert.match(rust, /const MAX_GOOGLE_ERROR_DESCRIPTION_CHARS: usize = 180/);
    assert.match(rust, /fn safe_google_error_description\(description: Option<&str>\)/);
    assert.match(rust, /character\.is_ascii_alphanumeric\(\)[\s\S]*character\.is_ascii_whitespace\(\)/);
    assert.match(rust, /matches!\(character, '\.' \| ',' \| ':' \| '_' \| '-' \| '\/' \| '\(' \| '\)'\)/);
    assert.match(rust, /\.take\(MAX_GOOGLE_ERROR_DESCRIPTION_CHARS\)/);
    assert.match(rust, /if error_code == "GOOGLE_TOKEN_EXCHANGE_REJECTED"[\s\S]*?error\.push\('\|'\)[\s\S]*?error\.push_str\(&description\)/);
});
