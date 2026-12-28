//! Best-effort viewport snapshots behind the sleep-wake thumbnail
//! placeholder: WebKit's documented
//! `takeSnapshotWithConfiguration:completionHandler:` on an already-live web
//! view, encoded as a bounded JPEG and written through the thumbnails store.
//!
//! Everything here is fire-and-forget by design. A capture that fails, comes
//! back empty, exceeds its byte bound or loses the generation race is
//! dropped with at most a log line: the placeholder is a visual nicety,
//! never a correctness dependency, and no error channel exists because the
//! browser shell never acts on one.

use std::cell::Cell;

use dispatch2::DispatchQueue;
use objc2::{MainThreadMarker, msg_send, rc::Retained, runtime::AnyObject};
use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage, NSImageCompressionFactor};
use objc2_foundation::{NSDictionary, NSError, NSNumber};
use objc2_web_kit::WKSnapshotConfiguration;

use super::as_view;
use crate::thumbnails;

/// The widest a stored thumbnail ever is, in points. WebKit computes the
/// height from the rect's aspect ratio, so this single bound shapes both
/// dimensions of an ordinary viewport capture. Placeholder use is a few
/// hundred milliseconds of reload continuity; archival fidelity is not the
/// product goal.
const MAX_SNAPSHOT_WIDTH: f64 = 480.0;

/// JPEG compression factor in the documented `NSImageCompressionFactor`
/// property scale: small files at a quality a transient placeholder can
/// afford.
const JPEG_COMPRESSION_FACTOR: f64 = 0.6;

// What one snapshot completion carries: the captured image, or WebKit's
// failure. Both objects cross the completion boundary inside the Send
// wrapper below and are only ever accessed on the main thread — the failure
// log reads the error's description there, never inside the completion.
enum SnapshotOutcome {
    Image(Retained<NSImage>),
    Failed(Option<Retained<NSError>>),
}

struct SendableSnapshotOutcome {
    outcome: SnapshotOutcome,
}

impl SendableSnapshotOutcome {
    /// Recovers the retained outcome. The marker is the proof that access
    /// happens on the main thread.
    fn into_main_thread(self, _mtm: MainThreadMarker) -> SnapshotOutcome {
        self.outcome
    }
}

// SAFETY: both objects are immutable capture results; no mutable API is
// exposed or called, no object access occurs off the main thread,
// retain/release is thread-safe, and the only extraction path requires a
// MainThreadMarker proof. This mirrors the content-blocking rule-list
// transport exactly.
unsafe impl Send for SendableSnapshotOutcome {}

/// The width in points the snapshot is taken at: the view's own width,
/// capped. Degenerate widths (hidden or zero-sized views) capture nothing.
fn snapshot_width(web: &AnyObject) -> Option<f64> {
    // SAFETY: a WKWebView is an NSView, as creation established.
    let width = unsafe { as_view(web) }.bounds().size.width;
    (width >= 2.0).then(|| width.min(MAX_SNAPSHOT_WIDTH))
}

/// JPEG bytes of one captured image through AppKit's documented conversion
/// chain: `NSImage`'s TIFF representation decoded as a bitmap rep, then
/// encoded as JPEG at the fixed compression factor. Every step can fail for
/// exotic images; failure means no thumbnail, never a panic or a partial
/// write.
fn jpeg_bytes(image: &NSImage) -> Option<Vec<u8>> {
    let tiff = image.TIFFRepresentation()?;
    let rep = NSBitmapImageRep::imageRepWithData(&tiff)?;
    let factor = NSNumber::new_f64(JPEG_COMPRESSION_FACTOR);
    // SAFETY: an immutable AppKit constant, as upstream reads them.
    let compression_key = unsafe { NSImageCompressionFactor };
    let properties =
        NSDictionary::from_slices(&[compression_key], &[AsRef::<AnyObject>::as_ref(&*factor)]);
    // SAFETY: the property dictionary carries exactly the documented
    // compression-factor number key AppKit defines for JPEG encoding.
    let data = unsafe {
        rep.representationUsingType_properties(NSBitmapImageFileType::JPEG, &properties)
    }?;
    Some(data.to_vec())
}

/// The main-thread tail of one capture: generation check, conversion,
/// bounded validation and the atomic write. A stale completion — an older
/// capture finishing after a newer one started, or after close removed the
/// file — ends here without touching the filesystem.
fn finish_thumbnail(
    image: &NSImage,
    tab_id: &str,
    data_dir: &str,
    generation: u64,
    _mtm: MainThreadMarker,
) {
    if thumbnails::capture_generation(tab_id) != generation {
        return;
    }
    let Some(jpeg) = jpeg_bytes(image) else {
        log::warn!("mybro/webview: thumbnail capture did not convert to JPEG");
        return;
    };
    if let Err(error) = thumbnails::write_thumbnail(data_dir, tab_id, &jpeg) {
        log::warn!("mybro/webview: thumbnail capture not written: {error}");
    }
}

/// The main-thread failure tail: the error's description is read here — the
/// only thread where object access is sound — never inside the completion.
/// The log is unconditional on generation: a snapshot failure is WebKit
/// implementation evidence even for a capture nobody waits for any more.
fn log_snapshot_failure(error: Option<Retained<NSError>>) {
    let description = error.map_or_else(
        || "no error object".to_owned(),
        |e| e.localizedDescription().to_string(),
    );
    log::warn!("mybro/webview: thumbnail snapshot failed: {description}");
}

fn finish_outcome(
    outcome: SnapshotOutcome,
    tab_id: &str,
    data_dir: &str,
    generation: u64,
    mtm: MainThreadMarker,
) {
    match outcome {
        SnapshotOutcome::Image(image) => {
            finish_thumbnail(&image, tab_id, data_dir, generation, mtm)
        }
        SnapshotOutcome::Failed(error) => log_snapshot_failure(error),
    }
}

fn finish_or_dispatch(outcome: SnapshotOutcome, tab_id: String, data_dir: String, generation: u64) {
    if let Some(mtm) = MainThreadMarker::new() {
        finish_outcome(outcome, &tab_id, &data_dir, generation, mtm);
        return;
    }
    let outcome = SendableSnapshotOutcome { outcome };
    DispatchQueue::main().exec_async(move || {
        dispatch2::run_on_main(move |mtm| {
            finish_outcome(
                outcome.into_main_thread(mtm),
                &tab_id,
                &data_dir,
                generation,
                mtm,
            );
        });
    });
}

/// Starts one fire-and-forget snapshot of the page currently displayed in
/// `web`. The tab id is validated before it can become a file name; incognito
/// refusal happens in the command layer before this is ever reached, and the
/// completion applies only while its generation is still the tab's current
/// one. The completion reports at most once even if a WebKit regression ever
/// invoked the block again.
pub(super) fn capture_thumbnail(web: &AnyObject, tab_id: &str, data_dir: Option<&str>) {
    if thumbnails::validate_tab_id(tab_id).is_err() {
        log::warn!("mybro/webview: ignored captureThumbnail with invalid tab id");
        return;
    }
    let Some(data_dir) = data_dir else {
        return;
    };
    let Some(width) = snapshot_width(web) else {
        return;
    };
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let generation = thumbnails::next_capture_generation(tab_id);
    // SAFETY: `+new` is NSObject's documented construction API for this
    // MainThreadOnly type, and `mtm` proves the main thread.
    let config = unsafe { WKSnapshotConfiguration::new(mtm) };
    let width_number = NSNumber::new_f64(width);
    // SAFETY: snapshotWidth is the documented width-in-points property; the
    // null rect default means the view's bounds are captured.
    unsafe { config.setSnapshotWidth(Some(&width_number)) };
    let tab_id = tab_id.to_owned();
    let data_dir = data_dir.to_owned();
    let reported = Cell::new(false);
    let done = block2::RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
        if reported.replace(true) {
            log::error!("mybro/webview: ignored repeated takeSnapshot completion");
            return;
        }
        // SAFETY: WebKit's completion contract says a non-null pointer is a
        // live object for the duration of the callback; retain is thread-safe
        // and is the only object interaction here — every other access waits
        // for the main thread inside the outcome transport.
        let outcome = match unsafe { Retained::retain(image) } {
            Some(image) => SnapshotOutcome::Image(image),
            // SAFETY: as for `image` above.
            None => SnapshotOutcome::Failed(unsafe { Retained::retain(error) }),
        };
        finish_or_dispatch(outcome, tab_id.clone(), data_dir.clone(), generation);
    });
    // SAFETY: WebKit's documented takeSnapshotWithConfiguration:completionHandler:
    // (macOS 10.15+). The configuration bounds the width and leaves the rect
    // at its documented default of the view's bounds.
    unsafe {
        let _: () = msg_send![
            web,
            takeSnapshotWithConfiguration: &*config,
            completionHandler: &*done
        ];
    }
}
