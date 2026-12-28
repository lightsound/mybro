//! Media-capture state conversion, availability probing and event de-duplication
//! for one `WKWebView`. The conversion and de-duplication are pure so their exact
//! state contract is unit-testable without creating a webview.

use nsh_core::JsonValue;
use objc2::{
    msg_send,
    runtime::{AnyObject, Bool, Sel},
    sel,
};
use objc2_web_kit::WKMediaCaptureState;
use serde_json::json;

/// One combined capture snapshot. `true` means in use, including WebKit's
/// Active and Muted states and any nonzero state a future WebKit adds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct MediaCapture {
    camera: bool,
    microphone: bool,
}

/// `WKMediaCaptureStateNone` is zero; every other documented or future nonzero
/// state still represents capture owned by the page and therefore counts as in use.
pub(super) const fn capture_state_in_use(state: isize) -> bool {
    state != 0
}

pub(super) const fn capture_snapshot(camera_state: isize, microphone_state: isize) -> MediaCapture {
    MediaCapture {
        camera: capture_state_in_use(camera_state),
        microphone: capture_state_in_use(microphone_state),
    }
}

impl MediaCapture {
    pub(super) fn payload(self) -> JsonValue {
        json!({ "camera": self.camera, "microphone": self.microphone })
    }
}

/// The last combined snapshot emitted for one component. KVO reports the two
/// properties independently; suppressing an unchanged combined payload keeps a
/// simultaneous camera+microphone transition from becoming two reports.
#[derive(Default)]
pub(super) struct MediaCaptureDeduper {
    last: Option<MediaCapture>,
}

impl MediaCaptureDeduper {
    pub(super) fn payload(
        &mut self,
        camera_state: isize,
        microphone_state: isize,
    ) -> Option<JsonValue> {
        let next = capture_snapshot(camera_state, microphone_state);
        if self.last == Some(next) {
            return None;
        }
        self.last = Some(next);
        Some(next.payload())
    }
}

/// Whether this WebKit object implements a documented capture-state property.
/// Registering KVO for a missing key raises an Objective-C exception, so older
/// WebKit versions must be silent/inert rather than reaching registration.
pub(super) fn capture_property_available(web: &AnyObject, selector: Sel) -> bool {
    // SAFETY: NSObject's documented respondsToSelector:, with the selector of
    // the documented WKWebView capture-state property being probed.
    let responds: Bool = unsafe { msg_send![web, respondsToSelector: selector] };
    responds.as_bool()
}

fn camera_capture_state(web: &AnyObject) -> Option<WKMediaCaptureState> {
    if !capture_property_available(web, sel!(cameraCaptureState)) {
        return None;
    }
    // SAFETY: the availability probe above established this documented
    // WKWebView property getter (KVO-compliant per WebKit's headers). The
    // generated enum has exactly the property's NSInteger representation.
    Some(unsafe { msg_send![web, cameraCaptureState] })
}

fn microphone_capture_state(web: &AnyObject) -> Option<WKMediaCaptureState> {
    if !capture_property_available(web, sel!(microphoneCaptureState)) {
        return None;
    }
    // SAFETY: the availability probe above established this documented
    // WKWebView property getter (KVO-compliant per WebKit's headers). The
    // generated enum has exactly the property's NSInteger representation.
    Some(unsafe { msg_send![web, microphoneCaptureState] })
}

/// The raw `NSInteger` values of both capture states, zero for a property an
/// older WebKit does not implement. Callers still only observe keys whose own
/// availability probe succeeded; zero here is the inert fallback, not a claim
/// that unsupported WebKit reports None.
pub(super) fn capture_states(web: &AnyObject) -> (isize, isize) {
    (
        camera_capture_state(web).map_or(0, |state| state.0),
        microphone_capture_state(web).map_or(0, |state| state.0),
    )
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{MediaCaptureDeduper, capture_snapshot, capture_state_in_use};

    #[test]
    fn every_nonzero_capture_state_counts_as_in_use() {
        assert!(!capture_state_in_use(0));
        assert!(capture_state_in_use(1));
        assert!(capture_state_in_use(2));
        assert!(capture_state_in_use(99));
        assert!(capture_state_in_use(-1));
    }

    #[test]
    fn capture_snapshot_converts_each_device_independently() {
        assert_eq!(
            capture_snapshot(0, 2).payload(),
            json!({ "camera": false, "microphone": true })
        );
        assert_eq!(
            capture_snapshot(1, 0).payload(),
            json!({ "camera": true, "microphone": false })
        );
        assert_eq!(
            capture_snapshot(99, -1).payload(),
            json!({ "camera": true, "microphone": true })
        );
        assert_eq!(
            capture_snapshot(0, 0).payload(),
            json!({ "camera": false, "microphone": false })
        );
    }

    #[test]
    fn deduper_suppresses_only_unchanged_combined_payloads() {
        let mut deduper = MediaCaptureDeduper::default();
        assert_eq!(
            deduper.payload(0, 0),
            Some(json!({ "camera": false, "microphone": false }))
        );
        assert_eq!(deduper.payload(0, 0), None);

        assert_eq!(
            deduper.payload(1, 1),
            Some(json!({ "camera": true, "microphone": true }))
        );
        // This is the simultaneous-transition case: the second KVO callback
        // observes the same combined snapshot as the first and makes no event.
        assert_eq!(deduper.payload(1, 1), None);

        assert_eq!(
            deduper.payload(1, 0),
            Some(json!({ "camera": true, "microphone": false }))
        );
        assert_eq!(
            deduper.payload(0, 0),
            Some(json!({ "camera": false, "microphone": false }))
        );
    }
}
