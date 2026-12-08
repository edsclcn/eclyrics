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
`ec-lyrics-windows-lan-helper-<run_number>`. The Windows CI build and artifact
remain unverified, so there is no verified review artifact available from this
branch. The release workflow attaches the helper to a draft release; a public
latest-download URL works only after a release containing the asset is
published.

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
That browser permission behavior and Windows Firewall behavior have not been
validated on Windows. If Windows Firewall asks, allow the helper on the
**Private** profile only. Do not configure router port forwarding.

## Verification and deployment status

Current local checks passed: `npm test` (195 passed, 0 failed, 0 skipped),
`node scripts/check-javascript.js` (61 files passed), `cargo fmt --check`,
`cargo check --locked --offline`, and `cargo test --locked --offline` (17/17
passed). These checks do not replace Windows runtime or two-device browser QA.
The browser integration and helper are in the feature branch; Firebase
Hosting has not been deployed. The Windows installer and helper builds remain
unverified. No Windows 10/11 runtime or two-device browser QA has been
completed. Do not treat the public release link as live or claim Windows
sharing works until those checks and a release containing the helper are
complete.

The checked-in `firestore.rules` matches `HEAD` and contains no `promptShares`
rules. Production still has the previously deployed `promptShares` rules; a
new deployment did not occur because Firebase CLI credentials are expired.
Reauthenticate with `firebase login --reauth` before deploying rules. This LAN
sharing flow does not use Firestore session data. Emulator-only Firebase
wiring has been removed; the website uses its existing Firebase project
configuration for account and lyric behavior.
