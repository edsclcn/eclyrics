# Windows NDI shared-frame transport

## Goal

Reduce NDI latency by removing the multi-megabyte UYVY payload from the Windows
Tauri invoke path. Keep the current prompt DOM renderer, UYVY 4:2:2 output,
1920×1080 resolution, 30 fps target, and raw-frame fallback. Browser Broadcast
and external display behavior remain unchanged.

The supplied baseline report showed a 65.4 ms median JavaScript-to-Rust invoke
round trip against about 1.2 ms average native service time. It reported 114
accepted of 219 rendered frames. Those figures describe the pre-change build;
they do not predict the result of this implementation.

## Implemented on `codex/ndi-shared-buffer`

- Windows creates one 4,147,200-byte WebView2 shared buffer per active feed.
  It contains one UYVY frame slot.
- The controller creates the buffer before it sends `ndi-start` to the selected
  Text, Image, or Video prompt window. The prompt receives a writable view and
  copies its packed UYVY frame into the slot.
- Each frame still uses a Tauri invoke, `ndi_push_shared_frame`, but the invoke
  carries only the kind, session, sequence, slot, dimensions, and format. Rust
  validates the caller/window and metadata, then copies the bytes into
  native-owned storage before sending to NDI.
- The exporter keeps one bridge callback in flight and retains only its newest
  pending rendered frame. This prevents the next shared-slot write until the
  current native request has consumed it; rendered frames are not accumulated
  in an unbounded queue.
- The path still copies pixels from JavaScript into shared memory and from
  shared memory into native-owned memory. It is not zero-copy.
- If shared-buffer setup or a shared frame transfer fails, the prompt falls
  back to the existing raw `ndi_push_frame` transfer. RGBA remains the fallback
  when WebGL2 cannot initialize.
- Performance reports now include `sharedTransportSuccesses`,
  `rawTransportSuccesses`, and `sharedTransportFallbacks` to show which path
  was used.

Relevant implementation:

- `desktop/src/ndi_shared_buffer.rs`
- `desktop/src/ndi_capture.rs`
- `public/js/core/tauri-bridge.js`
- `public/js/core/ndi-frame-exporter.js`
- Text, Image, and Video prompt handlers under `public/js/features/`

## Checks completed

- Focused bridge tests: 15/15 passed.
- Focused exporter tests: 27/27 passed, including newest-frame coalescing and
  transport counters.
- Changed JavaScript syntax checks and `git diff --check` passed through the
  bundled Node runner.
- Local host and Windows-target Cargo checks did not complete because the
  machine ran out of disk space. The Windows-specific COM code is compile-
  verified by the successful Windows review build.
- Windows review build and installer packaging passed in [workflow run 48972472586](https://github.com/edsclcn/eclyrics/actions/runs/48972472586)
  for commit `2e1687792037722a2e663d8f38b3f27717040725`. The
  `ec-lyrics-windows-review-33` artifact expires on December 26, 2026.
- No Windows/vMix runtime test or fresh performance report has been completed.
  Smoothness and latency improvement are not yet measured.

## Next validation gates

1. Install the [Windows review artifact](https://github.com/edsclcn/eclyrics/actions/runs/48972472586/artifacts/16615743631)
   on Windows 10/11. Test Text, Image,
   and Video NDI feeds in vMix, including text/image scrolling and video motion.
2. Capture a fresh report for each mode. Confirm shared transport successes
   increase and fallback counts stay at zero, then compare invoke round trip,
   accepted/replaced frames, receiver cadence, latency, CPU, and memory against
   the same-machine baseline.
3. Keep the change off `main` and out of a release until the live vMix checks
   pass.

The selected prompt window remains required in this implementation. The
controller checks that it is open, and the exporter reads its DOM. Running NDI
without a visible prompt is possible as a separate renderer change, but that
would need state synchronization plus Windows repaint, background-throttling,
and visual-parity checks of its own.
