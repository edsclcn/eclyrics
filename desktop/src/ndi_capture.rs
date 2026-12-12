//! Native NDI sender fed by frames rendered from the controller preview or a
//! prompt output. The main WebView owns controller-preview feeds; prompt
//! outputs remain supported for the legacy prompt-source path. No desktop-
//! window capture API is used, so window borders and secondary-window capture
//! support do not affect NDI frame generation.

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

#[cfg(windows)]
use crate::ndi_shared_buffer::SharedFrameBuffer;

#[cfg(windows)]
use std::time::Instant;

#[cfg(any(windows, test))]
pub(crate) const FRAME_WIDTH: u32 = 1920;
#[cfg(any(windows, test))]
pub(crate) const FRAME_HEIGHT: u32 = 1080;
#[cfg(any(windows, test))]
const FRAME_RATE: i32 = 30;
#[cfg(any(windows, test))]
const BYTES_PER_PIXEL: usize = 4;
#[cfg(any(windows, test))]
const FRAME_BYTE_LEN: usize = FRAME_WIDTH as usize * FRAME_HEIGHT as usize * BYTES_PER_PIXEL;
#[cfg(any(windows, test))]
pub(crate) const UYVY_FRAME_BYTE_LEN: usize = FRAME_WIDTH as usize * FRAME_HEIGHT as usize * 2;

#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum NdiPixelFormat {
    Rgba,
    Uyvy,
}

#[cfg(any(windows, test))]
impl NdiPixelFormat {
    fn from_header(value: &str) -> Result<Self, String> {
        match value {
            "rgba" => Ok(Self::Rgba),
            "uyvy" => Ok(Self::Uyvy),
            _ => Err("The NDI frame format is invalid.".to_owned()),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Rgba => "rgba",
            Self::Uyvy => "uyvy",
        }
    }

    fn fourcc(self) -> u32 {
        match self {
            Self::Rgba => u32::from_le_bytes(*b"RGBA"),
            Self::Uyvy => u32::from_le_bytes(*b"UYVY"),
        }
    }

    fn line_stride(self) -> i32 {
        FRAME_WIDTH as i32
            * match self {
                Self::Rgba => 4,
                Self::Uyvy => 2,
            }
    }

    fn validate(self, width: u32, height: u32, byte_len: usize) -> Result<(), String> {
        match self {
            Self::Rgba => validate_rgba_frame(width, height, byte_len),
            Self::Uyvy => validate_uyvy_frame(width, height, byte_len),
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum OutputKind {
    Text,
    Image,
    Video,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum NdiFrameSource {
    Controller,
    Prompt,
}

impl NdiFrameSource {
    #[cfg(windows)]
    pub(crate) fn window_label(self, kind: OutputKind) -> &'static str {
        match self {
            Self::Controller => "main",
            Self::Prompt => kind.window_label(),
        }
    }

    #[cfg(windows)]
    fn from_header(value: &str) -> Result<Self, String> {
        match value {
            "controller" => Ok(Self::Controller),
            "prompt" => Ok(Self::Prompt),
            _ => Err("The NDI frame source is invalid.".to_owned()),
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) enum NdiFramePushResult {
    Sent,
    DroppedBusy,
}

impl OutputKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Image => "image",
            Self::Video => "video",
        }
    }

    #[cfg(windows)]
    pub(crate) fn window_label(self) -> &'static str {
        match self {
            Self::Text => "text-prompter",
            Self::Image => "image-prompter",
            Self::Video => "video-prompter",
        }
    }

    #[cfg(any(windows, test))]
    fn from_header(value: &str) -> Result<Self, String> {
        match value {
            "text" => Ok(Self::Text),
            "image" => Ok(Self::Image),
            "video" => Ok(Self::Video),
            _ => Err("The NDI output type is invalid.".to_owned()),
        }
    }

    #[cfg(windows)]
    fn default_source_name(self) -> &'static str {
        match self {
            Self::Text => "EC Lyrics Text",
            Self::Image => "EC Lyrics Image",
            Self::Video => "EC Lyrics Video",
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NdiFrameSize {
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) session_id: String,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NdiDiagnostics {
    pub(crate) outputs: Vec<NdiOutputDiagnostics>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NdiOutputDiagnostics {
    pub(crate) kind: OutputKind,
    pub(crate) session_id: String,
    pub(crate) pixel_format: Option<String>,
    pub(crate) feed_active: bool,
    pub(crate) profile_active: bool,
    pub(crate) profile_completed: bool,
    pub(crate) queue_depth: usize,
    pub(crate) in_flight_frames: usize,
    pub(crate) attempted_frames: u64,
    pub(crate) accepted_frames: u64,
    pub(crate) dropped_busy_frames: u64,
    pub(crate) last_attempted_sequence: Option<u64>,
    pub(crate) last_accepted_sequence: Option<u64>,
    pub(crate) native_service: MetricSummary,
    pub(crate) raw_frame_copy: MetricSummary,
    pub(crate) worker_wait: MetricSummary,
    pub(crate) ndi_sdk_submit: MetricSummary,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MetricSummary {
    pub(crate) samples: usize,
    pub(crate) average_ms: f64,
    pub(crate) p50_ms: f64,
    pub(crate) p95_ms: f64,
    pub(crate) p99_ms: f64,
    pub(crate) max_ms: f64,
}

#[cfg(windows)]
struct NativeFrameTimings {
    worker_wait_ms: Option<f64>,
    ndi_sdk_submit_ms: Option<f64>,
}

#[derive(Default)]
pub struct NdiManager {
    #[cfg(windows)]
    windows: std::sync::Mutex<windows_backend::WindowsNdiManager>,
}

#[tauri::command]
pub(crate) fn ndi_start_output(
    app: AppHandle,
    window: tauri::WebviewWindow,
    manager: State<'_, NdiManager>,
    kind: OutputKind,
    source_name: String,
    frame_source: Option<NdiFrameSource>,
) -> Result<NdiFrameSize, String> {
    if window.label() != "main" {
        return Err("Start NDI from the EC Lyrics control window.".to_owned());
    }

    #[cfg(windows)]
    {
        manager
            .windows
            .lock()
            .map_err(|_| "NDI output is unavailable. Restart EC Lyrics and try again.".to_owned())?
            .start(
                &app,
                kind,
                source_name,
                frame_source.unwrap_or(NdiFrameSource::Prompt),
            )
    }

    #[cfg(not(windows))]
    {
        let _ = (app, manager, kind, source_name, frame_source);
        Err("NDI output is currently available on Windows 10/11 only.".to_owned())
    }
}

/// Create and expose one UYVY frame slot to the trusted output WebView.
#[tauri::command]
pub(crate) fn ndi_create_shared_buffer(
    app: AppHandle,
    window: tauri::WebviewWindow,
    manager: State<'_, NdiManager>,
    kind: OutputKind,
    session_id: String,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Prepare NDI from the EC Lyrics control window.".to_owned());
    }

    #[cfg(windows)]
    {
        let output = manager
            .windows
            .lock()
            .map_err(|_| "NDI output is unavailable. Restart EC Lyrics and try again.".to_owned())?
            .output(kind)?;
        if output.session_id() != session_id {
            return Err("This NDI output has already restarted.".to_owned());
        }
        let frame_source = output.frame_source();
        drop(output);

        let window = app
            .get_webview_window(frame_source.window_label(kind))
            .ok_or_else(|| match frame_source {
                NdiFrameSource::Controller => {
                    "The EC Lyrics controller window is unavailable.".to_owned()
                }
                NdiFrameSource::Prompt => {
                    "Open the prompt window before starting its NDI feed.".to_owned()
                }
            })?;
        let shared_buffer = SharedFrameBuffer::create(&window, kind, frame_source, &session_id)?;
        manager
            .windows
            .lock()
            .map_err(|_| "NDI output is unavailable. Restart EC Lyrics and try again.".to_owned())?
            .attach_shared_buffer(kind, &session_id, std::sync::Arc::new(shared_buffer))
    }

    #[cfg(not(windows))]
    {
        let _ = (app, window, manager, kind, session_id);
        Err("NDI shared buffers are available in the Windows app.".to_owned())
    }
}

#[tauri::command]
pub(crate) fn ndi_get_diagnostics(
    manager: State<'_, NdiManager>,
) -> Result<NdiDiagnostics, String> {
    #[cfg(windows)]
    {
        let windows = manager
            .windows
            .lock()
            .map_err(|_| "NDI performance data is unavailable. Restart EC Lyrics.".to_owned())?;
        Ok(windows.diagnostics())
    }

    #[cfg(not(windows))]
    {
        let _ = manager;
        Ok(NdiDiagnostics::default())
    }
}

#[tauri::command]
pub(crate) fn ndi_set_profiling(
    manager: State<'_, NdiManager>,
    kind: OutputKind,
    session_id: String,
    enabled: bool,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        manager
            .windows
            .lock()
            .map_err(|_| "NDI performance capture is unavailable. Restart EC Lyrics.".to_owned())?
            .set_profiling(kind, &session_id, enabled)
    }

    #[cfg(not(windows))]
    {
        let _ = (manager, kind, session_id, enabled);
        Err("NDI performance capture is available in the Windows app.".to_owned())
    }
}

/// Accept a raw 1920x1080 RGBA or UYVY frame from its authorized EC Lyrics WebView.
/// Metadata travels in request headers to keep the pixel buffer binary.
#[tauri::command]
pub(crate) async fn ndi_push_frame(
    window: tauri::WebviewWindow,
    request: tauri::ipc::Request<'_>,
    manager: State<'_, NdiManager>,
) -> Result<NdiFramePushResult, String> {
    #[cfg(windows)]
    {
        let kind = OutputKind::from_header(request_header(&request, "x-eclyrics-ndi-kind")?)?;
        let frame_source = request_header_optional(&request, "x-eclyrics-ndi-frame-source")?
            .map(NdiFrameSource::from_header)
            .transpose()?
            .unwrap_or(NdiFrameSource::Prompt);
        if window.label() != frame_source.window_label(kind) {
            return Err("NDI frames can only be sent by their selected render window.".to_owned());
        }
        let session_id = request_header(&request, "x-eclyrics-ndi-session")?.to_owned();
        let sequence = request_header_optional(&request, "x-eclyrics-ndi-sequence")?
            .map(parse_sequence)
            .transpose()?;
        let width = parse_dimension(request_header(&request, "x-eclyrics-ndi-width")?)?;
        let height = parse_dimension(request_header(&request, "x-eclyrics-ndi-height")?)?;
        let format =
            NdiPixelFormat::from_header(request_header(&request, "x-eclyrics-ndi-format")?)?;

        let pixels = match request.body() {
            tauri::ipc::InvokeBody::Raw(bytes) => bytes,
            tauri::ipc::InvokeBody::Json(_) => {
                return Err("NDI frames must be sent as raw pixel data.".to_owned());
            }
        };
        format.validate(width, height, pixels.len())?;

        let output = {
            let manager = manager.windows.lock().map_err(|_| {
                "NDI output is unavailable. Restart EC Lyrics and try again.".to_owned()
            })?;
            manager.output(kind)?
        };
        if output.frame_source() != frame_source {
            return Err("This NDI session belongs to a different render window.".to_owned());
        }
        let profile_enabled = output.profiling_enabled();
        let request_received_at = profile_enabled.then(Instant::now);
        let permit = output.try_reserve_frame(&session_id, sequence, profile_enabled)?;
        let Some(permit) = permit else {
            return Ok(NdiFramePushResult::DroppedBusy);
        };
        output.lock_frame_format(&session_id, format)?;

        // The Tauri request owns the raw IPC body. Copy only after reserving the
        // per-output slot, then release the original request buffer before await.
        let copy_started_at = profile_enabled.then(Instant::now);
        let pixels = pixels.to_vec();
        let raw_copy_ms =
            copy_started_at.map(|started_at| started_at.elapsed().as_secs_f64() * 1000.0);
        drop(request);

        let queued_at = profile_enabled.then(Instant::now);
        let send_output = std::sync::Arc::clone(&output);
        let result = tauri::async_runtime::spawn_blocking(move || {
            let _permit = permit;
            let worker_wait_ms =
                queued_at.map(|started_at| started_at.elapsed().as_secs_f64() * 1000.0);
            let ndi_sdk_submit_ms =
                send_output.send_frame(&session_id, pixels, format, profile_enabled)?;
            Ok::<_, String>(NativeFrameTimings {
                worker_wait_ms,
                ndi_sdk_submit_ms,
            })
        })
        .await
        .map_err(|_| "NDI could not send the prompt frame. Try again.".to_owned())?;
        let timings = result?;
        if profile_enabled {
            output.record_accepted(
                sequence,
                raw_copy_ms.unwrap_or_default(),
                timings.worker_wait_ms.unwrap_or_default(),
                timings.ndi_sdk_submit_ms.unwrap_or_default(),
                request_received_at
                    .map(|started_at| started_at.elapsed().as_secs_f64() * 1000.0)
                    .unwrap_or_default(),
            );
        }
        Ok(NdiFramePushResult::Sent)
    }

    #[cfg(not(windows))]
    {
        let _ = (window, request, manager);
        Err("NDI output is currently available on Windows 10/11 only.".to_owned())
    }
}

/// Copy one completed UYVY slot from the session's WebView2 shared memory.
#[tauri::command]
pub(crate) async fn ndi_push_shared_frame(
    window: tauri::WebviewWindow,
    manager: State<'_, NdiManager>,
    kind: OutputKind,
    session_id: String,
    frame_source: Option<NdiFrameSource>,
    sequence: Option<u64>,
    slot: usize,
    width: u32,
    height: u32,
    format: String,
) -> Result<NdiFramePushResult, String> {
    #[cfg(windows)]
    {
        let frame_source = frame_source.unwrap_or(NdiFrameSource::Prompt);
        if window.label() != frame_source.window_label(kind) {
            return Err("NDI frames can only be sent by their selected render window.".to_owned());
        }
        let format = NdiPixelFormat::from_header(&format)?;
        if format != NdiPixelFormat::Uyvy {
            return Err("The NDI shared buffer only accepts UYVY frames.".to_owned());
        }
        format.validate(width, height, UYVY_FRAME_BYTE_LEN)?;

        let output = {
            let manager = manager.windows.lock().map_err(|_| {
                "NDI output is unavailable. Restart EC Lyrics and try again.".to_owned()
            })?;
            manager.output(kind)?
        };
        if output.frame_source() != frame_source {
            return Err("This NDI session belongs to a different render window.".to_owned());
        }
        let profile_enabled = output.profiling_enabled();
        let request_received_at = profile_enabled.then(Instant::now);
        let permit = output.try_reserve_frame(&session_id, sequence, profile_enabled)?;
        let Some(permit) = permit else {
            return Ok(NdiFramePushResult::DroppedBusy);
        };
        output.lock_frame_format(&session_id, format)?;

        let copy_started_at = profile_enabled.then(Instant::now);
        let pixels = output.copy_shared_frame(&session_id, slot)?;
        let raw_copy_ms =
            copy_started_at.map(|started_at| started_at.elapsed().as_secs_f64() * 1000.0);
        let queued_at = profile_enabled.then(Instant::now);
        let send_output = std::sync::Arc::clone(&output);
        let result = tauri::async_runtime::spawn_blocking(move || {
            let _permit = permit;
            let worker_wait_ms =
                queued_at.map(|started_at| started_at.elapsed().as_secs_f64() * 1000.0);
            let ndi_sdk_submit_ms =
                send_output.send_frame(&session_id, pixels, format, profile_enabled)?;
            Ok::<_, String>(NativeFrameTimings {
                worker_wait_ms,
                ndi_sdk_submit_ms,
            })
        })
        .await
        .map_err(|_| "NDI could not send the prompt frame. Try again.".to_owned())?;
        let timings = result?;
        if profile_enabled {
            output.record_accepted(
                sequence,
                raw_copy_ms.unwrap_or_default(),
                timings.worker_wait_ms.unwrap_or_default(),
                timings.ndi_sdk_submit_ms.unwrap_or_default(),
                request_received_at
                    .map(|started_at| started_at.elapsed().as_secs_f64() * 1000.0)
                    .unwrap_or_default(),
            );
        }
        Ok(NdiFramePushResult::Sent)
    }

    #[cfg(not(windows))]
    {
        let _ = (
            window,
            manager,
            kind,
            session_id,
            frame_source,
            sequence,
            slot,
            width,
            height,
            format,
        );
        Err("NDI output is currently available on Windows 10/11 only.".to_owned())
    }
}

#[tauri::command]
pub(crate) fn ndi_stop_output(
    window: tauri::WebviewWindow,
    manager: State<'_, NdiManager>,
    kind: OutputKind,
    session_id: Option<String>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Stop NDI from the EC Lyrics control window.".to_owned());
    }

    #[cfg(windows)]
    {
        manager
            .windows
            .lock()
            .map_err(|_| "NDI output could not be stopped. Restart EC Lyrics.".to_owned())?
            .stop(kind, session_id.as_deref())
    }

    #[cfg(not(windows))]
    {
        let _ = (window, manager, kind, session_id);
        Ok(())
    }
}

#[cfg(windows)]
fn request_header<'request>(
    request: &'request tauri::ipc::Request<'_>,
    name: &str,
) -> Result<&'request str, String> {
    request
        .headers()
        .get(name)
        .ok_or_else(|| format!("NDI frame metadata is missing `{name}`."))?
        .to_str()
        .map_err(|_| format!("NDI frame metadata `{name}` is invalid."))
}

#[cfg(windows)]
fn request_header_optional<'request>(
    request: &'request tauri::ipc::Request<'_>,
    name: &str,
) -> Result<Option<&'request str>, String> {
    request
        .headers()
        .get(name)
        .map(|value| {
            value
                .to_str()
                .map_err(|_| format!("NDI frame metadata `{name}` is invalid."))
        })
        .transpose()
}

#[cfg(windows)]
fn parse_sequence(value: &str) -> Result<u64, String> {
    value
        .parse::<u64>()
        .map_err(|_| "The NDI frame sequence is invalid.".to_owned())
}

#[cfg(windows)]
fn parse_dimension(value: &str) -> Result<u32, String> {
    value
        .parse::<u32>()
        .map_err(|_| "NDI frame dimensions are invalid.".to_owned())
}

#[cfg(any(windows, test))]
fn validate_rgba_frame(width: u32, height: u32, byte_len: usize) -> Result<(), String> {
    if width != FRAME_WIDTH || height != FRAME_HEIGHT {
        return Err("NDI frames must be 1920 × 1080 pixels.".to_owned());
    }
    if byte_len != FRAME_BYTE_LEN {
        return Err("The NDI frame data is incomplete or has the wrong pixel format.".to_owned());
    }
    Ok(())
}

#[cfg(any(windows, test))]
fn validate_uyvy_frame(width: u32, height: u32, byte_len: usize) -> Result<(), String> {
    if width != FRAME_WIDTH || height != FRAME_HEIGHT {
        return Err("NDI frames must be 1920 × 1080 pixels.".to_owned());
    }
    if byte_len != UYVY_FRAME_BYTE_LEN {
        return Err("The NDI frame data is incomplete or has the wrong pixel format.".to_owned());
    }
    Ok(())
}

#[cfg(windows)]
mod windows_backend {
    use std::collections::{HashMap, VecDeque};
    use std::env;
    use std::ffi::{c_void, CString};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Instant;

    use crate::ndi_shared_buffer::SharedFrameBuffer;
    use libloading::Library;
    use tauri::{AppHandle, Manager};

    use super::{
        MetricSummary, NdiFrameSize, NdiFrameSource, NdiOutputDiagnostics, NdiPixelFormat,
        OutputKind, FRAME_HEIGHT, FRAME_WIDTH,
    };

    const PROFILE_SAMPLE_LIMIT: usize = 900;

    #[derive(Default)]
    struct RollingMetric {
        values: VecDeque<f64>,
    }

    impl RollingMetric {
        fn record(&mut self, value: f64) {
            if !value.is_finite() || value < 0.0 {
                return;
            }
            if self.values.len() == PROFILE_SAMPLE_LIMIT {
                self.values.pop_front();
            }
            self.values.push_back(value);
        }

        fn summary(&self) -> MetricSummary {
            if self.values.is_empty() {
                return MetricSummary::default();
            }
            let mut ordered = self.values.iter().copied().collect::<Vec<_>>();
            ordered.sort_by(f64::total_cmp);
            let percentile = |rank: f64| {
                let index = ((rank * ordered.len() as f64).ceil() as usize)
                    .saturating_sub(1)
                    .min(ordered.len() - 1);
                ordered[index]
            };
            MetricSummary {
                samples: ordered.len(),
                average_ms: ordered.iter().sum::<f64>() / ordered.len() as f64,
                p50_ms: percentile(0.50),
                p95_ms: percentile(0.95),
                p99_ms: percentile(0.99),
                max_ms: ordered[ordered.len() - 1],
            }
        }
    }

    #[derive(Default)]
    struct OutputProfile {
        attempted_frames: u64,
        accepted_frames: u64,
        dropped_busy_frames: u64,
        last_attempted_sequence: Option<u64>,
        last_accepted_sequence: Option<u64>,
        profile_started: bool,
        profile_active: bool,
        profile_completed: bool,
        native_service: RollingMetric,
        raw_frame_copy: RollingMetric,
        worker_wait: RollingMetric,
        ndi_sdk_submit: RollingMetric,
    }

    type NdiSendInstance = *mut c_void;
    type NdiInitializeFn = unsafe extern "C" fn() -> bool;
    type NdiDestroyFn = unsafe extern "C" fn();
    type NdiSendCreateFn = unsafe extern "C" fn(*const NdiSendCreate) -> NdiSendInstance;
    type NdiSendDestroyFn = unsafe extern "C" fn(NdiSendInstance);
    type NdiSendVideoV2Fn = unsafe extern "C" fn(NdiSendInstance, *const NdiVideoFrameV2);

    #[repr(C)]
    struct NdiSendCreate {
        p_ndi_name: *const i8,
        p_groups: *const i8,
        clock_video: bool,
        clock_audio: bool,
    }

    #[repr(C)]
    struct NdiVideoFrameV2 {
        xres: i32,
        yres: i32,
        fourcc: u32,
        frame_rate_n: i32,
        frame_rate_d: i32,
        picture_aspect_ratio: f32,
        frame_format_type: i32,
        timecode: i64,
        p_data: *const u8,
        line_stride_in_bytes: i32,
        p_metadata: *const i8,
        timestamp: i64,
    }

    struct NdiLibrary {
        _library: Library,
        send_create: NdiSendCreateFn,
        send_destroy: NdiSendDestroyFn,
        send_video: NdiSendVideoV2Fn,
        send_video_async: Option<NdiSendVideoV2Fn>,
        destroy: NdiDestroyFn,
    }

    impl NdiLibrary {
        fn load(app: &AppHandle) -> Result<Self, String> {
            let library_path = resolve_ndi_library_path(app).ok_or_else(|| {
                "The NDI runtime could not be found. Reinstall EC Lyrics, or install the NDI 6 Runtime for a development build.".to_owned()
            })?;
            let library = unsafe { Library::new(&library_path) }.map_err(|error| {
                format!(
                    "Could not load the NDI runtime at {}: {error}",
                    library_path.display()
                )
            })?;

            let initialize: NdiInitializeFn = unsafe {
                *library
                    .get::<NdiInitializeFn>(b"NDIlib_initialize\0")
                    .map_err(|error| format!("The NDI runtime is incompatible: {error}"))?
            };
            let destroy: NdiDestroyFn = unsafe {
                *library
                    .get::<NdiDestroyFn>(b"NDIlib_destroy\0")
                    .map_err(|error| format!("The NDI runtime is incompatible: {error}"))?
            };
            let send_create: NdiSendCreateFn = unsafe {
                *library
                    .get::<NdiSendCreateFn>(b"NDIlib_send_create\0")
                    .map_err(|error| format!("The NDI runtime is incompatible: {error}"))?
            };
            let send_destroy: NdiSendDestroyFn = unsafe {
                *library
                    .get::<NdiSendDestroyFn>(b"NDIlib_send_destroy\0")
                    .map_err(|error| format!("The NDI runtime is incompatible: {error}"))?
            };
            let send_video: NdiSendVideoV2Fn = unsafe {
                *library
                    .get::<NdiSendVideoV2Fn>(b"NDIlib_send_send_video_v2\0")
                    .map_err(|error| format!("The NDI runtime is incompatible: {error}"))?
            };

            let send_video_async = unsafe {
                library
                    .get::<NdiSendVideoV2Fn>(b"NDIlib_send_send_video_async_v2\0")
                    .ok()
                    .map(|symbol| *symbol)
            };

            if !unsafe { initialize() } {
                return Err("The NDI runtime could not be initialized.".to_owned());
            }

            Ok(Self {
                _library: library,
                send_create,
                send_destroy,
                send_video,
                send_video_async,
                destroy,
            })
        }
    }

    impl Drop for NdiLibrary {
        fn drop(&mut self) {
            unsafe { (self.destroy)() };
        }
    }

    struct NdiSender {
        library: Arc<NdiLibrary>,
        name: CString,
        instance: NdiSendInstance,
        // Keep both the descriptor and its pixel storage alive until the SDK synchronizes.
        pending_video: Option<(Box<NdiVideoFrameV2>, Vec<u8>)>,
    }

    // Each sender is accessed only while its ActiveNdiOutput mutex is locked.
    unsafe impl Send for NdiSender {}

    impl NdiSender {
        fn create(library: Arc<NdiLibrary>, source_name: &str) -> Result<Self, String> {
            let source_name = if source_name.trim().is_empty() {
                "EC Lyrics"
            } else {
                source_name.trim()
            };
            if source_name.len() > 253 {
                return Err("The NDI source name must be 253 characters or fewer.".to_owned());
            }
            let name = CString::new(source_name)
                .map_err(|_| "The NDI source name contains an unsupported character.".to_owned())?;
            let request = NdiSendCreate {
                p_ndi_name: name.as_ptr(),
                p_groups: std::ptr::null(),
                // The prompt renderer paces frames at 30p and keeps only its newest
                // pending frame while an earlier IPC send is still in flight.
                clock_video: false,
                clock_audio: false,
            };
            let instance = unsafe { (library.send_create)(&request) };
            if instance.is_null() {
                return Err("NDI could not create an output source.".to_owned());
            }
            Ok(Self {
                library,
                name,
                instance,
                pending_video: None,
            })
        }

        fn send_frame(
            &mut self,
            pixels: Vec<u8>,
            pixel_format: NdiPixelFormat,
            collect_timing: bool,
        ) -> Result<Option<f64>, String> {
            pixel_format.validate(FRAME_WIDTH, FRAME_HEIGHT, pixels.len())?;
            let width = FRAME_WIDTH as i32;
            let height = FRAME_HEIGHT as i32;
            let frame = NdiVideoFrameV2 {
                xres: width,
                yres: height,
                fourcc: pixel_format.fourcc(),
                frame_rate_n: super::FRAME_RATE,
                frame_rate_d: 1,
                picture_aspect_ratio: width as f32 / height as f32,
                frame_format_type: 1,
                timecode: i64::MAX,
                p_data: pixels.as_ptr(),
                line_stride_in_bytes: pixel_format.line_stride(),
                p_metadata: std::ptr::null(),
                timestamp: 0,
            };

            let submit_started_at = collect_timing.then(Instant::now);
            if let Some(send_video_async) = self.library.send_video_async {
                let frame = Box::new(frame);
                // Returning from this call releases the previous frame. The SDK
                // can work on the new frame while the prompt renders again.
                unsafe { send_video_async(self.instance, frame.as_ref()) };
                self.pending_video = Some((frame, pixels));
            } else {
                unsafe { (self.library.send_video)(self.instance, &frame) };
            }
            Ok(submit_started_at.map(|started_at| started_at.elapsed().as_secs_f64() * 1000.0))
        }
    }

    impl Drop for NdiSender {
        fn drop(&mut self) {
            // Sender destruction synchronizes any asynchronous send before fields drop.
            unsafe { (self.library.send_destroy)(self.instance) };
            let _ = &self.name;
        }
    }

    pub(super) struct ActiveNdiOutput {
        session_id: String,
        active: bool,
        sender: NdiSender,
    }

    impl ActiveNdiOutput {
        pub(super) fn send_frame(
            &mut self,
            expected_session_id: &str,
            pixels: Vec<u8>,
            pixel_format: NdiPixelFormat,
            collect_timing: bool,
        ) -> Result<Option<f64>, String> {
            if !self.active || self.session_id != expected_session_id {
                return Err(
                    "This NDI output has stopped. Start it again to send frames.".to_owned(),
                );
            }
            self.sender.send_frame(pixels, pixel_format, collect_timing)
        }
    }

    pub(super) struct NdiOutputSession {
        session_id: String,
        pixel_format: Mutex<Option<NdiPixelFormat>>,
        output: Mutex<ActiveNdiOutput>,
        in_flight: Arc<AtomicBool>,
        kind: OutputKind,
        frame_source: NdiFrameSource,
        #[cfg(windows)]
        shared_buffer: Mutex<Option<Arc<SharedFrameBuffer>>>,
        profile: Mutex<OutputProfile>,
        profiling_enabled: AtomicBool,
    }

    impl NdiOutputSession {
        fn new(kind: OutputKind, frame_source: NdiFrameSource, output: ActiveNdiOutput) -> Self {
            let session_id = output.session_id.clone();
            Self {
                session_id,
                pixel_format: Mutex::new(None),
                output: Mutex::new(output),
                in_flight: Arc::new(AtomicBool::new(false)),
                kind,
                frame_source,
                #[cfg(windows)]
                shared_buffer: Mutex::new(None),
                profile: Mutex::new(OutputProfile::default()),
                profiling_enabled: AtomicBool::new(false),
            }
        }

        #[cfg(windows)]
        pub(super) fn attach_shared_buffer(
            &self,
            expected_session_id: &str,
            shared_buffer: Arc<SharedFrameBuffer>,
        ) -> Result<(), String> {
            if expected_session_id != self.session_id {
                return Err("This NDI output has already restarted.".to_owned());
            }
            if shared_buffer.kind() != self.kind
                || shared_buffer.frame_source() != self.frame_source
                || shared_buffer.session_id() != expected_session_id
            {
                return Err(
                    "This NDI shared buffer belongs to a different output session.".to_owned(),
                );
            }

            let output = self.output.lock().map_err(|_| {
                "NDI output is unavailable. Restart EC Lyrics and try again.".to_owned()
            })?;
            if !output.active || output.session_id != expected_session_id {
                return Err(
                    "This NDI output has stopped. Start it again to send frames.".to_owned(),
                );
            }
            let mut current = self.shared_buffer.lock().map_err(|_| {
                "NDI output is unavailable. Restart EC Lyrics and try again.".to_owned()
            })?;
            if current.is_some() {
                return Err(
                    "The NDI shared buffer is already active. Restart the feed to replace it."
                        .to_owned(),
                );
            }
            *current = Some(shared_buffer);
            drop(current);
            drop(output);
            Ok(())
        }

        #[cfg(windows)]
        pub(super) fn copy_shared_frame(
            &self,
            expected_session_id: &str,
            slot: usize,
        ) -> Result<Vec<u8>, String> {
            if expected_session_id != self.session_id {
                return Err("This NDI output has already restarted.".to_owned());
            }
            let shared_buffer = self
                .shared_buffer
                .lock()
                .map_err(|_| {
                    "NDI output is unavailable. Restart EC Lyrics and try again.".to_owned()
                })?
                .as_ref()
                .cloned()
                .ok_or_else(|| "The NDI shared frame buffer is not ready.".to_owned())?;
            shared_buffer.copy_frame(self.kind, self.frame_source, expected_session_id, slot)
        }

        #[cfg(windows)]
        fn release_shared_buffer(&self) {
            let shared_buffer = self
                .shared_buffer
                .lock()
                .ok()
                .and_then(|mut shared_buffer| shared_buffer.take());
            drop(shared_buffer);
        }

        pub(super) fn profiling_enabled(&self) -> bool {
            self.profiling_enabled.load(Ordering::Acquire)
        }

        pub(super) fn session_id(&self) -> &str {
            &self.session_id
        }

        pub(super) fn frame_source(&self) -> NdiFrameSource {
            self.frame_source
        }

        pub(super) fn lock_frame_format(
            &self,
            expected_session_id: &str,
            pixel_format: NdiPixelFormat,
        ) -> Result<(), String> {
            if expected_session_id != self.session_id {
                return Err("This NDI output has already restarted.".to_owned());
            }
            let mut current_format = self.pixel_format.lock().map_err(|_| {
                "NDI output is unavailable. Restart EC Lyrics and try again.".to_owned()
            })?;
            match *current_format {
                Some(current) if current != pixel_format => Err(
                    "The NDI frame format changed during this feed. Stop and restart the feed."
                        .to_owned(),
                ),
                Some(_) => Ok(()),
                None => {
                    *current_format = Some(pixel_format);
                    Ok(())
                }
            }
        }

        fn set_profiling(&self, expected_session_id: &str, enabled: bool) -> Result<(), String> {
            if expected_session_id != self.session_id {
                return Err("This NDI output has already restarted.".to_owned());
            }
            let output = self.output.lock().map_err(|_| {
                "NDI output is unavailable. Restart EC Lyrics and try again.".to_owned()
            })?;
            if !output.active || output.session_id != expected_session_id {
                return Err("Start the NDI feed before capturing its performance.".to_owned());
            }
            drop(output);
            let mut profile = self.profile.lock().map_err(|_| {
                "NDI performance data is unavailable. Restart EC Lyrics.".to_owned()
            })?;
            if enabled && !profile.profile_active {
                *profile = OutputProfile::default();
                profile.profile_started = true;
                profile.profile_active = true;
            } else if !enabled && profile.profile_active {
                profile.profile_active = false;
                profile.profile_completed = true;
            }
            self.profiling_enabled.store(enabled, Ordering::Release);
            Ok(())
        }

        fn complete_profile(&self) {
            self.profiling_enabled.store(false, Ordering::Release);
            if let Ok(mut profile) = self.profile.lock() {
                if profile.profile_active {
                    profile.profile_active = false;
                    profile.profile_completed = true;
                }
            }
        }

        pub(super) fn try_reserve_frame(
            &self,
            expected_session_id: &str,
            sequence: Option<u64>,
            collect_profile: bool,
        ) -> Result<Option<FramePermit>, String> {
            {
                let output = self.output.lock().map_err(|_| {
                    "NDI output is unavailable. Restart EC Lyrics and try again.".to_owned()
                })?;
                if !output.active || output.session_id != expected_session_id {
                    return Err(
                        "This NDI output has stopped. Start it again to send frames.".to_owned(),
                    );
                }
            }
            if collect_profile {
                let mut profile = self.profile.lock().map_err(|_| {
                    "NDI performance data is unavailable. Restart EC Lyrics.".to_owned()
                })?;
                if profile.profile_active {
                    profile.attempted_frames += 1;
                    profile.last_attempted_sequence = sequence.or(profile.last_attempted_sequence);
                }
            }

            if self
                .in_flight
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_err()
            {
                if collect_profile {
                    if let Ok(mut profile) = self.profile.lock() {
                        if profile.profile_active {
                            profile.dropped_busy_frames += 1;
                        }
                    }
                }
                return Ok(None);
            }

            let permit = FramePermit(Arc::clone(&self.in_flight));
            let output = self.output.lock().map_err(|_| {
                "NDI output is unavailable. Restart EC Lyrics and try again.".to_owned()
            })?;
            if !output.active || output.session_id != expected_session_id {
                return Err(
                    "This NDI output has stopped. Start it again to send frames.".to_owned(),
                );
            }
            drop(output);
            Ok(Some(permit))
        }

        pub(super) fn send_frame(
            &self,
            expected_session_id: &str,
            pixels: Vec<u8>,
            pixel_format: NdiPixelFormat,
            collect_timing: bool,
        ) -> Result<Option<f64>, String> {
            let mut output = self.output.lock().map_err(|_| {
                "NDI output is unavailable. Restart EC Lyrics and try again.".to_owned()
            })?;
            output.send_frame(expected_session_id, pixels, pixel_format, collect_timing)
        }

        pub(super) fn record_accepted(
            &self,
            sequence: Option<u64>,
            raw_copy_ms: f64,
            worker_wait_ms: f64,
            ndi_sdk_submit_ms: f64,
            native_service_ms: f64,
        ) {
            let Ok(mut profile) = self.profile.lock() else {
                return;
            };
            if !profile.profile_active {
                return;
            }
            profile.accepted_frames += 1;
            profile.last_accepted_sequence = sequence.or(profile.last_accepted_sequence);
            profile.raw_frame_copy.record(raw_copy_ms);
            profile.worker_wait.record(worker_wait_ms);
            profile.ndi_sdk_submit.record(ndi_sdk_submit_ms);
            profile.native_service.record(native_service_ms);
        }

        fn diagnostics(&self) -> NdiOutputDiagnostics {
            let profile = self
                .profile
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let feed_active = self
                .output
                .lock()
                .map(|output| output.active)
                .unwrap_or(false);
            let pixel_format = self
                .pixel_format
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .map(|pixel_format| pixel_format.as_str().to_owned());
            NdiOutputDiagnostics {
                kind: self.kind,
                session_id: self.session_id.clone(),
                pixel_format,
                feed_active,
                profile_active: profile.profile_active,
                profile_completed: profile.profile_completed,
                queue_depth: 0,
                in_flight_frames: usize::from(self.in_flight.load(Ordering::Acquire)),
                attempted_frames: profile.attempted_frames,
                accepted_frames: profile.accepted_frames,
                dropped_busy_frames: profile.dropped_busy_frames,
                last_attempted_sequence: profile.last_attempted_sequence,
                last_accepted_sequence: profile.last_accepted_sequence,
                native_service: profile.native_service.summary(),
                raw_frame_copy: profile.raw_frame_copy.summary(),
                worker_wait: profile.worker_wait.summary(),
                ndi_sdk_submit: profile.ndi_sdk_submit.summary(),
            }
        }
    }

    pub(super) struct FramePermit(Arc<AtomicBool>);

    impl Drop for FramePermit {
        fn drop(&mut self) {
            self.0.store(false, Ordering::Release);
        }
    }

    #[cfg(test)]
    mod permit_tests {
        use super::FramePermit;
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        #[test]
        fn dropping_frame_permit_releases_in_flight_gate() {
            let in_flight = Arc::new(AtomicBool::new(true));
            {
                let _permit = FramePermit(Arc::clone(&in_flight));
                assert!(in_flight.load(Ordering::Acquire));
            }
            assert!(!in_flight.load(Ordering::Acquire));
        }
    }

    #[derive(Default)]
    pub(super) struct WindowsNdiManager {
        // Field drop order keeps each sender's `send_destroy` ahead of the
        // manager's final `NDIlib_destroy`.
        outputs: HashMap<OutputKind, Arc<NdiOutputSession>>,
        completed_outputs: HashMap<OutputKind, NdiOutputDiagnostics>,
        library: Option<Arc<NdiLibrary>>,
        next_session_id: u64,
    }

    impl WindowsNdiManager {
        pub(super) fn start(
            &mut self,
            app: &AppHandle,
            kind: OutputKind,
            source_name: String,
            frame_source: NdiFrameSource,
        ) -> Result<NdiFrameSize, String> {
            self.stop(kind, None)?;
            let library = match &self.library {
                Some(library) => Arc::clone(library),
                None => {
                    let library = Arc::new(NdiLibrary::load(app)?);
                    self.library = Some(Arc::clone(&library));
                    library
                }
            };
            let sender = match NdiSender::create(
                Arc::clone(&library),
                if source_name.trim().is_empty() {
                    kind.default_source_name()
                } else {
                    source_name.trim()
                },
            ) {
                Ok(sender) => sender,
                Err(error) => return Err(error),
            };

            self.next_session_id = self
                .next_session_id
                .checked_add(1)
                .ok_or_else(|| "NDI could not create a new output session.".to_owned())?;
            let session_id = self.next_session_id.to_string();
            self.outputs.insert(
                kind,
                Arc::new(NdiOutputSession::new(
                    kind,
                    frame_source,
                    ActiveNdiOutput {
                        session_id: session_id.clone(),
                        active: true,
                        sender,
                    },
                )),
            );

            Ok(NdiFrameSize {
                width: FRAME_WIDTH,
                height: FRAME_HEIGHT,
                session_id,
            })
        }

        pub(super) fn output(&self, kind: OutputKind) -> Result<Arc<NdiOutputSession>, String> {
            self.outputs
                .get(&kind)
                .cloned()
                .ok_or_else(|| "Start the NDI feed before sending prompt frames.".to_owned())
        }

        #[cfg(windows)]
        pub(super) fn attach_shared_buffer(
            &self,
            kind: OutputKind,
            session_id: &str,
            shared_buffer: Arc<SharedFrameBuffer>,
        ) -> Result<(), String> {
            self.output(kind)?
                .attach_shared_buffer(session_id, shared_buffer)
        }

        pub(super) fn diagnostics(&self) -> super::NdiDiagnostics {
            let outputs = self
                .outputs
                .values()
                .map(|output| output.diagnostics())
                .chain(self.completed_outputs.values().cloned())
                .collect();
            super::NdiDiagnostics { outputs }
        }

        pub(super) fn set_profiling(
            &self,
            kind: OutputKind,
            session_id: &str,
            enabled: bool,
        ) -> Result<(), String> {
            let output = self
                .outputs
                .get(&kind)
                .ok_or_else(|| "Start the NDI feed before capturing its performance.".to_owned())?;
            output.set_profiling(session_id, enabled)
        }

        pub(super) fn stop(
            &mut self,
            kind: OutputKind,
            expected_session_id: Option<&str>,
        ) -> Result<(), String> {
            let Some(output) = self.outputs.get(&kind).cloned() else {
                return Ok(());
            };

            {
                let mut output = output.output.lock().map_err(|_| {
                    "NDI output could not be stopped. Restart EC Lyrics.".to_owned()
                })?;
                if expected_session_id.is_some_and(|expected| expected != output.session_id) {
                    return Err("This NDI output has already restarted.".to_owned());
                }
                output.active = false;
            }

            output.complete_profile();
            #[cfg(windows)]
            output.release_shared_buffer();
            let snapshot = output.diagnostics();
            if snapshot.profile_completed {
                self.completed_outputs.insert(kind, snapshot);
            }

            self.outputs.remove(&kind);
            Ok(())
        }
    }

    fn resolve_ndi_library_path(app: &AppHandle) -> Option<PathBuf> {
        let mut candidates = Vec::new();
        if let Ok(resource_dir) = app.path().resource_dir() {
            add_library_candidates(&mut candidates, resource_dir.join("ndi"));
        }
        for key in [
            "NDI_RUNTIME_DIR_V6",
            "NDI_RUNTIME_DIR_V5",
            "NDI_RUNTIME_DIR",
        ] {
            if let Some(path) = env::var_os(key).map(PathBuf::from) {
                add_library_candidates(&mut candidates, path);
            }
        }

        for key in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] {
            if let Some(program_files) = env::var_os(key).map(PathBuf::from) {
                for version in ["NDI 6 Runtime", "NDI 5 Runtime"] {
                    add_library_candidates(
                        &mut candidates,
                        program_files.join("NDI").join(version),
                    );
                }
            }
        }

        candidates.into_iter().find(|candidate| candidate.is_file())
    }

    fn add_library_candidates(candidates: &mut Vec<PathBuf>, base: PathBuf) {
        if base.is_file() {
            candidates.push(base);
            return;
        }
        for relative in [
            "Processing.NDI.Lib.x64.dll",
            "v6/Processing.NDI.Lib.x64.dll",
            "v5/Processing.NDI.Lib.x64.dll",
            "bin/Processing.NDI.Lib.x64.dll",
        ] {
            let path = base.join(relative);
            if !candidates.contains(&path) {
                candidates.push(path);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        validate_rgba_frame, NdiFramePushResult, NdiFrameSize, NdiPixelFormat, OutputKind,
        FRAME_BYTE_LEN, FRAME_HEIGHT, FRAME_WIDTH, UYVY_FRAME_BYTE_LEN,
    };

    #[test]
    fn accepts_only_supported_output_kinds() {
        assert_eq!(OutputKind::from_header("text").unwrap(), OutputKind::Text);
        assert_eq!(OutputKind::from_header("image").unwrap(), OutputKind::Image);
        assert_eq!(OutputKind::from_header("video").unwrap(), OutputKind::Video);
        assert!(OutputKind::from_header("audio").is_err());
        assert!(OutputKind::from_header("TEXT").is_err());
    }

    #[test]
    fn accepts_exact_1080p_rgba_frame_length() {
        assert_eq!(FRAME_BYTE_LEN, 8_294_400);
        assert!(validate_rgba_frame(FRAME_WIDTH, FRAME_HEIGHT, FRAME_BYTE_LEN).is_ok());
    }

    #[test]
    fn pixel_formats_select_headers_and_report_expected_fourcc_and_stride() {
        let rgba = NdiPixelFormat::from_header("rgba").unwrap();
        let uyvy = NdiPixelFormat::from_header("uyvy").unwrap();

        assert_eq!(rgba.as_str(), "rgba");
        assert_eq!(uyvy.as_str(), "uyvy");
        assert!(NdiPixelFormat::from_header("yuv").is_err());
        assert_eq!(rgba.fourcc().to_le_bytes(), *b"RGBA");
        assert_eq!(uyvy.fourcc().to_le_bytes(), *b"UYVY");
        assert_eq!(rgba.line_stride(), 7_680);
        assert_eq!(uyvy.line_stride(), 3_840);
    }

    #[test]
    fn accepts_exact_1080p_uyvy_frame_length() {
        assert_eq!(UYVY_FRAME_BYTE_LEN, 4_147_200);
        assert!(NdiPixelFormat::Uyvy
            .validate(FRAME_WIDTH, FRAME_HEIGHT, UYVY_FRAME_BYTE_LEN)
            .is_ok());
    }

    #[test]
    fn rejects_uyvy_frames_with_wrong_dimensions_or_byte_length() {
        assert!(NdiPixelFormat::Uyvy
            .validate(FRAME_WIDTH - 1, FRAME_HEIGHT, UYVY_FRAME_BYTE_LEN)
            .is_err());
        assert!(NdiPixelFormat::Uyvy
            .validate(FRAME_WIDTH, FRAME_HEIGHT - 1, UYVY_FRAME_BYTE_LEN)
            .is_err());
        assert!(NdiPixelFormat::Uyvy
            .validate(FRAME_WIDTH + 1, FRAME_HEIGHT, UYVY_FRAME_BYTE_LEN)
            .is_err());
        assert!(NdiPixelFormat::Uyvy
            .validate(FRAME_WIDTH, FRAME_HEIGHT + 1, UYVY_FRAME_BYTE_LEN)
            .is_err());
        assert!(NdiPixelFormat::Uyvy
            .validate(FRAME_WIDTH, FRAME_HEIGHT, UYVY_FRAME_BYTE_LEN - 1)
            .is_err());
        assert!(NdiPixelFormat::Uyvy
            .validate(FRAME_WIDTH, FRAME_HEIGHT, UYVY_FRAME_BYTE_LEN + 1)
            .is_err());
    }

    #[test]
    fn rejects_non_1080p_frame_dimensions() {
        assert!(validate_rgba_frame(FRAME_WIDTH - 1, FRAME_HEIGHT, FRAME_BYTE_LEN).is_err());
        assert!(validate_rgba_frame(FRAME_WIDTH, FRAME_HEIGHT - 1, FRAME_BYTE_LEN).is_err());
        assert!(validate_rgba_frame(FRAME_WIDTH + 1, FRAME_HEIGHT, FRAME_BYTE_LEN).is_err());
        assert!(validate_rgba_frame(FRAME_WIDTH, FRAME_HEIGHT + 1, FRAME_BYTE_LEN).is_err());
    }

    #[test]
    fn rejects_incomplete_or_oversized_frame_buffers() {
        assert!(validate_rgba_frame(FRAME_WIDTH, FRAME_HEIGHT, FRAME_BYTE_LEN - 1).is_err());
        assert!(validate_rgba_frame(FRAME_WIDTH, FRAME_HEIGHT, FRAME_BYTE_LEN + 1).is_err());
        assert!(validate_rgba_frame(FRAME_WIDTH, FRAME_HEIGHT, 0).is_err());
    }

    #[test]
    fn frame_size_serializes_session_id_for_frontend() {
        let frame_size = NdiFrameSize {
            width: FRAME_WIDTH,
            height: FRAME_HEIGHT,
            session_id: "42".to_owned(),
        };

        let value = serde_json::to_value(frame_size).unwrap();
        assert_eq!(value["width"], FRAME_WIDTH);
        assert_eq!(value["height"], FRAME_HEIGHT);
        assert_eq!(value["sessionId"], "42");
    }

    #[test]
    fn frame_push_results_serialize_expected_frontend_names() {
        assert_eq!(
            serde_json::to_string(&NdiFramePushResult::Sent).unwrap(),
            "\"sent\""
        );
        assert_eq!(
            serde_json::to_string(&NdiFramePushResult::DroppedBusy).unwrap(),
            "\"droppedBusy\""
        );
    }
}
