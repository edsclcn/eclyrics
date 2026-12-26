//! Native NDI sender fed by rendered EC Lyrics prompt frames.
//!
//! Prompt windows send raw RGBA or UYVY pixels over Tauri IPC. No desktop-window
//! capture API is used, so Windows border and secondary-window capabilities
//! do not affect NDI output.

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

#[cfg(any(windows, test))]
const FRAME_WIDTH: u32 = 1920;
#[cfg(any(windows, test))]
const FRAME_HEIGHT: u32 = 1080;
#[cfg(any(windows, test))]
const FRAME_RATE: i32 = 30;
#[cfg(any(windows, test))]
const BYTES_PER_PIXEL: usize = 4;
#[cfg(any(windows, test))]
const FRAME_BYTE_LEN: usize = FRAME_WIDTH as usize * FRAME_HEIGHT as usize * BYTES_PER_PIXEL;
#[cfg(any(windows, test))]
const UYVY_FRAME_BYTE_LEN: usize = FRAME_WIDTH as usize * FRAME_HEIGHT as usize * 2;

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

    #[cfg(test)]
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

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) enum NdiFramePushResult {
    Sent,
    DroppedBusy,
}

impl OutputKind {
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

#[derive(Default)]
pub struct NdiManager {
    #[cfg(windows)]
    windows: std::sync::Mutex<windows_backend::WindowsNdiManager>,
}

#[tauri::command]
pub(crate) fn ndi_start_output(
    app: AppHandle,
    manager: State<'_, NdiManager>,
    kind: OutputKind,
    source_name: String,
) -> Result<NdiFrameSize, String> {
    #[cfg(windows)]
    {
        manager
            .windows
            .lock()
            .map_err(|_| "NDI output is unavailable. Restart EC Lyrics and try again.".to_owned())?
            .start(&app, kind, source_name)
    }

    #[cfg(not(windows))]
    {
        let _ = (app, manager, kind, source_name);
        Err("NDI output is currently available on Windows 10/11 only.".to_owned())
    }
}

/// Accept a raw 1920x1080 RGBA or UYVY frame from an EC Lyrics prompt output.
/// Metadata travels in request headers to keep the pixel buffer binary.
#[tauri::command]
pub(crate) async fn ndi_push_frame(
    request: tauri::ipc::Request<'_>,
    manager: State<'_, NdiManager>,
) -> Result<NdiFramePushResult, String> {
    #[cfg(windows)]
    {
        let kind = OutputKind::from_header(request_header(&request, "x-eclyrics-ndi-kind")?)?;
        let session_id = request_header(&request, "x-eclyrics-ndi-session")?.to_owned();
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
        let Some(permit) = output.try_reserve_frame(&session_id)? else {
            return Ok(NdiFramePushResult::DroppedBusy);
        };
        output.lock_frame_format(&session_id, format)?;

        // The Tauri request owns the raw IPC body. Copy only after reserving the
        // per-output slot, then release the original request buffer before await.
        let pixels = pixels.to_vec();
        drop(request);
        tauri::async_runtime::spawn_blocking(move || {
            let _permit = permit;
            output.send_frame(&session_id, pixels, format)
        })
        .await
        .map_err(|_| "NDI could not send the prompt frame. Try again.".to_owned())??;
        Ok(NdiFramePushResult::Sent)
    }

    #[cfg(not(windows))]
    {
        let _ = (request, manager);
        Err("NDI output is currently available on Windows 10/11 only.".to_owned())
    }
}

#[tauri::command]
pub(crate) fn ndi_stop_output(
    manager: State<'_, NdiManager>,
    kind: OutputKind,
    session_id: Option<String>,
) -> Result<(), String> {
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
        let _ = (manager, kind, session_id);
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
    use std::collections::HashMap;
    use std::env;
    use std::ffi::{c_void, CString};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    use libloading::Library;
    use tauri::{AppHandle, Manager};

    use super::{NdiFrameSize, NdiPixelFormat, OutputKind, FRAME_HEIGHT, FRAME_WIDTH};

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
        ) -> Result<(), String> {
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

            if let Some(send_video_async) = self.library.send_video_async {
                let frame = Box::new(frame);
                // Returning from this call releases the previous frame. The SDK
                // can work on the new frame while the prompt renders again.
                unsafe { send_video_async(self.instance, frame.as_ref()) };
                self.pending_video = Some((frame, pixels));
            } else {
                unsafe { (self.library.send_video)(self.instance, &frame) };
            }
            Ok(())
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
        ) -> Result<(), String> {
            if !self.active || self.session_id != expected_session_id {
                return Err(
                    "This NDI output has stopped. Start it again to send frames.".to_owned(),
                );
            }
            self.sender.send_frame(pixels, pixel_format)
        }
    }

    pub(super) struct NdiOutputSession {
        session_id: String,
        pixel_format: Mutex<Option<NdiPixelFormat>>,
        output: Mutex<ActiveNdiOutput>,
        in_flight: Arc<AtomicBool>,
    }

    impl NdiOutputSession {
        fn new(output: ActiveNdiOutput) -> Self {
            let session_id = output.session_id.clone();
            Self {
                session_id,
                pixel_format: Mutex::new(None),
                output: Mutex::new(output),
                in_flight: Arc::new(AtomicBool::new(false)),
            }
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

        pub(super) fn try_reserve_frame(
            &self,
            expected_session_id: &str,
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
            if self
                .in_flight
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_err()
            {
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
        ) -> Result<(), String> {
            let mut output = self.output.lock().map_err(|_| {
                "NDI output is unavailable. Restart EC Lyrics and try again.".to_owned()
            })?;
            output.send_frame(expected_session_id, pixels, pixel_format)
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
        library: Option<Arc<NdiLibrary>>,
        next_session_id: u64,
    }

    impl WindowsNdiManager {
        pub(super) fn start(
            &mut self,
            app: &AppHandle,
            kind: OutputKind,
            source_name: String,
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
                Arc::new(NdiOutputSession::new(ActiveNdiOutput {
                    session_id: session_id.clone(),
                    active: true,
                    sender,
                })),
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
