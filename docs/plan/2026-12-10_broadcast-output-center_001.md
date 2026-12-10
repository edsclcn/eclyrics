# Broadcast output center and NDI feed

## Scope

This work standardizes how Text, Image, and Video Lyrics are sent to an output.
The feature is implemented on branch `codex/broadcast-output-center`; its
user-facing flow is documented in
[`docs/features/prompt-sharing/README.md`](../features/prompt-sharing/README.md).

- **Browser:** Broadcast offers **External display** and **Broadcast link**.
  NDI is not exposed in a regular browser.
- **Tauri desktop:** Broadcast offers **External display**, **Broadcast link**,
  and **NDI feed**. NDI is enabled only in the Windows app.
- **Prompt links:** Text, Image, and Video each have an independent link. Each
  link accepts up to two viewers. Video carries its lyrics and video together.
  The controller signs in with Google; viewers do not.
- **Storage and transport:** Browser lyric caching and Firebase account,
  library, and permission logic are unchanged. Prompt links use the existing
  Cloudflare Signaling Worker and direct WebRTC data channels; no prompt-share
  documents are read or written in Firestore.

## Implementation decisions

### Use one Broadcast entry point

The same Broadcast button and output dialog are present in the Text, Image, and
Video preview toolbars. Existing output windows remain the **External display**
path. A selected desktop monitor is available in Tauri; browser users open the
mode's existing prompt in a separate browser window.

### Use direct native frames for NDI

Do not serialize each frame as base64 or JSON through a Tauri command. A single
1920×1080 BGRA frame is about 8.3 MB; sending 60 frames per second is about
498 MB/s before base64 expansion, JSON, or additional copies. The implementation
captures the selected prompt window using Windows Graphics Capture, reads the
frame through a reusable D3D staging texture in Rust, and synchronously passes
it to the dynamically loaded NDI sender. Frame data does not cross WebView IPC.

This is a transport choice, not a throughput result. The NDI frame is marked
60 fps, but captured dimensions and sustainable rate depend on the actual
window and Windows capture path. No Windows resource or frame-rate measurements
have been recorded.

### Bundle the NDI 6 Runtime on Windows

Windows CI downloads the official NDI 6 Runtime redistributable, checks its
Authenticode signature, installs it on the build runner, and stages the x64
runtime DLL with its license notices. The Windows Tauri bundle includes those
files and `desktop/NDI-SDK-Terms.txt`, so users do not install NDI Runtime
separately. This is the Runtime component only, not the full NDI Tools suite;
NDI Tools remain an optional, separately distributed download. Browser and
macOS builds do not include NDI. Development builds may use an existing system
Runtime or the `NDI_RUNTIME_DIR` environment variables when no bundled copy is
present. The full NDI Tools suite is separate and optional; see the [official
NDI Tools page](https://ndi.video/tools/).

### Configure desktop Broadcast links

Desktop link URLs use `https://eclyrics.web.app`; browser links keep their
current site origin. Builds inject `EC_LYRICS_SHARE_ENDPOINT` into the staged
desktop frontend. The Signaling Worker must allow the exact Tauri origins in
`signaling-worker/wrangler.toml`; a source change does not deploy the Worker.
The endpoint is public configuration, not a secret. The build validates it as
an HTTPS origin with no path, query, or credentials.

## Implementation status

| Work item | Source status | Validation status |
| --- | --- | --- |
| Shared Broadcast entry and browser outputs | Implemented for Text, Image, Video | Browser dialog parity passed in Brave. Text link create/copy, anonymous view, live update, and revoke passed in a separate tab using unsaved temporary text. Image/Video sharing and true second-device checks remain pending. |
| Desktop External display and Broadcast link | Implemented using current output windows and Worker flow | Code tests pass; Windows app link lifecycle check remains pending |
| Desktop endpoint staging and Worker origins | Implemented in the build script, desktop workflows, and `wrangler.toml` | Source tests pass; production Worker allowlist deployment remains pending, so desktop links are not confirmed live |
| Native Windows NDI feed | Implemented in `desktop/src/ndi_capture.rs` with Tauri start/stop commands; Windows workflows stage the NDI 6 Runtime DLL and notices | Review run `48531601326` built `ec-lyrics-windows-review-20` (16,678,895 bytes) with the Runtime staged for bundling. Draft release run `48533520516` refreshed the v0.1.4 installer. NDI/vMix behavior still needs a manual check on a clean Windows machine. |
| Documentation | Updated in the feature guide and `desktop/README.md` | Review links and commands with the final branch state |

## Local checks

The code-level checks reported for this branch passed:

- Root `npm test`: 283/283 on Node 24.
- `node scripts/check-javascript.js`: 115 files checked.
- In `signaling-worker/`, `npm run check`: passed.
- In `desktop/`, `cargo check --locked`: passed on macOS host.
- In `desktop/`, `cargo test --locked`: 10/10.
- `git diff --check`: passed.

Windows review run `48531601326` passed native Windows compilation and
packaging and uploaded `ec-lyrics-windows-review-20` (16,678,895 bytes) with
the NDI 6 Runtime staged for bundling. Draft release run `48533520516`
refreshed the v0.1.4 `EC-Lyrics-Windows-Setup.exe` (17,005,313 bytes); the
release remains a draft and is unpublished. These builds do not verify NDI
runtime loading or vMix behavior on a clean machine. NDI and vMix have not
been manually tested on a clean Windows machine. Production deployment of the
Worker origin allowlist is also pending, so desktop Broadcast links are not
confirmed live. A successful build does not prove Google sign-in, admin
access, or prompt behavior in a live Windows app.

## Open Windows and live checks

The Windows review package has built, but do not describe NDI feed behavior or
covered-window painting as validated until an operator completes these checks
with vMix on a clean Windows 10/11 machine that has neither NDI Runtime nor
NDI Tools installed:

1. Install EC Lyrics only; do not install NDI Runtime or NDI Tools. Open Text,
   Image, and Video prompts and start a named feed for each.
2. Confirm all three feeds are discovered and display the correct prompt in the
   receiver, including Image content and Video background plus synchronized
   lyrics, without a separate Runtime installation.
3. Cover each prompt window with another window and verify that its content
   keeps updating. Separately verify minimize/restore behavior; the app displays
   an instruction not to minimize an active feed.
4. Confirm the cursor is absent from the NDI source.
5. Run a sustained 1080p60 trial where the capture size supports it. Record
   Windows version, actual frame dimensions/rate, average and peak CPU/memory,
   dropped frames, and whether the output stalls.
6. Stop each feed and confirm the source and capture resources are released.

The current capture reports the first frame's actual width and height; it does
not scale or force every source to 1920×1080. The Tauri
`backgroundThrottling: 'disabled'` setting is unsupported by the Windows WebView
runtime, so it is not evidence that covered windows will keep painting. The
user-linked [kstack issue #513](https://github.com/kstackhq/kstack/issues/513)
contains no platform measurement for EC Lyrics. Test the actual app.

## Brave preview QA

The controller used its existing Google sign-in session. In Brave, Text
Broadcast link creation, copy, anonymous viewing in a separate tab, live updates
from unsaved temporary text, and revocation passed. The Text, Image, and Video
browser dialogs also showed the same two choices—**External display** and
**Broadcast link**—with no NDI option.

Image and Video content/link lifecycle have not been tested. The viewer check
used a separate tab on the same computer; a true second-device test has not
been performed. Firestore writes were not checked during this QA, so no
Firestore observation is claimed.

The browser preview check does not deploy the production Worker allowlist for
Tauri origins. That deployment remains pending; desktop Broadcast links are
not confirmed live. After it is deployed, test desktop link creation and
revocation. Also complete the Brave two-device check for Text, Image, and synced
Video, including two simultaneous viewers per link and rejection of a third
viewer. No production Worker deployment or Windows manual run is claimed here.

## Source references

- [`public/modules/`](../../public/modules/) contains the three Broadcast
  dialogs.
- [`public/js/features/prompt-sharing/session.js`](../../public/js/features/prompt-sharing/session.js),
  [`image-lyrics/index.js`](../../public/js/features/image-lyrics/index.js),
  and [`video-lyrics/output.js`](../../public/js/features/video-lyrics/output.js)
  handle mode-specific external display, link, and NDI actions.
- [`desktop/src/ndi_capture.rs`](../../desktop/src/ndi_capture.rs) captures
  Windows prompt frames and sends NDI video frames.
- [`desktop/src/main.rs`](../../desktop/src/main.rs) registers Tauri NDI and
  runtime-link commands.
- [`signaling-worker/wrangler.toml`](../../signaling-worker/wrangler.toml)
  lists the production Worker origins.
- Rhema's [license](https://github.com/openbezal/rhema/blob/main/LICENSE),
  [Broadcast implementation](https://github.com/openbezal/rhema/tree/main/src-tauri/crates/broadcast),
  and [base64 frame command](https://github.com/openbezal/rhema/blob/main/src-tauri/src/commands/broadcast.rs)
  informed the UI and transport comparison.
- NDI docs: [licensing](https://docs.ndi.video/all/developing-with-ndi/advanced-sdk/licensing),
  [software distribution](https://docs.ndi.video/all/developing-with-ndi/sdk/software-distribution),
  [dynamic library loading](https://docs.ndi.video/all/developing-with-ndi/sdk/dynamic-loading-of-ndi-libraries),
  and Windows [cursor capture setting](https://learn.microsoft.com/en-us/uwp/api/windows.graphics.capture.graphicscapturesession.iscursorcaptureenabled).
