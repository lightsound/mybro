use objc2::{rc::Retained, runtime::AnyObject};
use objc2_foundation::{NSError, NSString};

/// The error every extension-driven browser mutation is answered with.
/// MyBro's extension integration is read-only over the existing browser by
/// design: extension code can observe the tab model but must never drive
/// navigation, history, zoom or pixel capture of tabs that already exist. The
/// one deliberate exception is `tabs.create` — it opens a new tab through the
/// browser shell's own creation path (see `open_new_tab`), never mutates an
/// existing one, and is correlated end-to-end so WebKit's completion resolves
/// only for a tab that really exists. Simply omitting the mutation methods of
/// `WKWebExtensionTab` is not enough, because WebKit documents a direct
/// `WKWebView` fallback for the navigation/reload/zoom methods when the
/// adapter does not implement them — and this adapter vends its real web view
/// through `webViewForWebExtensionContext:`. Implementing them as explicit
/// denials closes that fallback: WebKit calls the method, the completion
/// handler answers with this error, the extension API promise rejects and the
/// browser is never touched.
fn mutation_denied_error() -> Retained<NSError> {
    // SAFETY: documented public NSError construction; the domain is a static
    // string and NSError copies it.
    NSError::new(1, &NSString::from_str("MyBroWebExtensionMutationDenied"))
}

/// Answers one mutation completion handler with the denial error. The
/// documented contract for these methods requires the completion handler to
/// be called exactly once.
pub(super) fn deny_browser_mutation(completion: &block2::Block<dyn Fn(*mut AnyObject)>) {
    let error = mutation_denied_error();
    completion.call((&*error as *const NSError as *mut AnyObject,));
}

/// Answers the snapshot completion handler with no image and the denial
/// error. Capturing the visible tab is an exfiltration surface rather than a
/// mutation, but it is closed for the same reason: the documented fallback
/// would otherwise read pixel content straight out of the real web view.
pub(super) fn deny_snapshot_capture(
    completion: &block2::Block<dyn Fn(*mut AnyObject, *mut AnyObject)>,
) {
    let error = mutation_denied_error();
    completion.call((
        std::ptr::null_mut(),
        &*error as *const NSError as *mut AnyObject,
    ));
}
