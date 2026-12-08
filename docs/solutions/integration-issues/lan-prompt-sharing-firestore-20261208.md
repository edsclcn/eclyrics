---
module: Browser LAN Prompt Sharing
date: "2026-12-08"
problem_type: integration_issue
component: browser prompt-sharing transport
symptoms:
  - Live prompt sharing should avoid recurring Firestore session reads and writes.
  - Viewers should see the controller's current prompt on the same local network without Google sign-in.
root_cause: A Firestore-backed live-session relay adds database traffic for prompt updates and viewer synchronization, while the selected scope only requires same-subnet access.
resolution_type: code_fix
severity: medium
related_components:
  - desktop/lan-host/src/main.rs
  - public/js/features/prompt-sharing/session.js
  - docs/features/prompt-sharing/README.md
tags:
  - browser-sharing
  - firestore
  - lan
  - desktop
environment:
  branch: codex/desktop-app-migration
  firebase_project: eclyrics-e8d68
  hosting_preview: https://eclyrics--codex-desktop-review-epwbuwzn.web.app
  hosting_preview_expires: "2026-12-22"
verification: "Latest local suite passed 210/210 and JavaScript syntax checks passed 97 files. A fresh anonymous Text share and live state update passed via the LAN helper after one-time Local Network Access approval, with no Firestore traffic observed. The temporary preview still serves pre-hashchange code; redeploy is pending because Firebase CLI credentials expired and reauth is waiting for Google password entry in Brave. Windows runtime, cross-device Windows QA, Image/Video browser sharing, live desktop OAuth/updater, and covered 1080p60 repaint remain unverified; hash-switch behavior needs retest after redeploy."
---

# Troubleshooting: keep browser prompt sharing off Firestore

## Problem and environment

The user wanted Text, Image, and Video prompt links to stay active until revoked,
support up to two viewers, and work between devices on the same Wi-Fi. Viewers
should not need Google sign-in. The user was concerned that a live Firestore
session would add read and write costs. Firebase remains the lyric-library and
account backend; this record covers only the live sharing path.

The implementation is in the `codex/desktop-app-migration` branch. A temporary
Hosting preview is available at
[`https://eclyrics--codex-desktop-review-epwbuwzn.web.app`](https://eclyrics--codex-desktop-review-epwbuwzn.web.app)
through 2026-12-22, but it still serves the earlier build from before the
viewer hash-change fix. A redeploy was attempted, but Firebase CLI credentials
expired. `firebase login --reauth` is waiting for Google password entry in
Brave, so the preview redeploy is pending. Production Hosting remains on the
2026-11-22 release.

## Symptoms

- Each prompt update would otherwise need to be stored and read through a cloud
  session path even when the controller and viewers are on the same local
  network.
- Viewers need to receive the current state and subsequent changes without an
  authenticated Firebase account.

## Investigation and unsuccessful attempts

A previous design used Firestore `promptShares` rules. No Firestore usage-cost
measurement was recorded. The user selected a same-local-network transport to
avoid routing live prompt state and media through Firestore.

## Resolution

Run the Rust helper on the controller PC. It accepts connections only on
detected RFC1918 IPv4 interfaces, checks that peers use the listener's subnet,
and validates the exact request origin. Each helper process supports one active
share and at most two viewers. It keeps the controller credential, share token,
prompt state, and uploaded media in process memory; revocation or process exit
discards that state.

The website controller still uses the existing Google sign-in. Share viewers
load browser-only Text, Image, or Video pages without initializing Firebase.
The share path does not read or write Firestore session documents. Existing
browser lyric caching and Firebase lyric/account behavior remain separate.

The checked-in `firestore.rules` contains no `promptShares` match. The current
rules were deployed successfully to `eclyrics-e8d68` on 2026-12-08 with:

```sh
firebase deploy --only firestore:rules --project eclyrics-e8d68 --non-interactive
```

This rules deployment does not route or store live prompt data. No Firestore
emulator is needed to validate this transport.

## Cause and explanation

The helper acts as the short-lived relay for devices on the controller's
subnet. It must remain running and reachable for viewers to receive updates;
there is no cloud relay. A subnet check does not prove that devices use the same
Wi-Fi SSID. The helper's WebSocket and media endpoints use unencrypted `ws://`
and `http://` on the private network, so use it on a trusted LAN and do not
configure router port forwarding.

## Verification and limits

The latest local checks passed `npm test` (210 passed, 0 failed, 0 skipped),
`node scripts/check-javascript.js` (97 files passed), `cargo fmt --check`,
`cargo check --locked --offline`, and `cargo test --locked --offline` (17/17).
A manual browser check through the helper opened a fresh anonymous Text share
link, received the initial prompt and a subsequent live state update, and
granted Local Network Access once. No Firestore traffic was observed for that
share. A separate manual hash-switch result came from the older preview build
and needs retesting after the fixed viewer code is redeployed. The Firestore
rules successfully deployed on 2026-12-08 remain unchanged; the expired CLI
credentials do not roll back that deployment.

These checks do not validate Windows 10/11 installation/runtime, Windows
Firewall behavior, cross-device Windows operation, Image/Video browser
sharing, live desktop OAuth/admin permissions, updater behavior, or covered
1080p60 repaint. The successful Text smoke check is scoped to the tested
browser/helper session; do not extend it to those untested cases.

## Prevention

Keep persistent lyric storage and live prompt transport separate. When changing
the sharing path, verify that the unauthenticated viewer does not load Firebase
or persistent storage and that helper revocation/process exit discards its
state. Test on two actual devices on the intended private network before
claiming LAN sharing works.

## Related issues

- [Browser LAN Prompt Sharing](../../features/prompt-sharing/README.md)
- [Windows LAN helper guide](../../../desktop/lan-host/README.md)
- [Desktop and LAN prompt sharing plan](../../plan/2026-12-08_desktop_and_lan_prompt_sharing_001.md)
