# Broadcast flow and NDI smoothness

## Branch/base

Implement from the latest NDI worktree at `codex/fix-ndi-rendering` commit `3e8af9b` (the current `codex/broadcast-output-center` checkout is stale/diverged for NDI). Create the new feature branch from that head after confirming it is current with `origin/main`.

## Goal

Simplify output setup across Text, Image, and Video Lyrics while keeping preview and every selected output on the same live prompt. Improve Windows NDI output for 1920×1080 at 30p with low latency and fewer visible frame drops. Keep browser output choices to External display and Broadcast link; offer NDI only in the Windows desktop app.

## Assumptions and constraints

- Preview remains available whether or not an external prompt window is open.
- Any output can be added after another output has started; it must immediately receive the current prompt state and then remain synchronized.
- Do not introduce new runtime dependencies unless profiling proves one is needed. The target already has asynchronous NDI send and a native Windows capture path.
- “Remove this design” is interpreted narrowly as removing the specific blue outlined, oversized rounded panel treatment shown in the first attached crop wherever that same treatment appears. Do not remove the app’s general blue brand color or unrelated focus indicators.
- NDI smoothness must be measured on Windows with a real NDI receiver such as vMix. Metadata advertising 30p alone is not sufficient; frame production and delivery must be paced and stale frames must not queue.

## T1 — NDI 1080p30 delivery and profiling

- **Files:** `desktop/src/ndi_capture.rs`, `test/broadcast-ndi-runtime.test.js` (and focused Rust unit tests in `desktop/src/ndi_capture.rs` if practical).
- **Behavior:** Advertise 1920×1080 at 30/1. Pace submissions to a maximum of 30 fps while consuming the newest captured frame; drop superseded frames instead of accumulating latency. Preserve the async NDI send API and its buffer lifetime guarantees from `3e8af9b`. Reuse existing capture/staging resources and avoid extra per-frame allocations or copies. Ensure the prompt capture/output geometry is 1920×1080 and report the actual output size.
- **Dependencies:** None expected.
- **Validation:** Unit checks assert 30/1 metadata and explicit pacing/latest-frame behavior. Build the Windows Tauri target. On Windows, measure frame cadence and controller-to-vMix visible delay at 1080p30 for scrolling Text, moving Image prompt, and Video. Report separately when capture, GPU, or receiver cadence prevents a smooth 30p result; do not claim hardware results from static tests.

## T2 — One output-selection flow for all lyric modes

- **Files:** `public/modules/text-lyrics.html`, `public/modules/image-lyrics.html`, `public/modules/video-lyrics.html`, `public/js/features/prompt-sharing/session.js`, `public/js/features/image-lyrics/index.js`, `public/js/features/video-lyrics/output.js`, `public/js/core/app-bootstrap.js`, `public/assets/css/index.css`; add one small shared output-flow module only if existing mode controllers cannot share the chooser without duplicating live state.
- **Behavior:** Replace direct “Send to prompter” actions with one consistently named **Broadcast** action. The chooser offers supported destinations: Web = External display and/or Broadcast link; Windows desktop = External display, NDI, and/or Broadcast link. Any combination can be started. Existing outputs remain active and are shown as active when the chooser reopens. A newly enabled output immediately receives the active Text/Image/Video prompt state and stays synchronized. With no external display selected, preview continues and NDI/link can run alone. Adding an external display later opens it on the current prompt; adding NDI/link after an external display starts begins at that same prompt. Text+Video Sync remains one synchronized output experience. Stopping/revoking one destination does not stop others; closing the chooser does not stop outputs.
- **Dependencies:** T1 and the current prompt-link controller contracts. Do not create a second competing prompt-state store; reuse each lyric mode’s authoritative state.
- **Validation:** Tests cover all three lyric modes, web vs Tauri capability gating, every output combination, adding External display after NDI/link and vice versa, preview-only operation, reopening with active outputs, and Text+Video Sync parity. Assert a late-added destination begins with current lyric/media, scroll/play state, and theme rather than the initial/stale prompt.

## T3 — Remove long-press send interactions

- **Files:** `public/js/features/editor/index.js`, `public/js/features/image-lyrics/index.js`, `public/modules/text-lyrics.html`, `public/modules/image-lyrics.html`, `public/js/features/editor/workspace-tour.js`, `test/hold-to-send.test.js`, `test/image-hold-to-send.test.js`, `test/image-lyrics.test.js`, and tests that assert hold-to-send help copy.
- **Behavior:** Remove press-and-hold sending and progress-ring/help copy so scrollbar dragging and text selection cannot trigger sending. All sends use the unified Broadcast action.
- **Dependencies:** T2 action/dialog entry point.
- **Validation:** Confirm scrollbar drag, text selection, quick click, and long press do not send/open an output. Confirm explicit Broadcast opens the destination chooser.

## T4 — Remove the specific rounded blue-outline design treatment

- **Files:** First compare the attached crop to rendered selectors; then update only matching markup/styles in the lyric modules and `public/assets/css/index.css`. Add/update a scoped UI contract test only if the matched selector is stable.
- **Behavior:** Replace the pictured decorative outlined rounded panel treatment with existing restrained card/control styling wherever repeated. Keep intentional keyboard focus rings, blue brand color, and unrelated active states.
- **Dependencies:** None.
- **Validation:** Search for remaining instances of the exact radius/outline combination and visually inspect each changed location in light/dark themes and at narrow widths. The screenshot crop does not expose text or the full component, so map it to the actual selector before editing; avoid a broad redesign based only on generic blue styling.

## T5 — Move Desktop app navigation entry

- **Files:** `public/index.html`, `public/js/core/app-bootstrap.js` (or the existing Tauri shell initialization point), `public/assets/css/index.css`, `test/desktop-downloads.test.js`.
- **Behavior:** Put the Desktop app downloads link in the main sidebar after Video Lyrics and immediately before Admin. Keep it on the website and hide it in Tauri, where the app is already installed. Preserve Admin visibility/authorization behavior.
- **Dependencies:** Existing `window.eclyricsTauriBridge.isTauri` detection.
- **Validation:** Assert ordering, browser visibility, Tauri hidden state, and unchanged Admin role gating; smoke-test collapsed/narrow sidebar.

## T6 — Integration test, review, documentation

- **Files:** Add/extend focused tests in `test/`; update the existing broadcast documentation if present, otherwise add a concise section to the relevant guide.
- **Behavior:** Explain the unified output chooser and 1080p30 NDI target without promising unverified latency/cadence.
- **Dependencies:** T1–T5.
- **Validation:** Run `npm test`, `cargo test --manifest-path desktop/Cargo.toml` on a Rust-capable host, build the Windows desktop package in CI, then run the Windows/vMix smoke test. Tech-lead review checks synchronization races, event cleanup, buffer lifetime, capture/memory/copy costs, and dependency/license changes. No package changes are planned, so no new dependency license review is needed unless implementation adds a package.

## Delivery order and acceptance

1. Implement and measure 1080p30 pacing while preserving the async NDI transport.
2. Establish the shared chooser contract, then update Text/Image/Video integrations.
3. Remove hold-to-send and the precisely matched decorative treatment; move the downloads navigation entry.
4. Run automated checks, Windows build, live vMix QA, review, and docs.

Acceptance: NDI advertises and sends 1920×1080 at paced 30p without an unbounded queue; Broadcast is the single user-facing output-selection entry point; all destinations show the current prompt regardless of start order; preview works without an external display; browser does not show NDI; hold/scroll cannot send; browser-only Desktop download navigation sits between Video Lyrics and Admin; the pictured decorative treatment has no remaining repeated instances and keyboard focus stays accessible.
