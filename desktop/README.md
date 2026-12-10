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

Set both OAuth values before launching. Use the secret paired with this same
Google Desktop OAuth client. For macOS or Linux:

```sh
export EC_LYRICS_GOOGLE_DESKTOP_CLIENT_ID="YOUR_DESKTOP_CLIENT_ID.apps.googleusercontent.com"
export EC_LYRICS_GOOGLE_DESKTOP_CLIENT_SECRET="YOUR_DESKTOP_CLIENT_SECRET"
cd desktop
npm run tauri -- dev
```

For PowerShell:

```powershell
$env:EC_LYRICS_GOOGLE_DESKTOP_CLIENT_ID = "YOUR_DESKTOP_CLIENT_ID.apps.googleusercontent.com"
$env:EC_LYRICS_GOOGLE_DESKTOP_CLIENT_SECRET = "YOUR_DESKTOP_CLIENT_SECRET"
Set-Location desktop
npm run tauri -- dev
```

The client ID and secret are read while the app is built. If either value is
missing, desktop sign-in is not configured. The v0.1.3 Windows release workflow
reads `EC_LYRICS_GOOGLE_DESKTOP_CLIENT_ID` from a GitHub Actions variable and
`EC_LYRICS_GOOGLE_DESKTOP_CLIENT_SECRET` from a GitHub Actions secret. The
secret must belong to the same Desktop OAuth client as the client ID.

Google Desktop OAuth secrets cannot be kept confidential in a distributed app:
the configured value is embedded in the built desktop binary and can be
extracted from it. GitHub Actions keeps the value out of tracked source and
masks it in workflow logs, but does not hide it from someone who has the
installed app. Never commit the secret or paste it into chat, an issue, or a
log.

The published v0.1.2 build predates the client-secret fix. The published
v0.1.3 release shows a safe Google error code in parentheses when it can read a
token-exchange error. For generic token-exchange failures, it may also show
Google's sanitized `error_description`, filtered and limited to 180 characters.
Unreadable responses can still show a generic message. These details help
diagnose failures but do not establish successful Windows sign-in. Share only
the displayed provider code and short message with support; never share a
browser callback code, token, or client secret. Test sign-in against the live
Firebase project before calling it fixed.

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

The release tag must match the desktop version in `desktop/tauri.conf.json`.
The v0.1.3 Windows release is published. The next planned desktop release is
v0.1.4 and uses tag `v0.1.4`; it is not published yet. Keep Tauri, Cargo, and
npm version files in sync. Before
attaching release assets, the Windows workflow regenerates icons from
`public/assets/images/logo.png` and checks that the built app executable
contains that icon.

On a production Hosting deploy with a published Windows release, the workflow
downloads the stable installer from that release and stages it in the ignored
`public/downloads/` directory. The `/downloads` page links to
`https://eclyrics.web.app/downloads/EC-Lyrics-Windows-Setup.exe`; Firebase
Hosting serves it with attachment headers. Installer downloads use the same
Hosting data-transfer allowance as the website. Firebase currently lists
10 GB/month at no cost; usage beyond that follows the project's plan and
[Hosting quotas and pricing](https://firebase.google.com/docs/hosting/usage-quotas-pricing).
Browser prompt sharing continues to use the separate Signaling Worker.

When the updater is enabled, the desktop controller checks for an update shortly
after startup and downloads it in the background. When it is ready, the app
shows **Install and restart** and **Later**. Choosing **Later** closes the
downloaded update; the app checks again on a later launch. On Windows, choosing
**Install and restart** starts the installer, closes the app, and lets the
installer relaunch it. The non-Windows code path explicitly relaunches after
installation, but macOS packaging and releases are not configured yet.

The updater public key in `desktop/tauri.conf.json` is base64-encoded public
data and is safe to commit. The GitHub Actions variable
`EC_LYRICS_TAURI_UPDATER_PUBKEY` must contain exactly the same value as
`plugins.updater.pubkey` in that file. Do not decode, re-encode, or otherwise
transform it. Earlier guidance that the variable's base64 format was wrong was
incorrect; base64 is expected here. The signing private key is separate: keep
it only in the GitHub Actions secret `TAURI_SIGNING_PRIVATE_KEY` and the local
protected file `~/.tauri/eclyrics-desktop-updater.key` (mode `0600`). Never
commit or log the private key. These keys sign Tauri updater packages; they do
not Authenticode-sign the Windows installer. The published `v0.1.0` release
contains signed updater artifacts; Windows may still show a SmartScreen warning
when opening the installer. The GitHub repository
variable `EC_LYRICS_GOOGLE_DESKTOP_CLIENT_ID` is configured and its value
matches the expected Google Desktop OAuth client ID format. The matching
`EC_LYRICS_GOOGLE_DESKTOP_CLIENT_SECRET` is stored as a GitHub Actions secret
for the v0.1.3 build. These settings do not validate desktop sign-in; the app
still needs a runtime Google sign-in and admin-permissions check. Local
development builds must set both values in the environment before building.

### Windows review artifact

`.github/workflows/desktop-review.yml` builds an unsigned Windows x64 NSIS
installer when matching changes are pushed to `codex/desktop-app-migration`.
It uploads the installer as a GitHub Actions artifact for 14 days. The review
workflow does not create a GitHub Release, publish Firebase Hosting, or deploy
Firestore rules. It disables updater artifact generation and does not need
updater signing settings. It uses the OAuth client ID variable and client
secret Actions secret so the review build can exercise Google sign-in. Windows
SmartScreen may warn when opening the unsigned installer.

The workflow builds both the Tauri installer and the Windows x64 LAN prompt
sharing helper. The latest successful artifact publication is [review run 11](https://github.com/edsclcn/eclyrics/actions/runs/48094126410).
It uploaded installer ZIP `ec-lyrics-windows-review-11` (12,968,498 bytes;
contains a 12,983,693-byte installer executable) and helper ZIP
`ec-lyrics-windows-lan-helper-11` (777,589 bytes; contains a 1,896,960-byte
helper executable).
Both are unsigned review artifacts. The workflow completed the build and
artifact upload, but Windows installation, runtime, and covered-output
painting remain unverified. Tauri's background-throttling policy is unsupported
on Windows. The helper executable build path is
`desktop/lan-host/target/x86_64-pc-windows-msvc/release/eclyrics-lan-share-host.exe`.
Installing the app from this artifact does not validate Google sign-in or
admin permissions.

### Configure a signed Windows release

The updater key pair has been generated. Its public key is stored in
`desktop/tauri.conf.json`; this base64-encoded value is public and may be
committed. The GitHub Actions variable `EC_LYRICS_TAURI_UPDATER_PUBKEY` must
match the config value exactly. The private key stays outside the repository:
in GitHub Actions secret `TAURI_SIGNING_PRIVATE_KEY` and the local protected
file `~/.tauri/eclyrics-desktop-updater.key` (mode `0600`). Keep the private
key backed up securely; do not regenerate or replace it unless intentionally
rotating the signing identity, since existing signed installs depend on that
key.

The GitHub repository has the public desktop OAuth client ID variable
configured, and its value matches the expected client ID format. Set the same
variable locally before launching a development build. Desktop sign-in and
admin permissions still need runtime validation. The current GitHub setting
status is:

| GitHub setting | Type | Value / status |
| --- | --- | --- |
| `EC_LYRICS_GOOGLE_DESKTOP_CLIENT_ID` | Variable | Configured; expected client ID format verified |
| `EC_LYRICS_GOOGLE_DESKTOP_CLIENT_SECRET` | Secret | Configured for v0.1.3 and reused for planned v0.1.4; embedded and extractable from the app |
| `EC_LYRICS_TAURI_UPDATER_PUBKEY` | Variable | Must exactly match `plugins.updater.pubkey` in `desktop/tauri.conf.json` |
| `TAURI_SIGNING_PRIVATE_KEY` | Secret | Private signing key; local builds may load it from the protected key file |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Secret, optional | Not set; the generated key has no passphrase |

For a local signed bundle, set `EC_LYRICS_TAURI_UPDATER_PUBKEY` and
`TAURI_SIGNING_PRIVATE_KEY` in the build environment. A local build with no
public key still runs, but it does not register the updater plugin.

To prepare a Windows draft release:

1. Set the desktop version consistently in `desktop/tauri.conf.json`,
   `desktop/Cargo.toml`, `desktop/package.json`, and their lockfiles, then merge
   the version to `main`.
2. In GitHub Actions, run **Build Windows desktop release** from `main` and
   enter the matching tag, `v0.1.4` for version `0.1.4`.
3. The workflow checks the tag against the desktop version and requires the
   OAuth and signing settings above. It builds the Windows x64 NSIS installer
   and updater artifacts, then attaches the stable installer as
   `EC-Lyrics-Windows-Setup.exe`. It replaces any earlier copy on the draft
   release and removes the legacy LAN helper asset. The workflow creates a
   draft release; it does not publish it. No sharing helper is packaged.
4. Test the draft installer on Windows 10/11, including Google sign-in,
   administrator access, Text/Image/Video outputs, and covered-window painting.
   The painting check is still required; Tauri's background-throttling policy
   is unsupported on Windows and build success does not demonstrate repaint.
5. Publish the draft after Windows checks pass. This triggers
   `.github/workflows/firebase-hosting-merge.yml`; for the release event it
   downloads the just-published installer, stages it under the ignored
   `public/downloads/`, and deploys the Downloads page and installer to Firebase
   Hosting at `/downloads/EC-Lyrics-Windows-Setup.exe`. Firebase Hosting serves
   the installer from the EC Lyrics site with attachment headers; the page does
   not expose the GitHub release URL. Apple silicon Mac remains marked as
   coming soon.

The v0.1.4 release is planned and has not been published. Its desktop release
workflow does not deploy Firebase Hosting or Firestore
rules. The Hosting workflow deploys Firestore rules only for `push` events, not
when a release is published. The desktop download path does not require a
Signaling Worker deploy; browser prompt sharing continues to use that separate
Worker. Updater signing is configured, but successful update installation has
not been validated on Windows. Desktop sign-in and admin permissions still
need a Windows runtime check against the live Firebase project.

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
- The desktop song library waits for Firebase Auth to restore a signed-in,
  non-anonymous user and for that user's ID token before reading the `lyrics`
  collection. Firestore rules require sign-in to read lyrics and admin access
  to write them; these permissions are unchanged. Browser lyrics caching is
  unchanged.
- Prompt-share controls are hidden in the Tauri app. Browser prompt sharing
  remains a website feature.

### Windows window capture in vMix

Use vMix's **Local Desktop Capture** input for the native EC Lyrics prompt
window, and select **WindowsGraphicsCapture** as its capture method. vMix notes
that GDI may not capture browser surfaces, while WindowsGraphicsCapture supports
most apps and browsers ([capture guide](https://www.vmix.com/help29/LocalDesktopCapture.html)).
To remove the mouse pointer, right-click the vMix capture input and turn off
**Show Cursor**. vMix 27 added cursor control for WindowsGraphicsCapture
([release notes](https://blog.vmix.com/vmix-27-is-here/)); use vMix 27 or later.

This is capture-software guidance, not confirmation that covered EC Lyrics
windows repaint correctly. Windows/vMix output and cursor behavior still need a
Windows smoke test.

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
artifact generation. Windows review run 11 produced a 12,968,498-byte
installer ZIP containing a 12,983,693-byte installer executable and a
777,589-byte helper ZIP containing a 1,896,960-byte helper executable. Both
are unsigned review artifacts; Windows runtime and covered-output painting
remain unverified.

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
passed 59/59, the focused LNA suite passed 8/8, `npm test` passed 240/240,
`node scripts/check-javascript.js` passed for 102 files, and `git diff --check`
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
[run 11](https://github.com/edsclcn/eclyrics/actions/runs/48094126410) uploaded
the unsigned review installer and helper; Windows installation, runtime, and
covered-output painting remain unverified. Tauri's background-throttling
policy is unsupported on Windows. The GitHub OAuth client ID variable is
configured and its format verified, but desktop Google login and admin
permissions have not been validated at runtime. No signed release/update or
updater flow has been built or exercised. Image/Video output readiness and
close/reopen behavior have not been validated in the application. A published
signed update and its install/restart flow have not been exercised.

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
deployed by the latest successful PR Hosting [workflow run
48091880534](https://github.com/edsclcn/eclyrics/actions/runs/48091880534) on
commit `461dc0b`. This temporary workflow preview deployed only Hosting; it
did not deploy production Hosting or Firestore rules. Local and preview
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
the preview was subsequently deployed by the GitHub workflow. An earlier
manual Text smoke test opened an anonymous share and received initial and live
prompt state after Local Network Access approval; that remains historical
evidence. In the latest PR-preview QA, the controller signed in with Google
and showed the Admin navigation. Brave's Local Network Access prompt was
allowed; the controller then connected to the helper and created a link. In
Edge, an anonymous viewer's Local Network Access prompt was also allowed, but
the viewer remained blank after retry. The controller later showed
disconnected. I stopped the helper and closed the temporary tabs, invalidating
that test link. Browser end-to-end sharing therefore remains unverified. No
production data or rules were changed during this QA.
Windows 10/11 runtime, 1080p60 repaint, cross-device QA, desktop OAuth/admin,
and updater release/update remain open gates. Production Hosting remains on the
2026-11-22 release at `https://eclyrics.web.app`; the preview workflow made no
production Hosting or Firestore rules deployment. The current Windows artifacts
are unsigned review build [run 11](https://github.com/edsclcn/eclyrics/actions/runs/48094126410).
Windows installation, runtime, and covered-output painting remain unverified.

`.github/workflows/firebase-hosting-preview.yml` deploys a seven-day,
Hosting-only preview to `desktop-app-review` when relevant frontend files
change on `codex/desktop-app-migration` (including `public/**`, package files,
Firebase config files, or the workflow). It does not deploy production Hosting
or Firestore rules.

The checked-in `firestore.rules` has no `promptShares` match; that describes
repository source and does not establish the current production rules. The
preview workflow deployed Hosting only, with no production Hosting or Firestore
rules deployment as part of this review. The LAN transport does not read or
write Firestore session data. Emulator-only Firebase wiring has been removed,
restoring the website's existing Firebase project configuration. No Firebase
Auth deployment was made. The GitHub desktop OAuth client ID variable is
configured and its format verified, but live desktop Google sign-in and admin
permissions remain unverified. The existing browser lyric caching was not
changed.
