# Windows NDI shared-frame transport

## Goal

Reduce NDI latency by removing the multi-megabyte UYVY payload from the Windows
Tauri invoke path, and let NDI run directly from the existing controller
preview without opening a separate external prompt window. Reuse each mode's
current preview renderer, UYVY 4:2:2 output, 1920×1080 resolution, 30 fps
target, and raw-frame fallback. External display stays optional. Browser
Broadcast behavior remains unchanged.

The supplied baseline report showed a 65.4 ms median JavaScript-to-Rust invoke
round trip against about 1.2 ms average native service time. It reported 114
accepted of 219 rendered frames. Those figures describe the pre-change build;
they do not predict the result of this implementation.

## Implemented on `codex/ndi-shared-buffer`

- Windows creates one 4,147,200-byte WebView2 shared buffer per active feed.
  It contains one UYVY frame slot and is exposed to the main controller WebView.
- Text, Image, and Video NDI sessions are controller-owned. They export frames
  from the currently rendered controller preview and do not send `ndi-start`
  to a prompt window. The Text preview supplies the text stage, Image supplies
  the image preview stage, and Video supplies the Video stage renderer.
- External display can be opened independently while the NDI feed is active.
  Text+Video sync keeps two NDI sessions, one for each preview; controller
  semantic lyric-position events keep Video following Text without a Text
  prompt window.
- Each frame still uses a Tauri invoke, `ndi_push_shared_frame`, but the invoke
  carries only the kind, session, source, sequence, slot, dimensions, and
  format. Rust validates the main controller WebView, session and metadata,
  then copies the bytes into native-owned storage before sending to NDI.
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
  was used. Profiling and frontend counters route by feed kind and session so
  simultaneous Text and Video NDI reports remain separate.

Relevant implementation:

- `desktop/src/ndi_shared_buffer.rs`
- `desktop/src/ndi_capture.rs`
- `public/js/core/tauri-bridge.js`
- `public/js/core/ndi-frame-exporter.js`
- Text, Image, and Video prompt handlers under `public/js/features/`

## Checks completed

- JavaScript syntax checks passed for 81 files using Node 24.
- Focused tests passed: 75/75 across Video Lyrics, Text+Video sync, the NDI
  frame bridge, and frame exporter.
- The full Node test suite passed: 335/335. Coverage includes prompt-free
  controller-owned sessions, Video following Text cue positions, Text NDI
  resuming after an optional prompt closes, and per-kind profiling isolation.
- `rustfmt --edition 2021 --check` passed for the changed Rust files, and
  `git diff --check` passed.
- The successful Windows review build in [workflow run 48972472586](https://github.com/edsclcn/eclyrics/actions/runs/48972472586)
  is from an earlier commit and predates controller-preview NDI. A new Windows
  review build is required to test this implementation.
- Windows/vMix runtime behavior is still unverified. NDI discovery, cadence,
  latency, smoothness, visual parity, covered/minimized controller behavior,
  CPU use, and memory use have not been measured.

## Next validation gates

1. Build the current branch with the Windows review workflow and install that
   artifact on Windows 10/11, ideally without NDI Runtime or NDI Tools
   installed.
2. In the controller, start Text, Image, and Video NDI feeds with External
   display unchecked. Confirm each named source appears and updates in vMix.
   For synchronized Text+Video, start both feeds and verify Video follows the
   current Text lyric cue.
3. While NDI is running, add External display and compare its current output
   with the controller preview and NDI feed. Check text/image scrolling, video
   motion, cue updates, and behavior while the controller is covered or
   minimized.
4. Capture a fresh report for each feed. Confirm shared transport successes
   increase and fallback counts stay at zero where supported, then compare
   invoke round trip, accepted/replaced frames, receiver cadence, latency, CPU,
   and memory against the same-machine baseline.
5. Keep the change off `main` and out of a release until these live vMix checks
   pass.
