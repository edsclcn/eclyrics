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
The v0.1.3 Windows release is published. The v0.1.4 Windows draft was built
with a signed Tauri updater artifact and remains unpublished. Keep Tauri,
Cargo, and npm version files in sync. Before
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

The Windows review and release workflows stage the official NDI 6 Runtime,
then bundle its x64 DLL and runtime license notices with the app. The Windows
installer also includes EC Lyrics' NDI SDK terms. A user installing that
Windows app does not need to install NDI Runtime separately. This includes the
runtime component only; it does not include the full NDI Tools suite. Browser
and macOS builds do not include NDI.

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
installer when matching changes are pushed to `codex/desktop-app-migration` or
`codex/broadcast-output-center`. It uploads the installer as a GitHub Actions
artifact for 14 days. The review workflow does not create a GitHub Release,
publish Firebase Hosting, or deploy Firestore rules. It disables updater
artifact generation and does not need updater signing settings. It uses the
OAuth client ID variable and client secret Actions secret so the review build
can exercise Google sign-in. Windows SmartScreen may warn when opening the
unsigned installer.

The review workflow now builds the Tauri installer only; it does not build or
upload a separate sharing helper. It passes the `EC_LYRICS_SHARE_ENDPOINT`
Actions variable into the desktop build. Because the review build makes this
setting optional, it can still build when the variable is missing, but desktop
Broadcast links will not connect without a configured Worker endpoint.
Installer creation does not validate sign-in, admin permissions, NDI, or
covered-window painting.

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
| `EC_LYRICS_GOOGLE_DESKTOP_CLIENT_SECRET` | Secret | Configured for v0.1.3 and reused for the v0.1.4 draft; embedded and extractable from the app |
| `EC_LYRICS_SHARE_ENDPOINT` | Variable | Required for desktop Broadcast links; set to the deployed Cloudflare Worker HTTPS origin |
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
   OAuth, signing, and `EC_LYRICS_SHARE_ENDPOINT` settings above. It builds the
   Windows x64 NSIS installer and updater artifacts, then attaches the stable installer as
   `EC-Lyrics-Windows-Setup.exe`. It replaces any earlier copy on the draft
   release. The workflow creates a draft release; it does not publish it. No
   separate sharing helper is packaged.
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

The v0.1.4 draft build completed in run `48533520516` and refreshed
`EC-Lyrics-Windows-Setup.exe` (17,005,313 bytes); its Tauri updater artifact is
signed. The release remains a draft;
it has not been published. Its desktop workflow does not deploy Firebase
Hosting, Firestore rules, or the Signaling Worker. The Hosting workflow deploys
Firestore rules only for `push` events, not when a release is published.
Desktop and browser Broadcast links need the Signaling Worker deployed with
the current allowed origins; the production Worker allowlist deployment is
still pending. The release build injects its URL from
`EC_LYRICS_SHARE_ENDPOINT`. No helper app is required. Updater signing is
configured, but successful update installation has not been validated on
Windows. Desktop sign-in and admin permissions still need a Windows runtime
check against the live Firebase project.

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
### Broadcast outputs

Text, Image, and Video Lyrics use the same **Broadcast** button in their
preview toolbar. The dialog keeps each prompt mode's output controls together.
In a browser, it offers **External display** and **Broadcast link**. In the
Tauri app, it also shows **NDI feed**; NDI is enabled only on Windows.

- **External display** opens the current mode's prompt in a separate window.
  The desktop app can move that window to a selected monitor. Text, Image, and
  Video continue to use their existing output windows and controller state.
- **Broadcast link** uses the existing Cloudflare Signaling Worker and viewer
  pages for Text, Image, or Video. Each mode has an independent link and up to
  two viewers per link. Viewers do not sign in. The desktop app builds viewer
  URLs on `https://eclyrics.web.app`; browser links use the current site origin.
  Text playback controls publish as soon as the controller reports them.
  A large image, video, or font transfer can delay updates on the same link.
- **NDI feed** targets 30 fps at 1920×1080 from the selected Text, Image, or
  Video output. It renders from the controller's current preview in the main
  WebView, so an External display prompt does not need to be opened. External
  display can be added while NDI is running. Text and Video NDI feeds remain
  independent, so synchronized Text+Video can send both previews separately.
  On Windows, it uses UYVY 4:2:2 when WebGL2 initializes: each
  packed frame is 4,147,200 bytes, half the 8,294,400-byte RGBA frame. If
  WebGL2 cannot initialize, that feed uses RGBA. The exporter can render during
  a send and keeps only the newest frame waiting to go out. The Windows sender
  uses the NDI SDK’s asynchronous send when available. On Windows WebView2,
  NDI uses one shared UYVY frame slot when supported: the controller preview
  copies a frame into shared memory and sends only metadata through Tauri, then
  Rust copies it into native-owned memory.
  Raw-frame Tauri transfer remains the fallback. This removes the large pixel
  payload from the supported path, but has no measured speed or latency result
  yet. Receiver cadence and resource use still need Windows testing.

Text and Video render self-contained SVG overlays. The exporter embeds
same-origin background images and active fonts as data URLs so canvas readback
does not rely on loading external assets from the SVG. During Text scrolling,
the exporter reuses cached background and lyric layers as the position changes.
Video draws the active video onto the canvas and reuses the decoded lyrics
overlay until the prompt changes. Built-in video files use the CORS header for
`/assets/videos/**` in [firebase.json](../firebase.json).

The existing Canvas 2D renderer still composes the full prompt frame. WebGL2
uploads that canvas to a texture and packs each adjacent pixel pair into UYVY
bytes in `U Y0 V Y1` order, using limited-range Rec.709 4:2:2 chroma. The native
NDI frame uses the `UYVY` FourCC and a 3,840-byte line stride. This reduces the
raw frame payload to half the RGBA size; it does not establish a measured
frame-rate or latency improvement. If WebGL2 cannot initialize, that feed uses
RGBA. If packing or readback fails after startup, EC Lyrics stops the current
feed rather than switching formats mid-session. A fresh feed started in the
same prompt document then uses RGBA.

For the shared-memory path, the controller creates one 4,147,200-byte WebView2
buffer per feed and exposes it to the main controller WebView. The controller
preview writes the UYVY frame into that slot and invokes
`ndi_push_shared_frame` with its session and frame metadata. The native command
validates the sender, session, dimensions, format, and slot, then copies the
bytes into native-owned storage before the next write. The existing exporter
allows only one bridge callback in flight and keeps the newest pending rendered
frame. If WebView2 setup or a shared transfer fails, the bridge falls back to
`ndi_push_frame`, which sends raw frame bytes. There is still a
JavaScript-to-shared-buffer copy and a native copy; this is not a zero-copy
path.

Image Lyrics draws the uploaded image directly into the frame at its displayed
position and scroll offset. The exporter paces frames at up to 30 fps, and the
native NDI sender advertises 30 fps. Windows WebView2 readback, visual parity,
and scrolling smoothness in vMix still need manual validation.

#### Profile NDI performance

The Windows Tauri controller shows **Performance capture** in the NDI card for
an active feed. Profiling is off by default. To collect a report, start the NDI
feed, choose **Start capture**, let that prompt run for a few seconds, then
choose **Stop capture**. Use **Copy report** to put the JSON on the clipboard or
**Save JSON** to download it. Each capture belongs to the current Text, Image,
or Video feed session; start a new capture after restarting a feed.

The report measures prompt-side work (DOM cloning and styles, asset inlining,
SVG creation and rasterization, canvas composition and pixel readback), UYVY
GPU packing (`uyvyPackMs`) and GPU buffer readback (`uyvyReadbackMs`), frame
pacing and age, cache use, queued/replaced frames, and native busy drops. It
also includes the Tauri invoke round-trip and native frame-copy, worker-wait,
NDI SDK submit-call, and service timings. Frontend counters show
`sharedTransportSuccesses`, `rawTransportSuccesses`, and
`sharedTransportFallbacks`, so a report can confirm whether shared memory was
used or the raw path took over. The invoke round-trip measures the desktop
bridge call, and the SDK submit timing measures the duration of the SDK send
call; neither measures when a receiver such as vMix displays the frame.
Frontend and native timing summaries come from separate process clocks and are
not end-to-end timestamps. The local JSON report contains timing, counter, and
session data, not lyric content, and is not uploaded by the app. Use a Windows
10/11 machine with vMix to compare receiver cadence, output smoothness, CPU use,
and memory use. A report alone does not establish the receiver's frame rate or
latency.

The controls exist only in the Windows Tauri controller while an NDI feed is
active. Browser users do not get NDI controls or diagnostics. The exporter is
idle unless a Tauri NDI session starts it; browser Broadcast links and browser
lyrics caching keep their existing behavior. Controller-owned NDI diagnostics
are routed by output kind and session, so simultaneous Text and Video feeds
keep separate performance reports.

NDI works only in the Windows app; browser users do not see NDI, and the
current macOS app cannot start an NDI feed. The Windows CI builds bundle the
official NDI 6 Runtime x64 DLL, its license notices, and the EC Lyrics NDI SDK
terms. This runtime is not the full NDI Tools suite; the app does not install
or bundle NDI Tools. NDI® is a registered trademark of Vizrt NDI AB.

The app looks for the bundled DLL first. A development build that was not
packaged with the runtime can use an installed NDI Runtime or the
`NDI_RUNTIME_DIR`, `NDI_RUNTIME_DIR_V5`, or `NDI_RUNTIME_DIR_V6` environment
variable. The NDI Tools suite is optional and separate from EC Lyrics; the
[official NDI Tools page](https://ndi.video/tools/) provides its separate
download.

The desktop app uses `EC_LYRICS_SHARE_ENDPOINT` to configure its Cloudflare
Worker origin in the staged frontend. For a local PowerShell build, set the
endpoint before running Tauri:

```powershell
$env:EC_LYRICS_SHARE_ENDPOINT = "https://your-worker.workers.dev"
Set-Location desktop
npm ci
npm run tauri -- dev
```

Replace the last command with `npm run tauri -- build` for a local bundle. The
value must be the Worker HTTPS origin without a path, query, or credentials.
If it is omitted, optional local asset staging still completes, but the
desktop Broadcast link may not connect. Release builds require the Actions
variable. Deploy the Worker with the exact Tauri origins from
[`signaling-worker/wrangler.toml`](../signaling-worker/wrangler.toml) before
relying on desktop links. Broadcast session and prompt data travel over
encrypted WebRTC, not through Firestore; Firebase remains the account, lyric
library, and permission backend. See the
[Broadcast feature guide](../docs/features/prompt-sharing/README.md) for the
viewer flow and transport details.

### Capturing an output with vMix

For EC Lyrics **NDI feed**, add the named EC Lyrics source in vMix as an NDI
input. This feed sends rendered prompt pixels and does not use Windows
Graphics Capture or include the operating-system cursor. For an **External
display** prompt captured as a desktop window, use vMix's **Local Desktop
Capture** input and select **WindowsGraphicsCapture**. vMix notes that GDI may
not capture browser surfaces, while WindowsGraphicsCapture supports most apps
and browsers ([capture guide](https://www.vmix.com/help29/LocalDesktopCapture.html)).
When using Local Desktop Capture, turn off **Show Cursor** in the vMix input.
vMix 27 added cursor control for WindowsGraphicsCapture
([release notes](https://blog.vmix.com/vmix-27-is-here/)); use vMix 27 or later.

This capture-software guidance applies to External display capture. NDI reads
the controller preview rather than capturing an External display window, but
this does not confirm visual parity or continued output while the controller
window is covered or minimized. Test those behaviors with the Windows app and
vMix.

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
Earlier pre-Broadcast measurements showed a staged frontend size of 18.77 MiB
and a local arm64 macOS `.app` size of 18.11 MiB. They do not measure this
feature's final Windows installer. The Windows review workflow no longer
builds a separate LAN helper; measure the current installer from its successful
review artifact before using a package-size claim.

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

On branch `codex/ndi-shared-buffer`, JavaScript syntax checks passed for 81
files, the focused NDI tests passed (75/75), the full Node suite passed
(335/335), `rustfmt --edition 2021 --check` passed for the changed Rust files,
and `git diff --check` passed. These checks cover controller-owned sessions,
semantic Text cue updates into Video sync, resuming Text NDI after an optional
prompt closes, and per-kind performance data for simultaneous feeds. The
Windows review build at [workflow run 48972472586](https://github.com/edsclcn/eclyrics/actions/runs/48972472586)
was for an earlier commit and predates controller-preview NDI; its artifact is
not suitable for testing this change. No fresh Windows/vMix performance report
exists. Receiver cadence, visual parity, discovery, CPU use, and memory use are
still unverified for the controller-preview path.

The exporter tests use a fake WebGL2 context to check the packing path and frame
metadata. They do not prove actual GPU output, driver behavior, or smoother
vMix cadence. A live Windows 10/11 test is still required.

Earlier review installers, including the workflow artifact from commit
`b84392d`, predate this shared-buffer implementation and are not evidence for
this branch. Install the [current Windows review artifact](https://github.com/edsclcn/eclyrics/actions/runs/48972472586/artifacts/16615743631)
before testing the new transport. The browser links still need a Brave
two-device check against the configured Worker before they are considered
manually verified for this branch.

Before calling NDI ready, test a new Windows 10/11 review build, ideally on a
machine without NDI Runtime or NDI Tools installed. In the controller's
Broadcast dialog, start Text, Image, and Video NDI feeds with External display
unchecked; confirm all three named sources appear and update in vMix. Test
synchronized Text+Video with both feeds active and confirm Video follows the
current Text cue. While a feed remains active, add External display and confirm
it reflects the same current prompt state. Compare the NDI source with the
controller preview and optional external output, including text/image scrolling
and video motion. Capture a performance report for each mode, then record
receiver cadence and CPU/memory use. Discovery, output smoothness, and visual
parity remain unverified until these Windows checks pass.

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
output, and 1080p30 NDI on Windows 10/11. Full desktop feature parity also
remains unverified. See [Tauri background
throttling](https://v2.tauri.app/reference/config/#backgroundthrottlingpolicy)
and [WebView2 controller visibility](https://learn.microsoft.com/en-us/dotnet/api/microsoft.web.webview2.core.corewebview2controller.isvisible?view=webview2-dotnet-1.0.4191.47).

## Broadcast links and deployment

The feature guide at
[`docs/features/prompt-sharing/README.md`](../docs/features/prompt-sharing/README.md)
covers the Text, Image, and Video viewer experience, two-viewer limit, link
lifecycle, mode-specific content, local development, and Worker setup. The
current flow does not require a separate helper download or a Firestore
`promptShares` collection. Prompt updates and media use the existing Worker
signaling and direct WebRTC connection. The lyric library and account
permissions still use Firebase as before.

The production Worker must accept the exact Tauri origins in
[`signaling-worker/wrangler.toml`](../signaling-worker/wrangler.toml) before
desktop links will connect. This branch changes that configuration, but a
source change alone does not deploy it. The production Worker allowlist has not
yet been deployed, so desktop Broadcast links are not confirmed live. Deploy
the Worker before relying on the desktop link option. Browser links continue
to use the site's existing Worker setup.

The Windows review artifact is a test installer, not a public release. It does
not deploy Hosting, Firestore rules, or the Worker. The Downloads page publishes
the desktop installer only after a draft release has been tested and published;
it does not publish a sharing helper or expose a source-repository link in the
product UI.
