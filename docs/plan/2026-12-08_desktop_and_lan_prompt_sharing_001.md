# Windows desktop review build and browser LAN prompt sharing

## Scope and decisions

Repository: `eclyrics`, branch `codex/desktop-app-migration`, based on
`976fb8f` (`origin/main`). The initial implementation is committed as `488ee83`
and pushed to GitHub. The current Hosting preview at
`https://eclyrics--desktop-app-review-9f0egjhg.web.app` expires on 2026-12-15
at 10:23:57 UTC; production Hosting remains on the 2026-11-22 release. No
desktop release has been published.

- The desktop app uses Tauri 2 to load the existing `public/` UI and preserve
  existing Firebase account, lyrics, and admin behavior. Windows 10/11 x64 is
  first; Apple Silicon macOS follows later.
- Desktop sign-in opens Google in the system browser and returns to the app.
  The existing Google identity and Firebase account permissions remain the
  source of user/admin identity.
- Text, Image, and Video output windows are native Tauri windows. The target is
  that a covered-but-not-minimized output continues to update smoothly at
  1080p60; this behavior still requires Windows measurement.
- Browser prompt sharing is LAN-only. Text, Image, and Video viewers open the
  prompt page without Google sign-in. A link remains active until revoked or
  the helper process stops. Each helper serves one active prompt and at most
  two connected viewers; this limit is not exposed in the UI.
- A small Rust helper on the controller PC carries share state and optional
  media. This avoids Firestore reads/writes for live prompt sessions and media.
  Existing browser lyric caching remains unchanged. The desktop lyric library
  skips persistent cache reads and writes.
- Same-subnet reachability is enforced; the helper cannot prove devices share
  the same Wi-Fi SSID. The helper is manually started. It is not a cloud relay
  or an automatically discovered background service.

## Implemented design in the branch

### Desktop host

`desktop/` is a Tauri 2 shell around the existing site, not a React rewrite or
replacement UI. The main window loads `public/index.html`. Text, Image, and
Video prompt outputs open in separate native windows and receive controller
updates using the existing app code and in-memory desktop bridges. Google
sign-in uses a system-browser OAuth flow with PKCE/state/nonce checks and a
loopback return before calling Firebase Authentication. The desktop app hides
browser sharing controls.

The desktop lyric library skips its existing browser cache when running under
Tauri. Website lyric cache behavior remains unchanged; Firebase continues to
provide lyrics and accounts. The optional update UI is wired to Tauri's updater,
but no signed update has been built or published. Updater signing is now
configured: the local private key is stored with mode `0600` at
`~/.tauri/eclyrics-desktop-updater.key`, and the GitHub updater public-key
variable and private-key secret are set. The desktop OAuth client ID remains
absent from the local environment and the GitHub repository variable is not
configured.

The Tauri asset build stages `public/` into the ignored
`desktop/desktop-frontend/` directory and omits only the seven built-in MP4
backgrounds. The desktop resolves those exact allowlisted assets from
`https://eclyrics.web.app/assets/videos/`; it does not use the built-in video
Blob/IndexedDB save path. Built-in backgrounds need network access, and load
errors ask the user to check the connection and choose the background again.
Browser URLs and video caching remain unchanged; custom video and font handling
remains session-only. The stage is 18.77 MiB and the latest local arm64 macOS
`.app`, including the LNA diagnostics, is 18.11 MiB, down from 82.67 MiB; it
has been restarted from this build. All seven production asset URLs returned
HTTP 200 on 2026-12-08, which verifies file availability but not video
playback.

#### Built-in video URL retention and versioning

The built-in background catalogue, desktop output map, browser-share map, and
Tauri stage allowlist must agree on each stable ID/version and exact URL. For
example, `white-stars:2` resolves to
`https://eclyrics.web.app/assets/videos/white-stars.mp4?v=2`; the other six
built-ins are version `1` and currently use their `.mp4` paths without a query
parameter. A query version differentiates the URL for caching, but Firebase
Hosting still serves the single object stored at that path; it does not retain
historical bytes by query string. When replacing a built-in video, publish a
new versioned filename/path, update all mappings and the Tauri allowlist, and
retain old versioned files while released desktop builds or active browser
shares may still reference them. Publish the asset before code that selects it.

### Covered-window behavior

Native Text, Image, and Video output windows pass
`backgroundThrottling: 'disabled'` to Tauri on supported platforms (macOS 14+).
Each also requests a pending exclusive Web Lock with a per-window name. If Web
Locks are unavailable or the request fails, initialization continues with a
warning. The lock is a best-effort signal.

Tauri documents this policy as unsupported on Windows and Linux. Windows 10/11
painting therefore remains unsupported by this API and unverified. Windows
WebView2 has its own controller visibility behavior through `IsVisible`.
Neither this API nor a pending Web Lock proves that background timers keep
running or that an occluded output will repaint. The focused
`node --test test/tauri-output-web-lock.test.js` run passed 5/5 checks for the
Web Lock requests and option forwarding; it does not measure painting. The
user-linked [kstack issue
#513](https://github.com/kstackhq/kstack/issues/513) is open research; its lone
comment reports source inspection and explicitly contains no platform
measurements. Verify the actual app on Windows 10/11 with a covered-but-visible
output, then test minimized/hidden output separately. Measure state updates,
visible stalls, CPU/memory, and 1080p60 before claiming that acceptance goal.

### Browser LAN sharing

The signed-in website controller connects to `eclyrics-lan-share-host` on the
controller PC using a random per-process credential. The helper prints private
IPv4 interface addresses and their subnets; with no arguments it binds those
interfaces at port `8765` and allows `https://eclyrics.web.app`. The controller
creates a random share token and a URL for the matching Text, Image, or Video
viewer. The token and helper WebSocket endpoint are carried in the URL
fragment. The viewer makes no Firebase calls and does not sign in.

There is one active share per helper process. Starting a different prompt type
requires revoking the active one first. The helper relays typed prompt state
over WebSocket and holds the current state and binary assets in process memory.
It accepts viewers only from the same subnet as the listener, checks an exact
allowed `Origin`, and rejects a third concurrent viewer. Revocation tells the
viewers to disconnect; process exit discards the session and the per-process
credential.

Text state is validated before broadcast; viewer markup is sanitized. The
Image controller sends the active image and its prompt position/play state. The
Video controller sends lyric text, rendering settings, and a playback time
anchor/rate. Built-in videos are identified by website asset ID and version;
custom videos and imported fonts are transferred to helper memory. The viewer
may require a user gesture to start video playback due to browser autoplay
rules.

Media uploads use 128 KiB binary chunks with sequence numbers. One media asset
is limited to 64 MiB and one custom font to 10 MiB. The per-session role
ceilings are 128 MiB for media and 20 MiB for fonts, subject to a combined hard
cap of 138 MiB; the role ceilings are not additive past the total cap. The
helper allows two assets per role during replacement and abandons an upload
idle for 30 seconds. After a new state references the replacement asset, stale
assets are removed. Media routes require the token, allowed subnet, and exact
origin; they support `GET`, `HEAD`, `OPTIONS`, and one byte range. Responses
include exact-origin CORS headers, `Cache-Control: no-store`, and
`X-Content-Type-Options: nosniff`.

The website viewer is HTTPS, while helper WebSocket and media requests use
`ws://` and `http://` on the private network. Chrome/Edge Local Network Access
permission may be requested after the viewer clicks **Connect**. That browser
behavior, Windows Firewall interaction, and cross-device use are unverified.
The subnet rule is not an SSID check. Use the Windows Firewall **Private**
profile and do not configure router port forwarding.

The controller and each viewer now query the browser's `local-network`
permission when that Permissions API is available. The query does not delay the
existing **Connect** gesture or WebSocket creation; unsupported or rejected
queries are treated as unknown. The UI distinguishes denied access, an
unresolved permission prompt, an allowed permission with a failed connection,
and an inconclusive state. The controller also reports an opened WebSocket
that closes before authentication as a helper credential/state problem. This
diagnostic changes neither the helper protocol nor Firestore behavior. It has
code-level tests, but remains unverified in a deployed browser until the
permission states and live connection are exercised there.

## Acceptance and verification status

| Area | Branch implementation | Verification still required |
| --- | --- | --- |
| Desktop app UI | Tauri loads the existing website; native Text/Image/Video outputs are implemented. The staged frontend is 18.77 MiB and the latest local macOS `.app`, including LNA diagnostics, is 18.11 MiB after excluding the seven built-in MP4s. Current Windows artifacts are review run 6 on commit `dcc1084`; the installer is 12,951,449 bytes (~12.35 MiB) and the helper executable is 1,896,960 bytes. Run 6 predates the pending LNA diagnostics change; pushing it will generate a new review build. | Rendered UI/content, sign-in, video playback, output parity/behavior, and Windows installation/runtime remain unverified; both run 6 artifacts were inspected but not run. |
| Desktop built-in video assets | Tauri uses allowlisted HTTPS assets; browser video paths and cache are unchanged. Custom media/font handling remains session-only. | Test Tauri playback/seeking and connection-error retry on macOS and Windows. HTTP HEAD for all seven production URLs returned 200; this does not verify WebView playback. |
| Google sign-in/admin | System browser OAuth and Firebase credential flow are implemented. | Configure `EC_LYRICS_GOOGLE_DESKTOP_CLIENT_ID`; test return to app and admin/non-admin permissions on Windows. |
| Covered output | Text/Image/Video windows pass `backgroundThrottling: 'disabled'` on supported Tauri platforms (macOS 14+); per-window Web Locks remain best-effort. Windows 10/11 does not support this Tauri policy. | Windows 10/11 covered, minimized, and 1080p60 measurements; this API setting and the focused test do not verify painting. |
| Text browser sharing | An earlier manual Text smoke check through the LAN helper opened a fresh anonymous share URL and received initial and subsequent live Text state; Local Network Access was granted once. The current branch adds a `local-network` permission diagnostic without changing the helper protocol or Firestore path. | Google sign-in succeeded in Brave during the latest preview pass, and a raw helper WebSocket upgrade/auth succeeded from the same host and origin. The browser controller UI still failed with a generic connection error and no LNA prompt; DevTools details were unavailable, so the cause is unconfirmed and no share was created. Live Text/Image/Video updates, viewer limit, revocation, and Firestore traffic were not verified in that run. Windows 10/11, Firewall, and cross-device QA remain open. |
| Image browser sharing | Active image state and bounded binary transfer are implemented. | Two-device image changes with supported formats and size limits. |
| Video browser sharing | Playback sync, built-in assets, custom media, and custom fonts are implemented. | Two-device play/pause/seek/rate, autoplay, and media/font cleanup. |
| Data behavior | LAN share code does not use Firestore session data or persistent share/media cache. | Verify browser runtime privacy behavior; website lyric cache regression remains a separate check. |

The initial implementation baseline passed `npm test` (195 passed, 0 failed,
0 skipped) and `node scripts/check-javascript.js` (61 files passed). The latest
LNA diagnostics run passed `npm test` (222 passed, 0 failed, 0 skipped),
`node scripts/check-javascript.js` (100 files passed), and `git diff --check`.
The focused sharing/LNA matrix passed 38/38, including the permission query and
controller/viewer failure paths. Earlier desktop Rust checks passed
`cargo fmt --check`, `cargo check --locked --offline`, and
`cargo test --locked --offline` (17/17 passed); those checks cover the Rust
helper, which this diagnostics change does not modify. The prior focused
`test/prompt-sharing-controllers.test.js` validation passed 13/13 checks and
covers Image/Video asset upload and reuse, prompt/playback updates,
revoke/recreate, and a stale-video-upload race. The focused
`node --test test/tauri-output-web-lock.test.js` validation passed 5/5 checks
for Web Lock requests and `backgroundThrottling: 'disabled'` option forwarding
to all three output windows; it does not verify repaint. A fresh arm64 macOS
`.app` including the LNA diagnostics rebuilt at 18.11 MiB and was restarted.
CoreGraphics/AppKit previously observed the main window at `(95, 67)`, sized
`1280×800` on the primary display. CUA still reports
`cgWindowNotFound`, so rendered app content was not inspected and sign-in or
video playback was not validated. Windows review [run 6](https://github.com/edsclcn/eclyrics/actions/runs/48054985178)
on commit `dcc1084` uploaded the current installer and helper. They were
downloaded and inspected but not run on Windows. Run 6 predates the pending LNA
diagnostics change; a new review build will be generated when it is pushed.
Windows 10/11 installation,
helper execution, and runtime remain unverified.

## Build, release, and deployment state

`.github/workflows/desktop-review.yml` is configured to build an unsigned
Windows x64 NSIS installer and the helper, then upload each as a 14-day Actions
artifact. [Review run 6](https://github.com/edsclcn/eclyrics/actions/runs/48054985178)
on commit `dcc1084` completed successfully and uploaded installer artifact
`ec-lyrics-windows-review-6` and helper artifact `ec-lyrics-windows-lan-helper-6`.
The installer `EC Lyrics_0.1.0_x64-setup.exe` measures 12,951,449 bytes (about
12.35 MiB); the helper executable is 1,896,960 bytes. Both artifacts were
downloaded and inspected, but not run on Windows. Run 6 predates the pending
LNA diagnostics change; pushing it will generate a new review build. This run
confirms build and upload, not installation or runtime. It does not deploy Hosting, deploy
Firestore rules, or publish a release. The desktop OAuth client ID is optional for compilation but required
to test sign-in. It is absent from the local environment and the GitHub
repository variable is not configured. The GitHub updater public-key variable
and private-key secret are configured, but no signed release/update has been
built or published.

`.github/workflows/desktop-release.yml` runs from `main`, requires the Google
desktop OAuth client ID and Tauri updater signing settings, builds the signed
Windows installer, attaches the helper, and creates a draft release. Updater
signing is configured, but the required Google Desktop OAuth client ID is not
configured locally or in GitHub. No signed desktop release/update has been
built or published. The public helper URL only works after a release that
includes the helper is published.

`.github/workflows/firebase-hosting-preview.yml` runs on pushes to
`codex/desktop-app-migration` that change relevant frontend files, including
`public/**`, package files, Firebase config files, or the workflow itself. It
builds and deploys a seven-day Hosting-only preview to `desktop-app-review`; it
does not deploy production Hosting or Firestore rules.

The current Firebase Hosting preview at
[`https://eclyrics--desktop-app-review-9f0egjhg.web.app`](https://eclyrics--desktop-app-review-9f0egjhg.web.app)
expires on 2026-12-15 at 10:23:57 UTC. GitHub [workflow run
48039191093](https://github.com/edsclcn/eclyrics/actions/runs/48039191093) on
commit `93a24d1` ran `npm ci && npm run build` (the root build includes
`npm test`) and deployed only the `desktop-app-review` Hosting channel. It did
not deploy production Hosting or Firestore rules. Preview requests returned
HTTP 200, and SHA256 checks matched local and preview viewer files: Text
`viewer.js` (`ec8e7e...`), Image `image-viewer.js` (`c392a9...`), and Video
`video-viewer.js` (`e46cc8...`). Preview pages still use the existing Firebase
project backend for account and lyric behavior. Live LAN prompt state travels
through the local helper and does not use Firestore session documents.

Production Hosting remains on the 2026-11-22 release. The Firestore rules
deployed to `eclyrics-e8d68` on 2026-12-08 remain unchanged. A previous local
Firebase CLI deployment attempt failed after credentials expired; the current
preview was subsequently deployed successfully by the GitHub workflow. The
earlier manual fresh-link Text share and live state update passed through the
LAN helper after one-time Local Network Access approval; no Firestore traffic
was observed. Anonymous Text/Image/Video viewer routes load and reject empty
or invalid share links. During the latest preview pass, Google sign-in
succeeded in Brave, and a raw helper WebSocket upgrade/auth succeeded from the
same host and origin. The browser controller UI still showed a generic
connection error without an LNA prompt, so no share was created. Live
Text/Image/Video updates, viewer limit, revocation, and Firestore traffic were
not verified in that run. The earlier helper check is historical and does not
validate these latest flows. Windows
10/11 runtime, 1080p60 repaint, cross-device QA, desktop OAuth/admin, and updater
release/update remain open gates. Run 3 includes the desktop asset-staging
change; Windows installation and runtime remain unverified. The checked-in
`firestore.rules` has no `promptShares` match and was deployed successfully to
`eclyrics-e8d68` on 2026-12-08 using
`firebase deploy --only firestore:rules --project eclyrics-e8d68 --non-interactive`.
Those deployed rules remain unchanged; the latest preview workflow did not
deploy Firestore rules. The LAN implementation does not use Firestore
session data. No Firebase Auth deployment has been made. The
earlier Auth configuration attempt stopped at `TOS_REQUIRED` before changing
Auth. The LAN path does not require a Firestore emulator; an emulator cannot
replace a real two-device LAN/browser test. Emulator-only Firebase wiring has
been removed, restoring the website's existing Firebase project configuration.

## Execution checklist

1. Completed: initial baseline `npm test` passed with 195 passed, 0 failed, and
   0 skipped; the JavaScript scanner passed for 61 files. The latest LNA run
   passed `npm test` with 222 passed, 0 failed, and 0 skipped; the JavaScript
   scanner passed for 100 files; the focused sharing/LNA matrix passed 38/38;
   and `git diff --check` passed. Earlier desktop Rust checks passed
   `cargo fmt --check`, `cargo check --locked --offline`, and
   `cargo test --locked --offline` (17/17).
2. Completed: the implementation review was incorporated here; refresh this
   plan if later code changes alter the documented behavior.
3. Completed: pushed the feature branch and built/uploaded the optimized Windows
   review installer and helper in [Actions run 6](https://github.com/edsclcn/eclyrics/actions/runs/48054985178)
   on commit `dcc1084`. This run predates the LNA diagnostics change; a new
   review build will be generated when the change is pushed.
4. Run Windows 10/11 desktop checks for Google sign-in, admin permissions,
   output parity, covered/minimized behavior, and resource use. Measure 1080p60.
5. Retest hash switching against the fixed viewer code. Then run browser
   sharing on two devices on the intended LAN. Verify create, immediate state,
   reconnect, revoke/stop, viewer limit, image/video changes, custom
   media/fonts, and browser local-network permission.
6. Deploy Firebase Hosting when the website feature is ready for users. Do not
   publish the signed desktop release until Windows install/update testing and
   signing configuration are complete.

Firestore Emulator Suite is not required to validate this LAN sharing path.
