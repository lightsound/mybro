use std::{
    ffi::{CStr, c_void},
    sync::OnceLock,
};

use objc2::{
    msg_send,
    rc::Retained,
    runtime::{AnyClass, AnyObject, Sel},
};
use objc2_app_kit::NSView;
use objc2_foundation::NSString;

/// A system framework loaded on first use (`dlopen`). The generated WebKit
/// bindings link WebKit eagerly, so that first-use load is now a harmless
/// no-op retained while the migration is staged. The main-thread constraint
/// is preserved: loading WebKit on a background queue was seen never to
/// return.
struct Framework {
    path: &'static CStr,
    loaded: OnceLock<bool>,
}

impl Framework {
    const fn new(path: &'static CStr) -> Self {
        Self {
            path,
            loaded: OnceLock::new(),
        }
    }

    fn get(&self) -> bool {
        *self.loaded.get_or_init(|| {
            // SAFETY: loads a system framework; the handle is never closed.
            let loaded = !unsafe { libc::dlopen(self.path.as_ptr(), libc::RTLD_LAZY) }.is_null();
            if !loaded {
                log::error!("cannot load {}", self.path.to_string_lossy());
            }
            loaded
        })
    }
}

static WEBKIT: Framework = Framework::new(c"/System/Library/Frameworks/WebKit.framework/WebKit");

/// `objc_msgSend` as a bare function pointer, for the `forwarded_*` helpers
/// to transmute to the signature of the message they send.
const MSG_SEND: unsafe extern "C-unwind" fn() = objc2::ffi::objc_msgSend;

pub(crate) fn webkit() -> bool {
    WEBKIT.get()
}

pub(crate) fn class(name: &CStr) -> Option<&'static AnyClass> {
    AnyClass::get(name)
}

/// `object` as the AppKit view it is.
///
/// # Safety
///
/// `object` must be an `NSView`.
pub(super) const unsafe fn as_view(object: &AnyObject) -> &NSView {
    // SAFETY: the caller's guarantee.
    unsafe { &*std::ptr::from_ref::<AnyObject>(object).cast::<NSView>() }
}

pub(super) fn describe(object: &AnyObject) -> String {
    // SAFETY: every NSObject has a description.
    let description: Retained<NSString> = unsafe { msg_send![object, description] };
    description.to_string()
}

/// Makes a `WKWebView` transparent through the long-standing private KVC key
/// `drawsBackground`.
///
/// This is a deliberate, documented exception to mybro's documented-only
/// standard: it matches official NSH upstream behavior in
/// `nsh-platform-macos/src/native.rs` and has been stable since macOS 10.12.
/// KVC has no documented capability probe, and `respondsToSelector` is not
/// meaningful here because current WebKit exposes the implementation as the
/// underscored private property `_drawsBackground`, not as public selectors.
/// That property's presence is therefore used only as a forward-compatibility
/// guard: if WebKit removes the implementation, skip transparency instead of
/// raising `NSUnknownKeyException`. The residual risk that the property remains
/// but KVC lookup semantics change is accepted with the upstream exception.
pub(crate) fn set_draws_background_transparent(web: &AnyObject) {
    let available = class(c"WKWebView").is_some_and(|cls| {
        // SAFETY: class_getProperty is documented Objective-C runtime API. It
        // is used only as a presence probe for the private implementation that
        // the deliberate KVC exception below depends on.
        unsafe { !objc2::ffi::class_getProperty(cls, c"_drawsBackground".as_ptr()).is_null() }
    });
    if !available {
        log::warn!(
            "mybro/webview: WKWebView drawsBackground KVC key is unavailable; leaving the default opaque background"
        );
        return;
    }
    // SAFETY: NSObject's documented KVC entry point, used with the deliberate
    // private-key exception documented above. The value is an NSNumber bool.
    let no: Retained<AnyObject> =
        unsafe { msg_send![class(c"NSNumber").expect("Foundation"), numberWithBool: false] };
    // SAFETY: as above.
    let _: () = unsafe {
        msg_send![
            web,
            setValue: &*no,
            forKey: &*NSString::from_str("drawsBackground")
        ]
    };
}

/// Send a no-argument object-returning message without objc2's debug method
/// signature verification.
///
/// WebKit hands authentication challenges as a forwarding object whose class
/// does not directly implement the documented `NSURLAuthenticationChallenge`
/// methods, so verification reports a false "method not found" before the
/// runtime has a chance to forward the message.
///
/// # Safety
///
/// `selector` must name a no-argument selector that returns an object (or
/// nil) on `receiver`.
pub(super) unsafe fn forwarded_object(receiver: &AnyObject, selector: Sel) -> *mut AnyObject {
    // SAFETY: the caller guarantees this exact message signature.
    let send: unsafe extern "C-unwind" fn(&AnyObject, Sel) -> *mut AnyObject =
        unsafe { std::mem::transmute(MSG_SEND) };
    // SAFETY: the caller guarantees `receiver` answers `selector` with this
    // signature.
    unsafe { send(receiver, selector) }
}

/// The integer-returning counterpart of [`forwarded_object`].
///
/// # Safety
///
/// `selector` must name a no-argument selector that returns an `NSInteger`.
pub(super) unsafe fn forwarded_isize(receiver: &AnyObject, selector: Sel) -> isize {
    // SAFETY: the caller guarantees this exact message signature.
    let send: unsafe extern "C-unwind" fn(&AnyObject, Sel) -> isize =
        unsafe { std::mem::transmute(MSG_SEND) };
    // SAFETY: the caller guarantees `receiver` answers `selector` with this
    // signature.
    unsafe { send(receiver, selector) }
}

/// The one-argument class-message counterpart of [`forwarded_object`].
///
/// # Safety
///
/// `selector` must name a one-pointer-argument class selector that returns an
/// object (or nil).
pub(super) unsafe fn forwarded_class_object(
    receiver: &AnyClass,
    selector: Sel,
    argument: *mut c_void,
) -> *mut AnyObject {
    // SAFETY: the caller guarantees this exact message signature.
    let send: unsafe extern "C-unwind" fn(&AnyClass, Sel, *mut c_void) -> *mut AnyObject =
        unsafe { std::mem::transmute(MSG_SEND) };
    // SAFETY: the caller guarantees `receiver` answers `selector` with this
    // signature.
    unsafe { send(receiver, selector, argument) }
}
