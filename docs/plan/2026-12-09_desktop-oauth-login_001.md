# Desktop Google sign-in failure

## Finding

The release build workflow passes the non-empty
`EC_LYRICS_GOOGLE_DESKTOP_CLIENT_ID` into the Tauri build. Rust reads it at
compile time. The OAuth implementation uses Google's supported installed
Desktop client loopback flow (`http://127.0.0.1:<random port>`) with PKCE,
state, and nonce. The displayed generic message in
`public/js/auth/login.js` masks almost all failures, so it is not enough to
attribute the issue to a specific OAuth or Firebase setting.

Likely external causes include an OAuth consent screen in Testing without the
account listed as a tester, an OAuth client/project mismatch, or Firebase
rejecting the credential. Callback and token-exchange failures are also
currently hidden behind the same message.

## Implementation tasks

1. **Expose safe OAuth failure stages**
   - Files: `desktop/src/main.rs`
   - Preserve distinct internal error codes for callback/browser failures,
     Google provider denial, token exchange rejection, missing ID token, and
     nonce mismatch. Parse Google's token endpoint's safe error code/status.
   - Never include the authorization code, verifier, ID token, or raw response
     body in logs or messages.
   - Depends on no other task.
   - Validation: manually exercise the Windows release sign-in; confirm each
     surfaced message identifies a safe failure stage.

2. **Make desktop sign-in errors actionable**
   - Files: `public/js/auth/login.js`
   - Map the Rust codes and common Firebase Auth errors (invalid credential,
     provider disabled, network failure) to user-friendly next steps; retain a
     generic fallback for unexpected errors.
   - Depends on task 1's error-code contract.
   - Validation: check the mapped UI outcomes and complete successful Google
     sign-in to the existing Firebase project on Windows 10/11.

3. **Document OAuth setup only if runtime evidence identifies configuration**
   - Files: `desktop/README.md`
   - Clarify Desktop client type, Google Cloud project association with the
     Firebase project, and consent-screen test-user requirements.
   - Depends on identifying the actual error in tasks 1–2.
   - Validation: follow documented setup on a clean Windows install.

## Scope and dependencies

No new packages are expected. Keep the existing auth provider, Firebase
account model, and lyric access logic. Do not replace the loopback OAuth flow
unless Windows evidence shows a platform-specific callback defect.
