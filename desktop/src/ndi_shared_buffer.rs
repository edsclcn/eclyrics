//! Windows WebView2 shared memory for rendered NDI frames.

use std::ptr;
use std::sync::{mpsc, Mutex};
use std::time::Duration;

use tauri::{WebviewWindow, Wry};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2Environment12, ICoreWebView2SharedBuffer, ICoreWebView2_17,
    COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_WRITE,
};
use windows::core::{Interface, PCWSTR};

use crate::ndi_capture::{
    NdiFrameSource, OutputKind, FRAME_HEIGHT, FRAME_WIDTH, UYVY_FRAME_BYTE_LEN,
};

const SLOT_COUNT: usize = 1;
const WEBVIEW_SETUP_TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) struct SharedFrameBuffer {
    buffer: usize,
    pointer: usize,
    byte_len: usize,
    kind: OutputKind,
    frame_source: NdiFrameSource,
    session_id: String,
    read_lock: Mutex<()>,
    window: WebviewWindow<Wry>,
}

// The shared-buffer COM reference is stored as an opaque pointer so it can be
// reconstructed, closed, and released on WebView2's UI thread. Frame reads use
// only the OS shared mapping, guarded by the frame-slot protocol and read lock.
unsafe impl Send for SharedFrameBuffer {}
unsafe impl Sync for SharedFrameBuffer {}

impl SharedFrameBuffer {
    pub(crate) fn create(
        window: &WebviewWindow<Wry>,
        kind: OutputKind,
        frame_source: NdiFrameSource,
        session_id: &str,
    ) -> Result<Self, String> {
        let expected_label = frame_source.window_label(kind);
        if window.label() != expected_label {
            return Err(
                "The NDI shared buffer was requested by the wrong render window.".to_owned(),
            );
        }

        let (sender, receiver) = mpsc::sync_channel(1);
        let session_id = session_id.to_owned();
        let owner_window = window.clone();
        window
            .with_webview(move |webview| {
                let result = (|| {
                    let environment = webview
                        .environment()
                        .cast::<ICoreWebView2Environment12>()
                        .map_err(|error| {
                            format!("WebView2 shared buffers are unavailable: {error}")
                        })?;
                    let byte_len = UYVY_FRAME_BYTE_LEN
                        .checked_mul(SLOT_COUNT)
                        .ok_or_else(|| "The NDI shared buffer size is invalid.".to_owned())?;
                    let buffer = unsafe { environment.CreateSharedBuffer(byte_len as u64) }
                        .map_err(|error| {
                            format!("Could not create the NDI shared buffer: {error}")
                        })?;

                    let mut actual_byte_len = 0;
                    unsafe { buffer.Size(&mut actual_byte_len) }.map_err(|error| {
                        format!("Could not inspect the NDI shared buffer: {error}")
                    })?;
                    if actual_byte_len != byte_len as u64 {
                        return Err(
                            "WebView2 created an NDI shared buffer with an unexpected size."
                                .to_owned(),
                        );
                    }

                    let mut pointer = ptr::null_mut();
                    unsafe { buffer.Buffer(&mut pointer) }
                        .map_err(|error| format!("Could not map the NDI shared buffer: {error}"))?;
                    if pointer.is_null() {
                        return Err("WebView2 returned an empty NDI shared buffer.".to_owned());
                    }

                    let core = unsafe { webview.controller().CoreWebView2() }.map_err(|error| {
                        format!("Could not access the prompt WebView2 page: {error}")
                    })?;
                    let core = core.cast::<ICoreWebView2_17>().map_err(|error| {
                        format!("WebView2 shared buffers are unavailable: {error}")
                    })?;
                    let metadata = serde_json::json!({
                        "type": "eclyrics-ndi-frame-buffer",
                        "kind": kind.as_str(),
                        "frameSource": match frame_source {
                            NdiFrameSource::Controller => "controller",
                            NdiFrameSource::Prompt => "prompt",
                        },
                        "sessionId": session_id,
                        "width": FRAME_WIDTH,
                        "height": FRAME_HEIGHT,
                        "format": "uyvy",
                        "slotBytes": UYVY_FRAME_BYTE_LEN,
                        "slotCount": SLOT_COUNT,
                    })
                    .to_string();
                    let metadata: Vec<u16> = metadata.encode_utf16().chain(Some(0)).collect();
                    unsafe {
                        core.PostSharedBufferToScript(
                            &buffer,
                            COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_WRITE,
                            PCWSTR(metadata.as_ptr()),
                        )
                    }
                    .map_err(|error| {
                        format!("Could not share the NDI frame buffer with the prompt: {error}")
                    })?;

                    Ok(Self {
                        buffer: buffer.into_raw() as usize,
                        pointer: pointer as usize,
                        byte_len,
                        kind,
                        frame_source,
                        session_id,
                        read_lock: Mutex::new(()),
                        window: owner_window,
                    })
                })();
                let _ = sender.send(result);
            })
            .map_err(|error| format!("Could not prepare the NDI shared buffer: {error}"))?;

        receiver
            .recv_timeout(WEBVIEW_SETUP_TIMEOUT)
            .map_err(|_| "Timed out while preparing the NDI shared buffer.".to_owned())?
    }

    pub(crate) fn copy_frame(
        &self,
        expected_kind: OutputKind,
        expected_frame_source: NdiFrameSource,
        expected_session_id: &str,
        slot: usize,
    ) -> Result<Vec<u8>, String> {
        if self.kind != expected_kind
            || self.frame_source != expected_frame_source
            || self.session_id != expected_session_id
        {
            return Err("This NDI shared buffer belongs to a different output session.".to_owned());
        }
        if slot >= SLOT_COUNT {
            return Err("The NDI frame slot is invalid.".to_owned());
        }
        if self.byte_len != UYVY_FRAME_BYTE_LEN * SLOT_COUNT {
            return Err("The NDI shared buffer has an invalid size.".to_owned());
        }

        let _guard = self
            .read_lock
            .lock()
            .map_err(|_| "The NDI shared buffer is unavailable.".to_owned())?;
        let start = slot * UYVY_FRAME_BYTE_LEN;
        let pointer = (self.pointer as *const u8).wrapping_add(start);
        let source = unsafe { std::slice::from_raw_parts(pointer, UYVY_FRAME_BYTE_LEN) };
        Ok(source.to_vec())
    }

    pub(crate) fn kind(&self) -> OutputKind {
        self.kind
    }

    pub(crate) fn session_id(&self) -> &str {
        &self.session_id
    }

    pub(crate) fn frame_source(&self) -> NdiFrameSource {
        self.frame_source
    }
}

impl Drop for SharedFrameBuffer {
    fn drop(&mut self) {
        // WebView2 objects must be accessed on their UI thread. If the window is
        // already closing, keep the COM reference until process teardown instead
        // of releasing it from a worker thread.
        let buffer = std::mem::replace(&mut self.buffer, 0);
        if buffer == 0 {
            return;
        }
        let _ = self.window.with_webview(move |_| {
            let buffer = unsafe { ICoreWebView2SharedBuffer::from_raw(buffer as *mut _) };
            let _ = unsafe { buffer.Close() };
            drop(buffer);
        });
    }
}
