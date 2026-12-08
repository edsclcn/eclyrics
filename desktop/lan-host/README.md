# Windows LAN prompt-sharing helper

`eclyrics-lan-share-host.exe` lets a signed-in website controller share the
current Text, Image, or Video prompt with browser viewers on the controller's
local network. The helper is separate from the Tauri desktop app; Tauri hides
the browser share controls.

The helper supports one active share at a time and at most two simultaneous
viewers. It keeps prompt state, uploaded media, credentials, and share tokens
in process memory. It writes none of them to disk. Revoking the share or
stopping the helper discards that in-memory state. The website's existing
browser lyric caching is unchanged. This transport does not read or write
Firestore session data.

## Download and build

The public release asset is intended to be available at
[`eclyrics-lan-share-host.exe`](https://github.com/edsclcn/eclyrics/releases/latest/download/eclyrics-lan-share-host.exe)
after a public release contains it. That URL is not available until then.

The feature-branch Windows review workflow is configured to build the x64
helper at:

```text
desktop/lan-host/target/x86_64-pc-windows-msvc/release/eclyrics-lan-share-host.exe
```

It uploads the helper as a separate 14-day GitHub Actions artifact named
`ec-lyrics-windows-lan-helper-<run_number>`. The current artifact publication
is [review run 4](https://github.com/edsclcn/eclyrics/actions/runs/48033115254)
on docs-only commit `bc4378c`; product source remains `c3538dc`, used by run 3.
Run 4 uploaded installer artifact `ec-lyrics-windows-review-4` (expires
2026-12-22 at 09:57:49 UTC) and helper artifact
`ec-lyrics-windows-lan-helper-4` (expires at 09:57:50 UTC). The installer
`EC Lyrics_0.1.0_x64-setup.exe` is 12,951,240 bytes (about 12.35 MiB); the
helper archive is 777,589 bytes and the helper executable is 1,896,960 bytes.
Both artifacts were downloaded and inspected but not run on Windows. The CI
run confirms the Windows build and artifact upload; Windows installation and
runtime remain pending.
The release workflow attaches the helper to a draft release; the public
latest-download URL works only after a release containing the asset is
published.

The current Firebase Hosting review preview is
`https://eclyrics--desktop-app-review-9f0egjhg.web.app` and expires on
2026-12-15 at 10:23:57 UTC. It was deployed to the `desktop-app-review`
channel by [workflow run 48039191093](https://github.com/edsclcn/eclyrics/actions/runs/48039191093).
This preview origin is not in the helper's default allowlist. To test sharing
from this preview, start the extracted helper from PowerShell with the
additional exact origin:

```powershell
.\eclyrics-lan-share-host.exe --allow-origin https://eclyrics--desktop-app-review-9f0egjhg.web.app
```

The helper still allows `https://eclyrics.web.app` by default. With no `--bind`
argument it listens on detected RFC1918 IPv4 interfaces at port `8765` and
prints its per-process controller credential. The preview is temporary and is
not the live production site.

To build from source, install Rust and the `x86_64-pc-windows-msvc` target, then
run from the repository root:

```powershell
cargo build --locked --release --target x86_64-pc-windows-msvc --manifest-path desktop/lan-host/Cargo.toml
```

The executable is written to the path shown above.

## Start and connect

On the controller PC, double-click the helper executable. With no arguments,
it detects local RFC1918 IPv4 interfaces, listens on each detected address at
port `8765`, and prints each address with its subnet/netmask. It also prints a
new 256-bit controller credential for this process. The helper never binds to
`0.0.0.0`. Keep the process open while viewers are connected.

In the website, sign in with Google and open the Text, Image, or Video share
dialog. Copy a listed helper address and its one-time credential into the
dialog, then choose **Connect to helper**. Use the address on the subnet shared
with the viewer devices. Create the link after the controller connects; viewers
open the link without Google sign-in. Revoke the link in its prompt dialog or
stop the helper to end sharing. A viewer must press **Connect** to start its
local-network request.

The default allowed controller and viewer origin is
`https://eclyrics.web.app`. Add another exact HTTPS origin with one or more
`--allow-origin` arguments. For local development, HTTP origins are accepted
only for `localhost` or `127.0.0.1`. Example:

```powershell
.\eclyrics-lan-share-host.exe --bind 192.168.1.50:8765 --allow-origin https://lyrics.example
```

`--bind` must name a private IPv4 address assigned to a detected local
interface. It can also select a different port.

## What is shared

- **Text:** validated Text prompt state is sent over WebSocket. The browser
  viewer sanitizes markup before rendering. Semantic changes and paused scroll
  position are shared; continuous scroll animation runs locally in each
  viewer.
- **Image:** the active image and prompt position/playback state are shared.
  Image bytes are transferred as binary chunks and served from helper memory.
- **Video:** lyrics, display settings, and playback time/rate are shared. Built-in
  videos load from the website. Custom video and imported font assets are
  uploaded to helper memory and served to viewers without a persistent cache.

Uploads use 128 KiB chunks. A media asset may be at most 64 MiB and a font at
most 10 MiB. Per-session role ceilings are 128 MiB for media and 20 MiB for
fonts, subject to a combined hard cap of 138 MiB; the role ceilings are not
additive beyond that cap. The helper accepts up to two assets per role during
replacement, then discards stale assets after the new prompt state is
published. An upload idle for more than 30 seconds is abandoned. Media `GET`
and `HEAD` responses support a single byte range, return exact-origin CORS
headers, and set `Cache-Control: no-store` and
`X-Content-Type-Options: nosniff`.

## Network boundary and browser permission

The helper accepts only RFC1918 IPv4 addresses (`10.0.0.0/8`,
`172.16.0.0/12`, and `192.168.0.0/16`). It checks that the controller or viewer
is on the same subnet as the listener and that the request's `Origin` exactly
matches its allowlist. This subnet check does not prove that devices use the
same Wi-Fi SSID; routing may still connect another network. Local network
isolation and firewall rules may block devices that share a subnet.

The viewer page is served from the website over HTTPS. Its WebSocket and media
requests use unencrypted `ws://` and `http://` on the private network. Chrome or
Edge may prompt for Local Network Access permission when the viewer connects.
One browser granted that permission once during the fresh-link Text smoke check
below. Windows Firewall behavior and cross-device use have not been validated
on Windows. If Windows Firewall asks, allow the helper on the **Private**
profile only. Do not configure router port forwarding.

## Verification and deployment status

Current local checks passed: `npm test` (213 passed, 0 failed, 0 skipped),
`node scripts/check-javascript.js` (98 files passed), `cargo fmt --check`,
`cargo check --locked --offline`, and `cargo test --locked --offline` (17/17
passed). These checks do not replace Windows runtime or two-device browser QA.
The focused prompt-sharing controller validation passed 13/13 checks. The new
behavior-driven `test/prompt-sharing-controllers.test.js` covers Image/Video
asset upload and reuse, prompt and playback updates, revoke/recreate, and a
stale-video-upload race.
The current Firebase Hosting preview is
[`https://eclyrics--desktop-app-review-9f0egjhg.web.app`](https://eclyrics--desktop-app-review-9f0egjhg.web.app),
expires 2026-12-15 at 10:23:57 UTC, and was deployed to channel
`desktop-app-review` by [workflow run 48039191093](https://github.com/edsclcn/eclyrics/actions/runs/48039191093)
on commit `93a24d1`. The workflow ran `npm ci && npm run build` (the root build
includes `npm test`) and deployed only Hosting. It did not deploy production
Hosting or Firestore rules. HTTP requests returned 200, and SHA256 checks
matched local files to preview files: Text `viewer.js` (`ec8e7e...`), Image
`image-viewer.js` (`c392a9...`), and Video `video-viewer.js` (`e46cc8...`).
Manual browser hash-switch retesting against this preview remains pending. The
earlier browser check through the helper opened a fresh anonymous Text share
link, received the initial prompt and a subsequent live state update, and
approved Local Network Access once; no Firestore traffic was observed. This does
not validate cross-device or Image/Video QA, Windows runtime, Windows Firewall,
or 1080p60 repaint. Run 4's installer and helper were inspected but not run on
Windows; no Windows 10/11 installation or runtime check has been completed. Do
not treat the public release link as live; it works only after a release
containing the helper is published.

`.github/workflows/firebase-hosting-preview.yml` deploys a seven-day,
Hosting-only preview to `desktop-app-review` when relevant frontend files
change on `codex/desktop-app-migration` (including `public/**`, package files,
Firebase config files, or the workflow). It does not deploy production Hosting
or Firestore rules.

Preview pages continue using the website's existing Firebase project backend
for account and lyric behavior. Live LAN prompt state is carried by the local
helper and does not use Firestore session documents. A previous direct CLI
deployment attempt failed because credentials had expired; the current preview
was subsequently deployed by the GitHub workflow.

The checked-in `firestore.rules` has no `promptShares` match and was deployed
successfully to `eclyrics-e8d68` on 2026-12-08 with
`firebase deploy --only firestore:rules --project eclyrics-e8d68 --non-interactive`.
The Firestore rules successfully deployed on 2026-12-08 remain unchanged. The
latest workflow deployed only a Hosting preview and made no production Hosting
or Firestore rules deployment. The LAN sharing flow does not read or write
Firestore session data, so the rules deploy does not carry live prompt traffic. Emulator-only
Firebase wiring has been removed; the website uses its existing Firebase
project configuration for account and lyric behavior.
