---
name: browser-lan-prompt-sharing
description: Browser-only LAN sharing for Text, Image, and Video prompts through a local Windows helper.
---

# Browser LAN Prompt Sharing

## Scope and status

The website can share Text, Image, and Video prompts with browser viewers on the
controller's local network. The controller must use the existing Google sign-in;
viewers do not sign in. The Tauri desktop app removes the share controls. The
controller PC must run the separate Windows helper process while the link is
active.

The feature is implemented in the current branch, but it has not been deployed
to Firebase Hosting. The Windows helper build, Windows 10/11 runtime, browser
Local Network Access prompts, Windows Firewall behavior, and two-device browser
flow remain unverified. See **Verification status** for local check results and
the completed code-level checks.

## How a share works

1. The controller signs in to the website and starts `eclyrics-lan-share-host`
   on the same PC. The helper prints a private IPv4 address, its subnet, and a
   per-process 256-bit controller credential.
2. In the Text, Image, or Video share dialog, the controller enters one helper
   address and the credential, then chooses **Connect to helper**.
3. The controller creates the share and copies its page URL. The URL fragment
   carries a random share token and the helper's `ws://` address. The website
   does not store the session or route it through Firebase.
4. The viewer opens the corresponding share page and presses **Connect**. The
   browser asks for Local Network Access permission if required by that browser
   and platform.
5. The helper sends the current state to each viewer and relays later updates.
   The controller can revoke the share; stopping the helper also closes it.

Each helper supports one active share at a time and at most two connected
viewers. A single active share can be Text, Image, or Video. To change prompt
type, revoke the current link first. The controller must remain online with the
helper running; this is not an internet-relay service.

## Text prompt

The Text controller publishes the validated prompt HTML, current block, output
style, speed, play state, and paused scroll position. The Text viewer sanitizes
markup before rendering. Semantic state updates are shared. Continuous scrolling
runs locally in each viewer rather than sending a frame-by-frame stream.

Text prompt state is capped at 128 KiB by the helper. Invalid fields, stale or
revoked tokens, and a third concurrent viewer are rejected.

## Image prompt

The Image controller sends the active image and its index, scroll position,
speed, play state, and revision. When the active image changes, the viewer
loads the new asset from the helper. The viewer renders only the prompt; it
does not receive the controller's lineup editor or tabs. Supported share MIME
types are AVIF, BMP, GIF, JPEG, PNG, and WebP. Each image is limited to 64 MiB.
Other image types and oversized files remain available to the local prompter
but cannot be shared through this path.

## Video prompt

The Video controller sends lyric text, display settings, a playback time anchor,
the time it was sent, play state, and playback rate. The viewer uses that anchor
to synchronize playback and may require a user gesture to start media because
of browser autoplay rules.

Built-in videos are referenced by the website asset ID and version. A custom
video is uploaded to the helper. A custom imported font is uploaded separately;
the viewer registers it while needed and releases the previous imported font
when the prompt changes. Custom video assets are limited to 64 MiB and custom
fonts to 10 MiB. Supported video MIME types include MP4, Ogg, QuickTime, and
WebM; the browser may still be unable to decode a particular file.

## Network and transport

With no arguments, the helper listens on detected RFC1918 IPv4 interfaces at
port `8765`. It never binds to `0.0.0.0`. It checks that every controller and
viewer connection comes from the same subnet as the listener and that the
request `Origin` exactly matches its allowlist. The default origin is
`https://eclyrics.web.app`; additional exact HTTPS origins can be passed with
`--allow-origin`. Local HTTP origins are accepted for `localhost` and
`127.0.0.1` development.

This is a subnet boundary, not an SSID check. It cannot prove two devices are
on the same Wi-Fi network, and routing may make the same subnet reachable over
another link. Windows Firewall and network isolation can also prevent
communication. If Windows Firewall asks, allow the helper on the **Private**
profile only. Do not configure router port forwarding.

Prompt state uses a WebSocket. Binary media uploads use 128 KiB chunks with
sequence numbers. A media asset is limited to 64 MiB and a font to 10 MiB. Per
session, the role ceilings are 128 MiB for media and 20 MiB for fonts, subject
to a combined hard cap of 138 MiB; the per-role ceilings are not additive past
that cap. The helper allows no more than two assets per role during
replacement. An upload idle for more than 30 seconds is abandoned. Once the
controller publishes a state referencing the new asset, stale assets are
removed. Revocation and process exit clear the session and assets.

The website pages are HTTPS, while the private helper uses `ws://` for WebSocket
and `http://` for media. Media routes require the share token, an allowed
same-subnet peer, and the exact allowed `Origin`. They allow `GET`, `HEAD`, and
`OPTIONS`; range requests are limited to one byte range. Responses include
exact-origin CORS headers, `Cache-Control: no-store`, and
`X-Content-Type-Options: nosniff`. The viewer requests media with `cache:
no-store`; it does not use Firebase or persistent browser storage.

## Data and Firebase

The helper holds credentials, share tokens, current prompt state, and uploaded
custom media only in process memory. The share viewers do not sign in to
Firebase and do not load the Firebase client. This share path makes no Firestore
session reads or writes and adds no persistent prompt/media cache. Existing
browser lyric caching is unchanged. The signed-in website continues using
Firebase for the lyric library and account permissions. Emulator-only Firebase
wiring has been removed; the website is back on its existing Firebase project
configuration.

The checked-in `firestore.rules` matches `HEAD` and contains no `promptShares`
rules. Production still has the `promptShares` rules deployed to project
`eclyrics-e8d68` on 2026-12-08 during an earlier design. The latest rules
deployment attempt failed before any change because the Firebase CLI
credentials are expired; reauthenticate with `firebase login --reauth` before
deploying. Those production rules are not used by the LAN implementation. No
Firebase Hosting or Auth deployment has been made for the current branch.

## Helper distribution

The [Windows review workflow run](https://github.com/edsclcn/eclyrics/actions/runs/48015032360)
successfully built and uploaded the helper executable as a separate GitHub
Actions artifact with 14-day retention; the artifact expires on 2026-12-22 UTC.
This confirms compilation and upload only. The helper has not been run on
Windows or tested across two devices. A future public release
may include
[`eclyrics-lan-share-host.exe`](https://github.com/edsclcn/eclyrics/releases/latest/download/eclyrics-lan-share-host.exe);
that asset URL will work only after a public release containing the helper is
published. See [`desktop/lan-host/README.md`](../../../desktop/lan-host/README.md)
for manual startup, build, and firewall steps.

## Implementation references

- `public/modules/text-lyrics.html` — Text sharing dialog.
- `public/modules/image-lyrics.html` — Image sharing dialog.
- `public/modules/video-lyrics.html` — Video sharing dialog.
- `public/js/features/prompt-sharing/session.js` — Controller WebSocket,
  helper authentication, tokenized URL, binary upload, and revoke flow.
- `public/js/features/prompt-sharing/viewer.js` — Text state validation and
  sanitized rendering.
- `public/js/features/prompt-sharing/image-viewer.js` — Image state, media
  fetch, and output animation.
- `public/js/features/prompt-sharing/video-viewer.js` — Video state validation,
  custom media/font loading, and playback synchronization.
- `public/js/features/image-lyrics/index.js` — Image state and upload
  publishing.
- `public/js/features/video-lyrics/output.js` — Video state, playback, and
  custom media/font publishing.
- `desktop/lan-host/src/main.rs` — Session, limits, subnet/origin validation,
  media transfer, and media HTTP routes.
- `.github/workflows/desktop-review.yml` — Windows review build artifacts.

## Verification status

Current local checks passed: `npm test` (195 passed, 0 failed, 0 skipped),
`node scripts/check-javascript.js` (61 files passed), `cargo fmt --check`,
`cargo check --locked --offline`, and `cargo test --locked --offline` (17/17
passed). The Windows CI installer and helper builds completed and their
artifacts were uploaded. No Windows 10/11 install/runtime check or two-device
browser QA is available. In particular,
verify controller connect/create/update/revoke, two concurrent viewers and
third-viewer rejection, Image changes, Video seeking/rate changes, custom
media/fonts, disconnect behavior, browser local-network permission, and
absence of Firebase/persistent storage in the viewer path. No emulator is
needed to validate this LAN transport because it does not use Firestore session
documents.
