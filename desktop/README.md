# EC Lyrics Desktop

`desktop/` is a Tauri 2 host for the existing application in `public/`. It loads
the same HTML, CSS, and JavaScript used by the website; it does not replace the
workspace UI with a prototype or a React rewrite. Rust provides the native
window host and desktop integrations.

Windows 10/11 x64 is the first release target. Apple Silicon macOS remains a
later target. The desktop app still needs a Windows GUI run and feature parity
review before it is ready for general use.

## Run the desktop shell

Install Rust with `rustup`, Node.js 22, and npm. From the repository root:

```sh
cd desktop
npm ci
npm run tauri -- dev
```

The Tauri development and build hooks run `npm run build:desktop-assets`. This
generates the platform icons and the small updater JavaScript bundle from the
existing website logo and local npm packages. Keep `desktop/icons/` and
`public/js/core/desktop-updater.bundle.js` generated; both paths are ignored by
Git.

### Google sign-in

Desktop sign-in opens Google in the system browser and returns to the app using
an ephemeral loopback callback. The desktop OAuth client ID is public and must
also be accepted by the same Firebase Authentication project.

Set the client ID before launching. For macOS or Linux:

```sh
export EC_LYRICS_GOOGLE_DESKTOP_CLIENT_ID="YOUR_DESKTOP_CLIENT_ID.apps.googleusercontent.com"
cd desktop
npm run tauri -- dev
```

For PowerShell:

```powershell
$env:EC_LYRICS_GOOGLE_DESKTOP_CLIENT_ID = "YOUR_DESKTOP_CLIENT_ID.apps.googleusercontent.com"
Set-Location desktop
npm run tauri -- dev
```

If the client ID is absent, the app reports that desktop sign-in is not
configured. No OAuth client secret is embedded in the app.

On macOS, if Cargo is missing from the terminal path after installing Rust,
open a new terminal or load rustup's environment:

```sh
source "$HOME/.cargo/env"
cargo --version
```

## Windows installer and app updates

The Windows bundle uses the NSIS setup installer and Tauri's small WebView2
bootstrapper. If WebView2 is not already installed, setup downloads it, so that
first installation needs an internet connection. The updater endpoint is the
GitHub Release `latest.json` for this repository.

When the updater is enabled, the desktop controller checks for an update shortly
after startup and downloads it in the background. When it is ready, the app
shows **Install and restart** and **Later**. Choosing **Later** closes the
downloaded update; the app checks again on a later launch. On Windows, choosing
**Install and restart** starts the installer, closes the app, and lets the
installer relaunch it. The non-Windows code path explicitly relaunches after
installation, but macOS packaging and releases are not configured yet.

The local updater key pair is now configured for signing: the protected private
key file is `~/.tauri/eclyrics-desktop-updater.key` (mode `0600`), and the
GitHub repository variable `EC_LYRICS_TAURI_UPDATER_PUBKEY` and secret
`TAURI_SIGNING_PRIVATE_KEY` are set. Do not copy key contents into this
documentation, commit the private key, or expose it in logs. No signed desktop
release or update has been built or published yet. The local build environment
and GitHub repository still do not have `EC_LYRICS_GOOGLE_DESKTOP_CLIENT_ID`,
so desktop OAuth sign-in cannot yet be tested through the release workflow.

### Windows review artifact

`.github/workflows/desktop-review.yml` builds an unsigned Windows x64 NSIS
installer when matching changes are pushed to `codex/desktop-app-migration`.
It uploads the installer as a GitHub Actions artifact for 14 days. The review
workflow does not create a GitHub Release, publish Firebase Hosting, or deploy
Firestore rules. It disables updater artifact generation and does not need the
OAuth or updater signing settings. Windows SmartScreen may warn when opening
the unsigned installer.

The workflow builds both the Tauri installer and the Windows x64 LAN prompt
sharing helper. The latest successful artifact publication is [review run 9](https://github.com/edsclcn/eclyrics/actions/runs/48079812730)
on commit `0c60eeb`. It uploaded installer artifact `ec-lyrics-windows-review-9`
and helper artifact `ec-lyrics-windows-lan-helper-9`. The installer
`EC Lyrics_0.1.0_x64-setup.exe` is 12,953,184 bytes, SHA256
`5ac0978a1e61dcc20ec1cbaa348b0712e6eaa61b46ffdbae4b4de13558facf53`; the
helper executable is 1,896,960 bytes, SHA256
`317f3ad9e1ba458324e35fc30904921e83ea80b529e42822b73572edcb7ffc65`. Both
artifacts are unsigned and review-only; neither was run on Windows. Windows
installation, runtime, and covered-output painting remain untested. Tauri's
background-throttling policy is unsupported on Windows. The helper executable
build path is
`desktop/lan-host/target/x86_64-pc-windows-msvc/release/eclyrics-lan-share-host.exe`.
Installing the app from this artifact does not validate Google sign-in. The
desktop OAuth client ID is absent from the local build environment and the
GitHub repository variable is not configured.

### Configure a signed Windows release

The updater key pair has been generated. Its local private key is stored outside
the repository at `~/.tauri/eclyrics-desktop-updater.key` with mode `0600`.
The GitHub repository updater variable and signing secret are configured.
Keep the private key backed up securely; do not regenerate or replace it unless
intentionally rotating the signing identity, since existing signed installs
will depend on that key.

The desktop OAuth client ID remains unconfigured both locally and in GitHub.
Configure that public client ID before using the signed release workflow. The
current GitHub setting status is:

| GitHub setting | Type | Value / status |
| --- | --- | --- |
| `EC_LYRICS_GOOGLE_DESKTOP_CLIENT_ID` | Variable | Public Google Desktop OAuth client ID; not configured |
| `EC_LYRICS_TAURI_UPDATER_PUBKEY` | Variable | Configured from the generated updater key pair |
| `TAURI_SIGNING_PRIVATE_KEY` | Secret | Configured from the generated updater key pair; local builds may use the key file path |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Secret, optional | Not set; the generated key has no passphrase |

For a local signed bundle, set `EC_LYRICS_TAURI_UPDATER_PUBKEY` and
`TAURI_SIGNING_PRIVATE_KEY` in the build environment. A local build with no
public key still runs, but it does not register the updater plugin.

To prepare a Windows draft release:

1. Update `version` in `desktop/tauri.conf.json` to the release version and
   merge that version to `main`.
2. In GitHub Actions, run **Build Windows desktop release** from `main` and
   enter a matching tag such as `v0.1.0`.
3. The workflow checks the tag against the desktop version and requires the
   OAuth and signing settings above. It builds the Windows x64 NSIS installer
   and asks Tauri Action to upload the updater JSON. The workflow creates a
   draft release; it does not publish it.
4. Test the installer and update flow on Windows 10/11. Publish the draft
   release manually only after that check. The `latest.json` endpoint becomes
   available to the updater after the release is published.

This workflow builds the desktop app; it does not deploy Firebase Hosting or
Firestore rules. Updater signing is configured, but no signed release or
update has been built or published, so live update checks remain unverified.
The release workflow also requires the Google Desktop OAuth client ID, which
is not yet configured locally or in GitHub.

## Implemented desktop integrations

- The Tauri main window loads `public/index.html` and the current workspace UI.
- Text output opens in a native Tauri window. The controller sends lineups over
  Tauri events; the desktop path skips Text lineup `localStorage` writes. The
  website's existing browser storage and popup flow remain unchanged.
- Image Lyrics opens a native `image-prompter` window and sends its `File` and
  `Blob` data through an in-memory `BroadcastChannel`.
- Video Lyrics opens a native `video-prompter` window and transfers video state
  and `Blob` media through an in-memory `BroadcastChannel`.
- Native Text, Image, and Video output windows pass
  `backgroundThrottling: 'disabled'` to Tauri. Tauri supports this policy on
  macOS 14+; its Windows runtime documents the policy as unsupported. Each
  output also requests a pending exclusive Web Lock whose name includes the
  output label and a per-window UUID. If UUID generation is unavailable, the
  code uses a timestamp/random suffix. Browser pages and the native controller
  do not request locks. If Web Locks are unavailable or the request rejects,
  the app logs a warning and continues output initialization.
- Desktop Google sign-in uses the system browser, PKCE, random state, an ID token
  nonce check, and Firebase `signInWithCredential`. Firebase remains the
  account and lyrics backend; no offline lyrics database or persistent desktop
  lyrics cache was added.
- Prompt-share controls are hidden in the Tauri app. Browser prompt sharing
  remains a website feature.

### Built-in video backgrounds and package size

The desktop asset build copies `public/` to the ignored
`desktop/desktop-frontend/` staging directory and excludes only the seven
built-in MP4 backgrounds. When running under Tauri, those backgrounds use
allowlisted URLs at `https://eclyrics.web.app/assets/videos/` and load directly
into the video output. This path does not create a `Blob` or call the explicit
video `IndexedDB` load/save flow. Built-in backgrounds therefore require a
network connection. If one cannot load, the desktop reports: “The built-in
background could not load. Check your internet connection, then choose it
again.” Custom videos and imported fonts keep their existing session-only
handling.

The website still uses its existing relative video paths and IndexedDB cache.
The seven production Hosting video URLs returned HTTP 200 with `video/mp4` on
2026-12-08; that confirms asset availability, not playback in a Tauri window.
The staged desktop frontend is 18.77 MiB, down from the 85.17 MiB website
directory. The latest local arm64 macOS `.app` measures 18.11 MiB, down from
82.67 MiB, and has been restarted. This local preview build disabled updater
artifact generation. Windows review run 9 produced a 12,953,184-byte installer and a 1,896,960-byte
helper; their SHA256 values are recorded above. Both are unsigned review
artifacts and were not run on Windows. Windows runtime and covered-output
painting remain untested.

#### Built-in video URL retention and versioning

Each built-in background has a stable ID and version. The current Video Lyrics
catalogue, desktop output allowlist, browser share viewer map, and Video output
map must agree on the `id:version` and canonical URL. For example,
`white-stars:2` currently resolves to
`https://eclyrics.web.app/assets/videos/white-stars.mp4?v=2`; the six other
built-ins are version `1` and use their current `.mp4` paths without a query
parameter. The desktop stage accepts only those exact production paths.

The `?v=` query is a cache identity only; Firebase Hosting serves the object
stored at the underlying path, so changing the query does not retain older
video bytes. When changing a built-in video's bytes, publish it at a new,
versioned path (for example, `white-stars-v3.mp4`) and update the catalogue,
Video output map, browser sharing map, and Tauri allowlist together. Keep old
versioned files on Hosting while released desktop builds or active browser
shares can still reference them. Publish the asset before shipping code that
references it. This keeps older app versions from silently receiving different
video bytes at the same URL.

## Validation status

The latest browser sharing checks passed: the focused sharing/token matrix
passed 59/59, the focused LNA suite passed 8/8, `npm test` passed 238/238,
`node scripts/check-javascript.js` passed for 101 files, and `git diff --check`
was clean. Earlier desktop Rust checks passed `cargo fmt --check`,
`cargo check --locked --offline`, and `cargo test --locked --offline` (17/17).
The focused prompt-sharing controller validation passed 13/13 checks. The new
behavior-driven `test/prompt-sharing-controllers.test.js` coverage exercises
Image/Video asset upload and reuse, prompt and playback updates, revoke and
recreate, and a stale-video-upload race.
A focused `node --test test/tauri-output-web-lock.test.js` run passed 5/5 checks.
It verifies Web Lock requests and that `backgroundThrottling: 'disabled'` is
passed to all three native output window options; it does not test painting.
A fresh arm64 macOS `.app` rebuilt at 18.11 MiB and was restarted; updater
artifact generation was disabled for this local preview build.
CoreGraphics/AppKit previously observed the main
window at `(95, 67)`, sized `1280×800` on the primary display. CUA still
reports `cgWindowNotFound`, so the rendered app content was not inspected and
sign-in or video playback was not validated. Windows review
[run 9](https://github.com/edsclcn/eclyrics/actions/runs/48079812730) on commit
`0c60eeb` uploaded the unsigned review installer and helper; Windows runtime
and covered-output painting remain untested. Tauri's background-throttling
policy is unsupported on Windows. The desktop OAuth client ID remains absent
locally and in GitHub, so desktop Google login and admin permissions have not
been validated. No signed release/update or updater flow has been built or
exercised. Image/Video output readiness and close/reopen behavior have not
been validated in the application. A published signed update and its
install/restart flow have not been exercised.

Covered-window painting remains unverified. All three native output windows
pass `backgroundThrottling: 'disabled'`; Tauri supports this policy on macOS
14+ and documents Windows and Linux as unsupported. Windows 10/11 painting
therefore remains unsupported by this API and unverified. Windows WebView2 has
separate controller visibility behavior through `IsVisible`, which is not a
documented switch that guarantees background timer execution or continued
painting for this app. The pending Web Lock is a best-effort signal, not proof.
The focused test verifies option forwarding only. The user-linked [kstack issue
#513](https://github.com/kstackhq/kstack/issues/513) is open research: its lone
comment reports source inspection and explicitly provides no platform
measurements. Neither that issue nor API descriptions establish that this app
will repaint while covered. Test covered-but-not-minimized output, minimized
output, and 1080p60 on Windows 10/11. Full desktop feature parity also remains
unverified. See [Tauri background
throttling](https://v2.tauri.app/reference/config/#backgroundthrottlingpolicy)
and [WebView2 controller visibility](https://learn.microsoft.com/en-us/dotnet/api/microsoft.web.webview2.core.corewebview2controller.isvisible?view=webview2-dotnet-1.0.4191.47).

## Browser prompt sharing

The website has browser-only Text, Image, and Video prompt sharing. The Tauri
app hides these share controls. A controller signs in with the existing Google
account; viewers open the relevant website page without signing in. A Windows
helper runs manually on the controller PC. Each helper process supports one
active prompt share and up to two connected viewers. The controller can revoke
the link, and stopping the helper ends the share.

The controller and viewer exchange prompt state directly with the helper over
the local network. Text state is validated and sanitized by the viewer. Image
sharing sends the active image and presentation state. Video sharing sends
lyrics, display settings, and playback position/rate; built-in videos load from
the website, while a custom video and custom font are uploaded to the helper.
The helper transfers binary assets in 128 KiB chunks. One media asset is
limited to 64 MiB and one custom font to 10 MiB; active and staging assets are
bounded per helper process: the per-session role ceilings are 128 MiB for media
and 20 MiB for fonts, with a combined hard cap of 138 MiB. Media responses
support byte ranges and use `Cache-Control: no-store`.

Prompt state and uploaded media stay in helper memory and are discarded when
the share is revoked or the helper exits. This sharing flow makes no Firestore
session reads or writes and adds no persistent prompt or media cache. Existing
browser lyric caching remains unchanged. Desktop lyric-library caching is
disabled in Tauri; Firebase remains the account and lyric backend.

The helper binds only to detected RFC1918 IPv4 interfaces and requires each
controller/viewer connection to come from the same subnet as its listener. It
checks an exact allowed `Origin`; the default is `https://eclyrics.web.app`.
The website page is HTTPS while the helper WebSocket and media endpoint use
`ws://` and `http://` on the private network. Chrome or Edge may request Local
Network Access permission. It was approved once during the manual fresh-link
Text check below. Windows Firewall and cross-device behavior have not been
validated on Windows. A subnet check does not prove both devices are on the
same Wi-Fi SSID. See
[`desktop/lan-host/README.md`](lan-host/README.md) and
[`docs/features/prompt-sharing/README.md`](../docs/features/prompt-sharing/README.md)
for setup and implementation details.

The controller and Text, Image, and Video viewers query the browser's
`local-network` permission when available. The query is safe on unsupported
browsers and never delays the WebSocket opened by the explicit **Connect**
action. The permission diagnostic query is bounded to one second for every
failure reason and distinguishes denied, granted, prompt, and unknown states.
The controller and viewers start a 15-second watchdog before WebSocket open,
then start another 15-second watchdog after open while waiting for
authentication or the prompt. Text, Image, and Video viewers can retry after
failure. They clear or invalidate old timers after replacement, closure, or
prompt receipt, so stale timeouts cannot affect a newer attempt. These
diagnostics do not change the helper protocol, Firestore flow, or Firestore
rules.

The current PR Firebase Hosting preview is
[`https://eclyrics--pr30-codex-desktop-app-mi-y38p6ld6.web.app`](https://eclyrics--pr30-codex-desktop-app-mi-y38p6ld6.web.app),
expires 2026-12-15 at 14:22:30 UTC, and was deployed by [workflow run
48080515534](https://github.com/edsclcn/eclyrics/actions/runs/48080515534) on
commit `0c60eeb`. The PR workflow deployed only its temporary Hosting preview;
it did not deploy production Hosting or Firestore rules. Local and preview
SHA256 values matched for Text `viewer.js`
(`c54a209ea385aaf2ba00e5035112e5a55be98b7a8faa80dedd5d1830a111d394`), Image
`image-viewer.js` (`7b4be94a3cb1d210680a6479e74c225ae8668a972033418bcb2c8ff50955e80a`),
Video `video-viewer.js`
(`b98fe08e9ab9ce24b478688428191527df40aa1aa1c2ff9ee37b27ec0f94a129`), LNA
diagnostics (`829cd28d337cc40cb5c07756123f81b18e3765605e9c51d4f0ad7b04b854fae7`),
and controller `session.js`
(`3ab4e161541eb0eacde545d714ec1b70fbae008ebb464378c0cd07dee843006b`). Firebase
pages use the existing project backend for account and lyric behavior; live
LAN prompt state uses the local helper and is not stored or relayed through
Firestore.

An earlier local CLI Hosting deploy attempt failed with expired credentials;
the preview was subsequently deployed successfully by the GitHub workflow. An
earlier manual Text smoke test successfully opened an anonymous share and
received initial and live prompt state after Local Network Access approval;
that remains historical evidence. For current QA, an existing signed-in Brave
session and Text prompt setup succeeded. A second attempt built and started the
local helper, entered a temporary QA prompt, sent it to the prompter, and
opened sharing. Connect still timed out after about 15 seconds, reported the
permission as undecided, and showed Site Settings guidance; no browser
permission prompt appeared. Brave policy rejected navigation to its internal
`brave:` settings, so Site Settings could not be opened or permission changed.
The watchdog restored the Retry control, but no post-permission retry was
possible. An Edge fallback reached Google account selection but required a
password challenge; no password was entered. No share, viewer, media-transfer,
or viewer-cap journey was completed; Firestore traffic was not measured. The
helper was stopped and port 8765 was confirmed closed.
The preview workflow deployed Hosting only, with no production Hosting or
Firestore rules deployment.
Windows 10/11 runtime, 1080p60 repaint, cross-device QA, desktop OAuth/admin,
and updater release/update remain open gates. Production Hosting remains on the
2026-11-22 release at `https://eclyrics.web.app`; the preview workflow made no
production Hosting or Firestore rules deployment. The current Windows artifacts are unsigned review build [run 9](https://github.com/edsclcn/eclyrics/actions/runs/48079812730)
on commit `0c60eeb`; neither artifact was run on Windows. Windows installation,
runtime, and covered-output painting remain untested.

`.github/workflows/firebase-hosting-preview.yml` deploys a seven-day,
Hosting-only preview to `desktop-app-review` when relevant frontend files
change on `codex/desktop-app-migration` (including `public/**`, package files,
Firebase config files, or the workflow). It does not deploy production Hosting
or Firestore rules.

The checked-in `firestore.rules` has no `promptShares` match and was deployed
successfully to `eclyrics-e8d68` on 2026-12-08 with
`firebase deploy --only firestore:rules --project eclyrics-e8d68 --non-interactive`.
An earlier direct Firebase CLI deployment attempt failed after credentials
expired; the current preview was subsequently deployed by GitHub workflow.
The Firestore rules deployed successfully on 2026-12-08 remain unchanged. This LAN transport does not read or write Firestore
session data. Emulator-only Firebase wiring has been removed, restoring the website's existing Firebase project configuration. No
Firebase Auth deployment was made. Live desktop Google sign-in and admin
permissions remain unverified: the OAuth client ID is absent locally and the
GitHub variable is not configured. The existing browser
lyric caching was not changed.
