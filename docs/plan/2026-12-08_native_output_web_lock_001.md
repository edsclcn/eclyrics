# Keep native prompt WebViews active when covered

## Scope

Repository/revision: `eclyrics`, branch `codex/desktop-app-migration` (working tree).

Agreed behavior: hold one long-lived, nonblocking Web Lock for each native Text, Image, and Video output window, after the Tauri bridge identifies that output label. Do not acquire locks in the website or the Tauri controller. If `navigator.locks` is missing or rejects, keep the output functioning without the workaround.

Acceptance criteria:

- AC-1: Only native output labels `text-prompter`, `image-prompter`, and `video-prompter` request a lock.
- AC-2: Each native output window requests an exclusive lock named from its output label and a unique per-window suffix. Use a UUID when available and a timestamp/random fallback otherwise, so two windows with the same label do not contend. Keep the request pending for the document lifetime.
- AC-3: Browser pages and the native `main` controller do not request locks.
- AC-4: Missing or failed Web Locks do not interrupt prompt initialization, sync, or playback.
- AC-5: Windows 10/11 covered-window behavior is manually exercised; the workaround is not treated as proof of repaint or 1080p60 until observed.

Assumptions: Native output windows share a Web Locks-capable, secure Tauri origin in WebView2. Tauri documents `backgroundThrottling` as unsupported on Windows/Linux and lists a pending Web Lock as a possible workaround. Do not add a `backgroundThrottling` config setting or a dependency.

Non-goals: Change browser popup behavior, the controller window, lyrics persistence/cache, output sync logic, or native window creation.

## Tasks

### DESK-1: Hold a distinct Web Lock in each native output window

- Implementation capability: developer.
- Owned existing files: `public/js/core/tauri-bridge.js`.
- Expected behavior: after existing Tauri detection and current-window label identification, request a nonblocking exclusive lock only for one of the three output labels. Build the name from the label and a unique per-window suffix: use a UUID when available, with a timestamp/random fallback. This prevents output windows with the same label from contending. Keep the request callback pending for the document lifetime; actual WebView2 lock availability and release on close remain unverified. If Web Locks are unavailable or the request fails, log a concise warning and continue bridge startup.
- Prerequisites: none.
- Acceptance criteria: AC-1 through AC-4.
- Validation: exercise the bridge with mocked browser/Tauri contexts in DESK-2; run the repo JavaScript syntax scan.
- Dependencies/license: no dependency, license, data, or permission changes.
- Compatibility/rollback: browser paths remain unchanged; removing this guarded call restores current behavior.

### DESK-2: Verify lock gating, separation, and fallback

- Implementation capability: test-engineer.
- Proposed new file: `test/tauri-output-web-lock.test.js`.
- Expected behavior under test: browser and controller acquire no locks; each output window requests an exclusive lock with a distinct per-window name, including when two windows use the same label; requesting the lock does not block bridge initialization; unavailable/rejected Web Locks leave the output bridge available.
- Prerequisite: DESK-1.
- Acceptance criteria: AC-1 through AC-4.
- Validation: `npm test`.
- Dependencies/license: no dependency changes.

### DESK-3: Exercise covered outputs on Windows 10/11

- Implementation capability: QA tester on a Windows 10/11 WebView2 build.
- Owned files: none; record results in the task report.
- Expected behavior: Text, Image, and Video output continues responding to controller updates while each output is fully covered by another window. Confirm that the controller and browser output behavior remain unchanged and record any repaint delay/stall; measure 1080p60 separately if available.
- Prerequisites: DESK-1 and DESK-2; a runnable Windows build.
- Acceptance criteria: AC-5.
- Validation: manual Windows 10/11 run with all three output types.
- Dependencies/license: none.
- Rollout: Web Lock is a best-effort workaround; if the Windows run still throttles, revisit native/runtime options rather than expanding this change speculatively.

### DESK-4: Update desktop implementation notes

- Implementation capability: document-writer.
- Owned existing files: `desktop/README.md` and `docs/plan/2026-12-08_native_output_web_lock_001.md`.
- Expected behavior: describe the per-window lock name and fallback, best-effort behavior, and retain the Windows covered-window test as outstanding until DESK-3 passes. Update AC-2 and the DESK-1 implementation notes to require unique per-window suffixes.
- Prerequisite: DESK-1; incorporate DESK-3 results if available.
- Acceptance criteria: AC-5 status is documented accurately.
- Validation: verify the README matches the implemented guard and observed Windows results.
- Dependencies/license: none.

## Delivery and validation

Execution order: DESK-1 → DESK-2 → DESK-3 → DESK-4. Keep this as one implementation PR; do not merge a claim of covered repaint success before DESK-3 has evidence. No application data migration, auth/rule change, release, or deployment is part of this plan.

Checks already observed: Tauri API package `2.13.0` documents Windows/Linux `backgroundThrottling` as unsupported and says a pending Web Lock might suffice. DESK-1 implementation and DESK-2 mocked tests are present. DESK-3 has not been performed; Web Lock availability, release on close, covered repaint, and 1080p60 remain unverified pending a Windows 10/11 run.
