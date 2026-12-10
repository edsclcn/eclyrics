---
name: broadcast-outputs
description: Send Text, Image, and Video Lyrics to a display, an NDI receiver, or a browser link.
---

# Broadcast outputs

## Scope and sources

The **Broadcast** button is in the preview toolbar for Text, Image, and Video
Lyrics. It opens one output dialog with the same layout in every mode. Browser
users see **External display** and **Broadcast link**. Tauri users also see
**NDI feed**; it is enabled only in the Windows app. The active mode selects
which prompt the output carries.

The dialog and mode-specific handlers live in
[`public/modules/text-lyrics.html`](../../../public/modules/text-lyrics.html),
[`public/modules/image-lyrics.html`](../../../public/modules/image-lyrics.html),
[`public/modules/video-lyrics.html`](../../../public/modules/video-lyrics.html),
[`public/js/features/prompt-sharing/session.js`](../../../public/js/features/prompt-sharing/session.js),
[`public/js/features/image-lyrics/index.js`](../../../public/js/features/image-lyrics/index.js),
and [`public/js/features/video-lyrics/output.js`](../../../public/js/features/video-lyrics/output.js).
Tauri window operations are in
[`public/js/core/tauri-bridge.js`](../../../public/js/core/tauri-bridge.js).

## Send a prompt to another screen

1. Open Text, Image, or Video Lyrics and prepare the content you want to show.
2. Select **Broadcast** in the preview toolbar.
3. Under **External display**, select a monitor in the desktop app if needed,
   then select **Open prompt**. In a browser, this opens the prompt in a
   separate browser window. In Tauri, EC Lyrics opens its native prompt window
   and can move it to the selected monitor.
4. Keep the prompt window open. Update the current text, image, or video from
   its controller as usual.

The Text, Image, and Video prompts remain separate windows. Video Lyrics keeps
its lyrics and video in the same prompt output.

## Create a browser link

1. Sign in to EC Lyrics in the controller. Select **Broadcast** in Text, Image,
   or Video Lyrics.
2. Under **Broadcast link**, select **Create link**, then **Copy link**.
3. Send the link to viewers. They open it in a browser without signing in or
   installing anything. Each mode has its own link; up to two viewers can
   connect to each link at the same time.
4. Keep the controller open while sharing. Select **Revoke link** in that
   mode's dialog to end that link. Signing out or closing the controller ends
   its active links.

Text links carry the current prompt and scroll state. Image links carry the
current image and presentation state. Shared images support PNG, JPEG, WebP,
GIF, BMP, and AVIF, up to 64 MiB each. Video links carry lyrics, display
settings, playback state, and timing together. Custom video supports MP4, Ogg,
QuickTime, and WebM up to 64 MiB; custom fonts can be up to 10 MiB. Custom
images, videos, and fonts are sent directly to viewers during the session.

The controller must be signed in and have the normal EC Lyrics permissions.
Viewers do not need Google sign-in. The link opens an EC Lyrics viewer page; the
product UI does not expose the source repository URL.

## Data flow and access

The existing Cloudflare Signaling Worker checks the controller's Firebase ID
token, admits viewers, and handles revocation and connection setup. Prompt
updates and custom media then travel between browsers over encrypted WebRTC
data channels. The Worker keeps room metadata for connection management; it
does not store the prompt or media. This sharing path uses no Firestore reads
or writes. Firebase remains the account, lyric-library, and permission
service; the website's existing lyric cache is unchanged.

Both ends need internet access to load the site and Worker, and their network
must permit the direct WebRTC connection. The connection has no relay fallback,
so VPNs, firewalls, and some networks can block a link. The controller needs
to stay open for the link to remain live.

The desktop viewer link uses `https://eclyrics.web.app`. Its build needs the
public `EC_LYRICS_SHARE_ENDPOINT` value for the deployed Worker. Worker origin
allowlisting is in [`signaling-worker/wrangler.toml`](../../../signaling-worker/wrangler.toml);
the Tauri origins are exact entries, not wildcard origins. The production
Worker allowlist has not yet been deployed for this branch, so desktop links
are not confirmed live. Deploy the Worker configuration before relying on
desktop links. Browser links continue to use the browser's current site origin.

## Windows NDI feed

NDI is available in the Windows 10/11 Tauri app. Open the Text, Image, or Video
prompt first, then select **Broadcast**, enter a source name, and choose
**Start NDI feed**. The selected prompt must remain open. Its named source can
then be added as an NDI input in vMix or another NDI receiver. Choose
**Stop NDI feed** to end the source. The dialog reports 1920×1080 after the
first frame is accepted by the native sender.

NDI uses EC Lyrics' existing prompt output as its content and styling source.
[`public/js/core/ndi-frame-exporter.js`](../../../public/js/core/ndi-frame-exporter.js)
renders the current Text, Image, or Video output DOM into 1920×1080 RGBA
pixels. For Video, it draws the active video frame and composites the existing
lyric and dimming layers. The output page sends those pixels to
[`desktop/src/ndi_capture.rs`](../../../desktop/src/ndi_capture.rs) as a raw
binary Tauri IPC body; the frame is not base64-encoded or serialized as JSON.
The native command validates the output type, session, dimensions, format, and
frame length before sending it to NDI. A busy sender drops an arriving frame
instead of queuing stale frames. The first successful native send marks the
feed as active.

The frame is configured for 60 fps, but actual cadence, CPU/memory use, and
visual equality with the on-screen prompt have not yet been measured on
Windows. Frames come from the prompt WebView, so continued updates while the
window is covered or minimized also need a Windows 10/11 check. Tauri's
`backgroundThrottling: 'disabled'` option is passed to the output windows, but
Tauri documents this policy as unsupported on Windows; a pending Web Lock is a
workaround attempt, not a guarantee. See the [background paint notes in the
desktop guide](../../../desktop/README.md#validation-status).

For built-in videos hosted at `eclyrics.web.app`, canvas readback requires a
CORS response header. This branch adds `Access-Control-Allow-Origin: *` for
`/assets/videos/**` in [`firebase.json`](../../../firebase.json); include that
Hosting configuration in the Firebase Hosting deployment before testing
built-in Video NDI. The change does not alter video cache headers. A custom or
remote video that does not allow canvas access can fail with a CORS error.

The Browser **Broadcast link** and **External display** paths keep using their
existing renderers and transports. The exporter script is included on the three
prompt pages but starts only when the Tauri controller starts an NDI feed. It
does not change browser sharing or browser cache behavior.

The Windows review and release workflows stage the official NDI 6 Runtime and
bundle its x64 DLL and runtime license notices with the app, along with the EC
Lyrics NDI SDK terms. A user installing the Windows app does not need to
install NDI Runtime separately. The package contains the NDI Runtime component,
not the full NDI Tools suite; NDI Tools are optional and are not a prerequisite
for vMix to receive the EC Lyrics feed. NDI® is a registered trademark of
Vizrt NDI AB.

Development builds may not include the bundled runtime. They can use an NDI
Runtime installed on the development machine or `NDI_RUNTIME_DIR`,
`NDI_RUNTIME_DIR_V5`, or `NDI_RUNTIME_DIR_V6`. Browser and macOS builds do not
include or support NDI. The full NDI Tools suite is a separate optional
download from the [official NDI Tools page](https://ndi.video/tools/).

Earlier Windows review and draft-release installers were built before the
direct-frame NDI implementation. They do not include this change and should
not be used to validate it. This branch passes the focused NDI exporter and
bridge tests (8/8), root `npm test` (293/293), and serial Rust tests (16/16).
Those checks do not compile the Windows-only NDI FFI or prove pixel parity,
WebView repaint while covered, NDI runtime loading, vMix discovery, or 1080p60
performance. A new Windows review build and hands-on vMix check are still
required.

Before calling NDI ready, install the new review build on Windows 10/11,
ideally on a machine without NDI Runtime or NDI Tools installed. Add each of
the three sources in vMix. Check that Text scrolling, Image
scrolling/selection, and Video playback/cues update, including while the
prompt window is covered. Compare the NDI image with the same on-screen prompt
and note frame cadence and resource use. NDI behavior remains unverified until
these Windows checks pass.

## Local checks and setup

Run browser and Worker tests from the repository root and
`signaling-worker/`, respectively:

```sh
npm test
cd signaling-worker
npm run check
```

Run the desktop Rust checks from the `desktop/` directory:

```sh
cargo check --locked
cargo test --locked
```

To run or build a local Tauri app with Broadcast links enabled, configure the
Worker endpoint before starting the Tauri command. The value is an HTTPS origin
only, with no path, query, or credentials. In PowerShell, from the repository
root:

```powershell
$env:EC_LYRICS_SHARE_ENDPOINT = "https://your-worker.workers.dev"
Set-Location desktop
npm ci
npm run tauri -- dev
```

Use `npm run tauri -- build` instead of the final command to build the local
desktop bundle. If the variable is omitted, the optional staging step allows
the app to build but keeps the default prompt-sharing config; desktop links may
not connect. The Windows review and release workflows inject this value from
the GitHub Actions variable `EC_LYRICS_SHARE_ENDPOINT`.

The current code-level checks passed root `npm test` 283/283 on Node 24,
`node scripts/check-javascript.js` across 115 files, the Signaling Worker
check, desktop `cargo check --locked`, desktop `cargo test --locked` 10/10,
and `git diff --check`. Windows review run `48531601326` produced
`ec-lyrics-windows-review-20` (16,678,895 bytes) with the NDI Runtime staged
for bundling. Draft release run `48533520516` refreshed the v0.1.4
`EC-Lyrics-Windows-Setup.exe` (17,005,313 bytes); the release is still a
draft. These builds do not replace a clean Windows/vMix check or a Brave
two-device link check. NDI runtime/vMix behavior remains unverified, and the
production Worker origin allowlist still needs deployment before desktop
Broadcast links are confirmed live.

## Implementation references

- [Prompt-share controller](../../../public/js/features/prompt-sharing/session.js)
  creates/revokes Text links and publishes prompt state.
- [WebRTC transport](../../../public/js/features/prompt-sharing/rtc-transport.js)
  handles direct connections, state updates, and session cleanup.
- [Image Lyrics controller](../../../public/js/features/image-lyrics/index.js)
  and [Video Lyrics controller](../../../public/js/features/video-lyrics/output.js)
  publish their mode-specific content.
- [Signaling Worker](../../../signaling-worker/src/worker.js) routes room and
  connection messages.
- [Desktop Broadcast bridge](../../../public/js/core/tauri-bridge.js) selects
  native output windows, sends raw NDI frame payloads, and starts or stops
  each NDI session.
- [NDI frame exporter](../../../public/js/core/ndi-frame-exporter.js) mirrors
  the existing prompt DOM into RGBA frames for the Windows NDI sender.
