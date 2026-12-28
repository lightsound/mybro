//! Old-style KVO observer of one web view's documented `URL`, `title`,
//! `estimatedProgress`, `cameraCaptureState` and `microphoneCaptureState`
//! properties, plus the registration helper.

use std::ffi::c_void;

use objc2::{
    ClassType as _, DefinedClass as _, MainThreadMarker, MainThreadOnly, define_class, msg_send,
    rc::{Retained, Weak},
    runtime::{AnyClass, AnyObject},
    sel,
};
use objc2_foundation::{NSKeyValueObservingOptions, NSObject, NSObjectProtocol, NSString};

use super::handler::MyBroWebHandler;
use super::media_capture::capture_property_available;
use super::navigation_state::web_loading;

/// The context of mybro's own KVO registrations. Using this observer class's
/// address keeps it distinct from observations a superclass or WebKit makes.
fn mybro_kvo_context() -> *mut c_void {
    std::ptr::from_ref::<AnyClass>(MyBroWebObserver::class()) as *mut c_void
}

pub(super) struct MyBroWebObserverIvars {
    /// The handler is owned by the component state, not by this observer.
    /// Keeping it weak means webview -> observer (if KVO retains observers)
    /// never becomes a cycle, and the observer is inert after teardown.
    handler: Weak<MyBroWebHandler>,
}

define_class!(
    /// Old-style KVO observer for the documented `URL`, `title`,
    /// `estimatedProgress`, `cameraCaptureState` and `microphoneCaptureState`
    /// properties of the component's `WKWebView`.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = MyBroWebObserverIvars]
    #[name = "MyBroWebObserver"]
    pub(super) struct MyBroWebObserver;

    unsafe impl NSObjectProtocol for MyBroWebObserver {}

    impl MyBroWebObserver {
        #[unsafe(method(observeValueForKeyPath:ofObject:change:context:))]
        fn observe_value(
            &self,
            key_path: Option<&NSString>,
            object: Option<&AnyObject>,
            change: Option<&AnyObject>,
            context: *mut c_void,
        ) {
            if context != mybro_kvo_context() {
                // SAFETY: unrecognized KVO contexts belong to the superclass,
                // as documented for old-style key-value observation.
                unsafe {
                    let _: () = msg_send![
                        super(self),
                        observeValueForKeyPath: key_path,
                        ofObject: object,
                        change: change,
                        context: context
                    ];
                }
                return;
            }
            let Some(web) = object else { return };
            let Some(handler) = self.ivars().handler.load() else {
                return;
            };
            match key_path.map(ToString::to_string).as_deref() {
                Some("estimatedProgress") => handler.emit_progress(web),
                Some("cameraCaptureState" | "microphoneCaptureState") => {
                    handler.emit_media_capture(web);
                }
                _ => handler.emit_navigation_state(web, web_loading(web)),
            }
        }
    }
);

impl MyBroWebObserver {
    pub(super) fn new(
        mtm: MainThreadMarker,
        handler: &Retained<MyBroWebHandler>,
    ) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(MyBroWebObserverIvars {
            handler: Weak::from(handler),
        });
        // SAFETY: NSObject's designated initializer.
        unsafe { msg_send![super(this), init] }
    }
}

/// Registers or removes old-style KVO for the `WKWebView` properties WebKit
/// documents as KVO-compliant and relevant here: `URL`, `title`,
/// `estimatedProgress`, and — when the object implements them —
/// `cameraCaptureState` and `microphoneCaptureState`.
pub(super) fn set_web_observation(web: &AnyObject, observer: &MyBroWebObserver, add: bool) {
    // Capture-state KVO arrived later than the base WKWebView surface. A KVO
    // registration for a key the object does not know raises an Objective-C
    // exception, so each capture key has its own documented selector probe;
    // older WebKit simply never registers either direction and stays inert.
    let camera_capture = capture_property_available(web, sel!(cameraCaptureState));
    let microphone_capture = capture_property_available(web, sel!(microphoneCaptureState));
    for (key_path, available) in [
        ("URL", true),
        ("title", true),
        ("estimatedProgress", true),
        ("cameraCaptureState", camera_capture),
        ("microphoneCaptureState", microphone_capture),
    ] {
        if !available {
            continue;
        }
        let key_path = NSString::from_str(key_path);
        if add {
            // SAFETY: documented NSObject KVO registration. Removal uses the same
            // observer, key path, availability predicate and context as
            // registration, before the webview and observer are dropped.
            let _: () = unsafe {
                msg_send![
                    web,
                    addObserver: observer,
                    forKeyPath: &*key_path,
                    options: NSKeyValueObservingOptions::New,
                    context: mybro_kvo_context()
                ]
            };
        } else {
            // SAFETY: as above.
            let _: () = unsafe {
                msg_send![
                    web,
                    removeObserver: observer,
                    forKeyPath: &*key_path,
                    context: mybro_kvo_context()
                ]
            };
        }
    }
}
