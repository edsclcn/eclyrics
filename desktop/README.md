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

The updater is disabled unless `EC_LYRICS_TAURI_UPDATER_PUBKEY` is present at
build time. This branch does not contain an updater public key or private key.
The private key signs release bundles and must never be committed. If that key
is lost, future bundles cannot update installations signed with it.

### Windows review artifact

`.github/workflows/desktop-review.yml` builds an unsigned Windows x64 NSIS
installer when matching changes are pushed to `codex/desktop-app-migration`.
It uploads the installer as a GitHub Actions artifact for 14 days. The review
workflow does not create a GitHub Release, publish Firebase Hosting, or deploy
Firestore rules. It disables updater artifact generation and does not need the
OAuth or updater signing settings. Windows SmartScreen may warn when opening
the unsigned installer.

The workflow builds both the Tauri installer and the Windows x64 LAN prompt
sharing helper. The [latest review run](https://github.com/edsclcn/eclyrics/actions/runs/48015032360)
completed successfully and uploaded both as separate 14-day artifacts. They
expire on 2026-12-22 UTC. The helper binary is at
`desktop/lan-host/target/x86_64-pc-windows-msvc/release/eclyrics-lan-share-host.exe`.
The Windows installer and helper have not yet been installed or exercised on a
Windows device.
Installing the app from this artifact does not validate Google sign-in unless
`EC_LYRICS_GOOGLE_DESKTOP_CLIENT_ID` is also configured.

### Configure a signed Windows release

Before creating the first release, generate an updater key pair from the
`desktop/` directory:

```sh
mkdir -p "$HOME/.tauri"
npm run tauri signer generate -- -w "$HOME/.tauri/eclyrics.key"
```

Keep the generated private key file outside the repository and backed up in a
secure location. Configure these GitHub repository variables and secrets:

| GitHub setting | Type | Value |
| --- | --- | --- |
| `EC_LYRICS_GOOGLE_DESKTOP_CLIENT_ID` | Variable | Public Google Desktop OAuth client ID |
| `EC_LYRICS_TAURI_UPDATER_PUBKEY` | Variable | Contents of `eclyrics.key.pub` |
| `TAURI_SIGNING_PRIVATE_KEY` | Secret | Private key contents; local builds may use the key file path |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Secret, optional | Password used when generating the private key |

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
Firestore rules. A live signed update check cannot be verified until the key
settings exist and a release is published.

## Implemented desktop integrations

- The Tauri main window loads `public/index.html` and the current workspace UI.
- Text output opens in a native Tauri window. The controller sends lineups over
  Tauri events; the desktop path skips Text lineup `localStorage` writes. The
  website's existing browser storage and popup flow remain unchanged.
- Image Lyrics opens a native `image-prompter` window and sends its `File` and
  `Blob` data through an in-memory `BroadcastChannel`.
- Video Lyrics opens a native `video-prompter` window and transfers video state
  and `Blob` media through an in-memory `BroadcastChannel`.
- Native Text, Image, and Video output windows request a pending exclusive Web
  Lock whose name includes the output label and a per-window UUID. If UUID
  generation is unavailable, the code uses a timestamp/random suffix. Browser
  pages and the native controller do not request locks. If Web Locks are
  unavailable or the request rejects, the app logs a warning and continues
  output initialization.
- Desktop Google sign-in uses the system browser, PKCE, random state, an ID token
  nonce check, and Firebase `signInWithCredential`. Firebase remains the
  account and lyrics backend; no offline lyrics database or persistent desktop
  lyrics cache was added.
- Prompt-share controls are hidden in the Tauri app. Browser prompt sharing
  remains a website feature.

## Validation status

Current local checks passed: `npm test` (195 passed, 0 failed, 0 skipped),
`node scripts/check-javascript.js` (61 files passed), `cargo fmt --check`,
`cargo check --locked --offline`, and `cargo test --locked --offline` (17/17
passed).
A macOS `.app` build succeeded at 82.67 MiB, but GUI/runtime behavior has not
been validated. The Windows review workflow successfully built and uploaded
the installer and helper, but neither has been installed or exercised on
Windows. The desktop OAuth client ID and updater signing configuration are
missing, so live Google/Firebase sign-in,
Firebase admin permissions in Tauri, and automatic updates have not been
validated. Image/Video output readiness and close/reopen behavior have not
been validated in the application. A published signed update and its
install/restart flow have not been exercised.

Covered-window painting remains unverified. On the desktop platforms in scope,
Tauri's `backgroundThrottling` policy applies on macOS; Tauri documents Windows
and Linux as unsupported. Windows WebView2 has separate controller visibility
behavior through `IsVisible`, which is not a documented switch that guarantees
background timer execution or continued painting for this app. The pending Web
Lock is a best-effort workaround, not proof. The user-linked [kstack issue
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
Network Access permission. Browser permission prompts, Windows Firewall, and
cross-device behavior have not been validated on Windows. A subnet check does
not prove both devices are on the same Wi-Fi SSID. See
[`desktop/lan-host/README.md`](lan-host/README.md) and
[`docs/features/prompt-sharing/README.md`](../docs/features/prompt-sharing/README.md)
for setup and implementation details.

The share UI and helper code are in this branch and have not been deployed to
Firebase Hosting. The review workflow is configured to upload a Windows helper
artifact, but no Windows artifact has been verified; the public release
download URL is not live until a release includes the helper. The checked-in
`firestore.rules` matches
`HEAD` and contains no `promptShares` rules. Production still has the previously
deployed `promptShares` rules because the latest rules deployment attempt failed
before any change; Firebase CLI reauthentication is required with
`firebase login --reauth`. This LAN transport does not use those production
rules. Emulator-only Firebase wiring has been removed, restoring the website's
existing Firebase project configuration. No Hosting or Auth deployment was
made for the current branch. The existing browser lyric caching was not
changed.
