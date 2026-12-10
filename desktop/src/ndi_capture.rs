//! Windows NDI output captured directly from an EC Lyrics prompt window.
//!
//! Frames stay native: Windows Graphics Capture maps each BGRA frame once and
//! the synchronous NDI sender consumes that frame before the capture buffer is
//! released. No frame data crosses the WebView IPC boundary.

use serde::{Deserialize, Serialize};
#[cfg(windows)]
use tauri::Manager;
use tauri::{AppHandle, State};

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum OutputKind {
    Text,
    Image,
    Video,
}

#[derive(Clone, Copy, Debug, Serialize)]
pub(crate) struct NdiFrameSize {
    pub(crate) width: u32,
    pub(crate) height: u32,
}

impl OutputKind {
    #[cfg(windows)]
    fn window_label(self) -> &'static str {
        match self {
            Self::Text => "text-prompter",
            Self::Image => "image-prompter",
            Self::Video => "video-prompter",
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

#[derive(Default)]
pub struct NdiManager {
    #[cfg(windows)]
    windows: std::sync::Mutex<windows_backend::WindowsNdiManager>,
}

#[tauri::command]
pub(crate) async fn ndi_start_output(
    app: AppHandle,
    manager: State<'_, NdiManager>,
    kind: OutputKind,
    source_name: String,
) -> Result<NdiFrameSize, String> {
    #[cfg(windows)]
    {
        let first_frame = manager
            .windows
            .lock()
            .map_err(|_| "NDI output is unavailable. Restart EC Lyrics and try again.".to_owned())?
            .start(&app, kind, source_name)?;

        let first_frame_result = tauri::async_runtime::spawn_blocking(move || {
            first_frame.recv_timeout(std::time::Duration::from_secs(4))
        })
        .await
        .map_err(|_| "NDI could not start. Close the app and try again.".to_owned())?;

        match first_frame_result {
            Ok(Ok(size)) => Ok(size),
            Ok(Err(error)) => {
                stop_windows_output(&manager, kind);
                Err(error)
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                stop_windows_output(&manager, kind);
                Err(
                    "NDI did not receive a picture. Keep the prompt window open and try again."
                        .to_owned(),
                )
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                stop_windows_output(&manager, kind);
                Err(
                    "NDI could not capture the prompt window. Reopen the prompt and try again."
                        .to_owned(),
                )
            }
        }
    }

    #[cfg(not(windows))]
    {
        let _ = (app, manager, kind, source_name);
        Err("NDI output is currently available on Windows 10/11 only.".to_owned())
    }
}

#[tauri::command]
pub(crate) fn ndi_stop_output(
    manager: State<'_, NdiManager>,
    kind: OutputKind,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        manager
            .windows
            .lock()
            .map_err(|_| "NDI output could not be stopped. Restart EC Lyrics.".to_owned())?
            .stop(kind)
    }

    #[cfg(not(windows))]
    {
        let _ = (manager, kind);
        Ok(())
    }
}

#[cfg(windows)]
fn stop_windows_output(manager: &State<'_, NdiManager>, kind: OutputKind) {
    if let Ok(mut manager) = manager.windows.lock() {
        let _ = manager.stop(kind);
    }
}

#[cfg(windows)]
mod windows_backend {
    use std::collections::HashMap;
    use std::env;
    use std::ffi::{c_void, CString};
    use std::path::PathBuf;
    use std::sync::{mpsc, Arc};

    use libloading::Library;
    use tauri::{AppHandle, Manager};
    use windows::Win32::Graphics::Direct3D11::{
        ID3D11Texture2D, D3D11_CPU_ACCESS_READ, D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ,
        D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
    };
    use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT, DXGI_SAMPLE_DESC};
    use windows_capture::capture::{CaptureControl, Context, GraphicsCaptureApiHandler};
    use windows_capture::frame::Frame;
    use windows_capture::settings::{
        ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings,
        MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings,
    };
    use windows_capture::window::Window as CaptureWindow;

    use super::{NdiFrameSize, OutputKind};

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
        p_data: *mut u8,
        line_stride_in_bytes: i32,
        p_metadata: *const i8,
        timestamp: i64,
    }

    struct NdiLibrary {
        _library: Library,
        send_create: NdiSendCreateFn,
        send_destroy: NdiSendDestroyFn,
        send_video: NdiSendVideoV2Fn,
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

            if !unsafe { initialize() } {
                return Err("The NDI runtime could not be initialized.".to_owned());
            }

            Ok(Self {
                _library: library,
                send_create,
                send_destroy,
                send_video,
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
    }

    // The sender is created before the capture thread starts, then moved once
    // into that thread. Capture callbacks serialize every send and drop it on
    // the same thread, so the opaque instance is never concurrently accessed.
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
                clock_video: true,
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
            })
        }

        fn send_frame(
            &mut self,
            width: u32,
            height: u32,
            stride: u32,
            pixels: &mut [u8],
        ) -> Result<(), String> {
            let minimum_stride = width
                .checked_mul(4)
                .ok_or_else(|| "Prompt image size is invalid for NDI.".to_owned())?;
            let minimum_buffer_size = (stride as usize)
                .checked_mul(height as usize)
                .ok_or_else(|| "Prompt image size is invalid for NDI.".to_owned())?;
            if width == 0
                || height == 0
                || stride < minimum_stride
                || pixels.len() < minimum_buffer_size
            {
                return Err("Windows returned an invalid prompt image for NDI.".to_owned());
            }
            let width =
                i32::try_from(width).map_err(|_| "Prompt image is too wide for NDI.".to_owned())?;
            let height = i32::try_from(height)
                .map_err(|_| "Prompt image is too tall for NDI.".to_owned())?;
            let line_stride_in_bytes = i32::try_from(stride)
                .map_err(|_| "Prompt image is too wide for NDI.".to_owned())?;

            let frame = NdiVideoFrameV2 {
                xres: width,
                yres: height,
                fourcc: u32::from_le_bytes(*b"BGRA"),
                frame_rate_n: 60,
                frame_rate_d: 1,
                picture_aspect_ratio: width as f32 / height as f32,
                frame_format_type: 1,
                timecode: i64::MAX,
                p_data: pixels.as_mut_ptr(),
                line_stride_in_bytes,
                p_metadata: std::ptr::null(),
                timestamp: 0,
            };

            // The synchronous API consumes the mapped capture buffer before
            // returning; `pixels` remains alive for the entire native call.
            unsafe { (self.library.send_video)(self.instance, &frame) };
            Ok(())
        }
    }

    impl Drop for NdiSender {
        fn drop(&mut self) {
            unsafe { (self.library.send_destroy)(self.instance) };
            let _ = &self.name;
        }
    }

    struct NdiCaptureFlags {
        sender: NdiSender,
        first_frame: mpsc::SyncSender<Result<NdiFrameSize, String>>,
        title_bar_height: u32,
    }

    struct NdiFrameCapture {
        sender: NdiSender,
        first_frame: Option<mpsc::SyncSender<Result<NdiFrameSize, String>>>,
        title_bar_height: u32,
        staging: Option<StagingTexture>,
    }

    struct StagingTexture {
        texture: ID3D11Texture2D,
        width: u32,
        height: u32,
        format: DXGI_FORMAT,
    }

    impl StagingTexture {
        fn matches(&self, frame: &Frame<'_>) -> bool {
            self.width == frame.width()
                && self.height == frame.height()
                && self.format == frame.desc().Format
        }

        fn create(frame: &Frame<'_>) -> Result<Self, String> {
            let width = frame.width();
            let height = frame.height();
            let format = frame.desc().Format;
            let description = D3D11_TEXTURE2D_DESC {
                Width: width,
                Height: height,
                MipLevels: 1,
                ArraySize: 1,
                Format: format,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_STAGING,
                BindFlags: 0,
                CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                MiscFlags: 0,
            };
            let mut texture = None;
            unsafe {
                frame
                    .device()
                    .CreateTexture2D(&description, None, Some(&mut texture))
                    .map_err(|error| format!("Could not prepare the NDI video buffer: {error}"))?;
            }
            let texture = texture.ok_or_else(|| {
                "Could not prepare the NDI video buffer. Restart EC Lyrics and try again."
                    .to_owned()
            })?;
            Ok(Self {
                texture,
                width,
                height,
                format,
            })
        }

        fn map<'a>(&'a self, frame: &'a Frame<'_>) -> Result<MappedStagingFrame<'a>, String> {
            unsafe {
                frame
                    .device_context()
                    .CopyResource(&self.texture, frame.as_raw_texture());
            }
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            unsafe {
                frame
                    .device_context()
                    .Map(&self.texture, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                    .map_err(|error| format!("Could not read the captured prompt: {error}"))?;
            }
            if mapped.pData.is_null() {
                unsafe { frame.device_context().Unmap(&self.texture, 0) };
                return Err("Windows returned an empty prompt image for NDI.".to_owned());
            }
            Ok(MappedStagingFrame {
                context: frame.device_context(),
                texture: &self.texture,
                mapped,
                height: self.height,
            })
        }
    }

    struct MappedStagingFrame<'a> {
        context: &'a windows::Win32::Graphics::Direct3D11::ID3D11DeviceContext,
        texture: &'a ID3D11Texture2D,
        mapped: D3D11_MAPPED_SUBRESOURCE,
        height: u32,
    }

    impl MappedStagingFrame<'_> {
        fn row_pitch(&self) -> u32 {
            self.mapped.RowPitch
        }

        fn pixels_without_title_bar_mut(
            &mut self,
            title_bar_height: u32,
        ) -> Result<&mut [u8], String> {
            if title_bar_height >= self.height {
                return Err("Windows returned an invalid prompt image for NDI.".to_owned());
            }
            let row_pitch = self.mapped.RowPitch as usize;
            let offset = row_pitch
                .checked_mul(title_bar_height as usize)
                .ok_or_else(|| "Prompt image size is invalid for NDI.".to_owned())?;
            let length = row_pitch
                .checked_mul((self.height - title_bar_height) as usize)
                .ok_or_else(|| "Prompt image size is invalid for NDI.".to_owned())?;
            let data = unsafe { (self.mapped.pData as *mut u8).add(offset) };
            Ok(unsafe { std::slice::from_raw_parts_mut(data, length) })
        }
    }

    impl Drop for MappedStagingFrame<'_> {
        fn drop(&mut self) {
            unsafe { self.context.Unmap(self.texture, 0) };
        }
    }

    impl GraphicsCaptureApiHandler for NdiFrameCapture {
        type Flags = NdiCaptureFlags;
        type Error = String;

        fn new(context: Context<Self::Flags>) -> Result<Self, Self::Error> {
            Ok(Self {
                sender: context.flags.sender,
                first_frame: Some(context.flags.first_frame),
                title_bar_height: context.flags.title_bar_height,
                staging: None,
            })
        }

        fn on_frame_arrived(
            &mut self,
            frame: &mut Frame<'_>,
            _capture_control: windows_capture::graphics_capture_api::InternalCaptureControl,
        ) -> Result<(), Self::Error> {
            if frame.color_format() != ColorFormat::Bgra8 {
                let error = "Windows returned an unsupported frame format for NDI.".to_owned();
                if let Some(first_frame) = self.first_frame.take() {
                    let _ = first_frame.send(Err(error.clone()));
                }
                return Err(error);
            }

            if self
                .staging
                .as_ref()
                .map_or(true, |staging| !staging.matches(frame))
            {
                self.staging = Some(StagingTexture::create(frame)?);
            }
            let staging = self.staging.as_ref().ok_or_else(|| {
                "Could not prepare the NDI video buffer. Restart EC Lyrics and try again."
                    .to_owned()
            })?;
            let mut mapped = staging.map(frame)?;
            let prompt_height = frame
                .height()
                .checked_sub(self.title_bar_height)
                .filter(|height| *height > 0)
                .ok_or_else(|| "Windows returned an invalid prompt image for NDI.".to_owned())?;
            let row_pitch = mapped.row_pitch();
            let pixels = mapped.pixels_without_title_bar_mut(self.title_bar_height)?;
            self.sender
                .send_frame(frame.width(), prompt_height, row_pitch, pixels)?;
            if let Some(first_frame) = self.first_frame.take() {
                let _ = first_frame.send(Ok(super::NdiFrameSize {
                    width: frame.width(),
                    height: prompt_height,
                }));
            }
            Ok(())
        }
    }

    type ActiveCapture = CaptureControl<NdiFrameCapture, String>;

    #[derive(Default)]
    pub(super) struct WindowsNdiManager {
        library: Option<Arc<NdiLibrary>>,
        outputs: HashMap<OutputKind, ActiveCapture>,
    }

    impl WindowsNdiManager {
        pub(super) fn start(
            &mut self,
            app: &AppHandle,
            kind: OutputKind,
            source_name: String,
        ) -> Result<mpsc::Receiver<Result<super::NdiFrameSize, String>>, String> {
            self.stop(kind)?;

            let window = app
                .get_webview_window(kind.window_label())
                .ok_or_else(|| "Open the prompt window before starting its NDI feed.".to_owned())?;
            if !window
                .is_visible()
                .map_err(|error| format!("Could not check the prompt window: {error}"))?
                || window
                    .is_minimized()
                    .map_err(|error| format!("Could not check the prompt window: {error}"))?
            {
                return Err(
                    "Keep the prompt window open and do not minimize it while its NDI feed is on."
                        .to_owned(),
                );
            }

            let hwnd = window
                .hwnd()
                .map_err(|error| format!("Could not access the prompt window: {error}"))?;
            let capture_window = CaptureWindow::from_raw_hwnd(hwnd.0 as *mut c_void);
            if !capture_window.is_valid() {
                return Err(
                    "Windows cannot capture this prompt window. Reopen it and try again."
                        .to_owned(),
                );
            }
            let title_bar_height = capture_window
                .title_bar_height()
                .map_err(|error| format!("Could not prepare the prompt for capture: {error}"))?;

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
                Err(error) => {
                    if self.outputs.is_empty() {
                        self.library = None;
                    }
                    return Err(error);
                }
            };
            let (first_frame_tx, first_frame_rx) = mpsc::sync_channel(1);
            let settings = Settings::new(
                capture_window,
                CursorCaptureSettings::WithoutCursor,
                DrawBorderSettings::WithoutBorder,
                SecondaryWindowSettings::Exclude,
                MinimumUpdateIntervalSettings::Default,
                DirtyRegionSettings::Default,
                ColorFormat::Bgra8,
                NdiCaptureFlags {
                    sender,
                    first_frame: first_frame_tx,
                    title_bar_height,
                },
            );

            let capture = match NdiFrameCapture::start_free_threaded(settings) {
                Ok(capture) => capture,
                Err(error) => {
                    if self.outputs.is_empty() {
                        self.library = None;
                    }
                    return Err(format!("Could not capture the prompt window: {error}"));
                }
            };
            self.outputs.insert(kind, capture);
            Ok(first_frame_rx)
        }

        pub(super) fn stop(&mut self, kind: OutputKind) -> Result<(), String> {
            let stop_result = self.outputs.remove(&kind).map_or(Ok(()), |capture| {
                let result = if capture.is_finished() {
                    capture.wait()
                } else {
                    capture.stop()
                };
                result.map_err(|error| format!("Could not stop the NDI feed: {error}"))
            });
            if self.outputs.is_empty() {
                self.library = None;
            }
            stop_result
        }
    }

    impl Drop for WindowsNdiManager {
        fn drop(&mut self) {
            for (_, capture) in self.outputs.drain() {
                let _ = capture.stop();
            }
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
