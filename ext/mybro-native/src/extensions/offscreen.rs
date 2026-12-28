//! `chrome.offscreen` hosting: one hidden extension page per extension,
//! created from the context's own webViewConfiguration so runtime messaging
//! reaches it natively — Lilo's measured design, re-implemented. WebKit
//! knows no offscreen namespace at all (probe-measured absence, annex M0),
//! so the browser owns the whole surface: creation resolves only when the
//! document's navigation finishes (a message sent right after reaches it),
//! the hidden page runs unthrottled through the preference keys Lilo
//! measures as required, and clipboard access keys on the manifest's own
//! declaration because WebKit drops unknown permissions silently at parse.

use std::cell::RefCell;
use std::collections::HashMap;

use objc2::{MainThreadOnly, define_class, msg_send, rc::Retained, runtime::AnyObject, sel};
use objc2_foundation::{NSObject, NSObjectProtocol, NSRect, NSString};

use super::webkit_types::WKWebExtensionContext;

struct OffscreenDocument {
    web_view: Retained<AnyObject>,
    /// Retained: navigationDelegate is weak in WebKit, so the document owns
    /// its delegate for the webview's lifetime.
    #[expect(dead_code, reason = "held for its lifetime, never read")]
    delegate: Retained<MyBroOffscreenDelegate>,
    /// Retained with the document: the webview's world is valid exactly as
    /// long as the context that vended it. Teardown rides the unload hook
    /// (every install/update/disable transition routes through it), so no
    /// identity comparison at creation is needed — the document is always
    /// already gone by then (Lilo's rule, different mechanism).
    #[expect(dead_code, reason = "held for its lifetime, never read")]
    context: Retained<WKWebExtensionContext>,
    url: String,
}

thread_local! {
    static DOCUMENTS: RefCell<HashMap<String, OffscreenDocument>> = RefCell::new(HashMap::new());
    /// Webview-keyed in-flight creations: the navigation delegate resolves
    /// the deferred channel reply through these.
    static PENDING_LOADS: RefCell<HashMap<usize, (usize, f64)>> = RefCell::new(HashMap::new());
}

fn web_view_key(web_view: &AnyObject) -> usize {
    std::ptr::from_ref::<AnyObject>(web_view) as usize
}

/// The getContexts survey reads live state, so the `OFFSCREEN_DOCUMENT` entry
/// appears and vanishes with the document itself.
pub(super) fn document_present(extension_id: &str) -> Option<String> {
    DOCUMENTS.with(|slot| {
        slot.borrow()
            .get(extension_id)
            .map(|document| document.url.clone())
    })
}

fn finish_load(web_view: &AnyObject, outcome: Result<serde_json::Value, String>) {
    let key = web_view_key(web_view);
    let pending = PENDING_LOADS.with(|slot| slot.borrow_mut().remove(&key));
    if let Some((channel, call_id)) = pending {
        super::native_channel::reply_on_channel(channel, call_id, outcome);
    }
}

/// Extension unload/reload closes the document outright — Lilo's rule: the
/// context that vended it is gone, so nothing about it stays valid. Called
/// before the context unload so the webview tears down while the world that
/// hosted it still exists.
pub(super) fn close_for_extension(extension_id: &str) {
    close_document(extension_id);
}

fn close_document(extension_id: &str) {
    let removed = DOCUMENTS.with(|slot| slot.borrow_mut().remove(extension_id));
    if let Some(document) = removed {
        {
            let nil = std::ptr::null::<AnyObject>();
            // SAFETY: the webview is a live WKWebView owned by the document;
            // clearing delegates and stopping the load is documented teardown.
            let _: () = unsafe { msg_send![&*document.web_view, setNavigationDelegate: nil] };
            // SAFETY: as above.
            let _: () = unsafe { msg_send![&*document.web_view, setUIDelegate: nil] };
            // SAFETY: as above.
            let _: () = unsafe { msg_send![&*document.web_view, stopLoading] };
        }
        finish_load(
            &document.web_view,
            Err("the offscreen document was closed".to_owned()),
        );
    }
}

fn close_by_web_view(web_view: &AnyObject) {
    let extension_id = DOCUMENTS.with(|slot| {
        slot.borrow()
            .iter()
            .find(|(_, document)| std::ptr::eq(&raw const *document.web_view, web_view))
            .map(|(id, _)| id.clone())
    });
    if let Some(extension_id) = extension_id {
        close_document(&extension_id);
    }
}

pub(crate) struct MyBroOffscreenDelegateIvars;

define_class!(
    /// Navigation and UI delegate of one offscreen document: load completion
    /// resolves the deferred createDocument reply, and the document's own
    /// endings (process termination, window.close) close it as Chrome does.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = MyBroOffscreenDelegateIvars]
    #[name = "MyBroOffscreenDelegate"]
    pub(crate) struct MyBroOffscreenDelegate;

    unsafe impl NSObjectProtocol for MyBroOffscreenDelegate {}

    impl MyBroOffscreenDelegate {
        #[unsafe(method(webView:didFinishNavigation:))]
        fn did_finish(&self, web_view: &AnyObject, _navigation: &AnyObject) {
            finish_load(web_view, Ok(serde_json::json!({ "ok": true })));
        }

        #[unsafe(method(webView:didFailNavigation:withError:))]
        fn did_fail(&self, web_view: &AnyObject, _navigation: &AnyObject, error: &AnyObject) {
            finish_load(web_view, Err(error_description(error)));
        }

        #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
        fn did_fail_provisional(&self, web_view: &AnyObject, _navigation: &AnyObject, error: &AnyObject) {
            finish_load(web_view, Err(error_description(error)));
        }

        #[unsafe(method(webViewWebContentProcessDidTerminate:))]
        fn process_died(&self, web_view: &AnyObject) {
            close_by_web_view(web_view);
        }

        #[unsafe(method(webViewDidClose:))]
        fn view_closed(&self, web_view: &AnyObject) {
            close_by_web_view(web_view);
        }
    }
);

impl MyBroOffscreenDelegate {
    fn new(mtm: objc2::MainThreadMarker) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(MyBroOffscreenDelegateIvars {});
        // SAFETY: NSObject's designated initializer on a newly allocated object.
        unsafe { msg_send![super(this), init] }
    }
}

fn error_description(error: &AnyObject) -> String {
    // SAFETY: the error is a live NSError vended by the delegate call;
    // localizedDescription is its documented NSString property.
    let description: Option<Retained<NSString>> = unsafe { msg_send![error, localizedDescription] };
    description.map_or_else(
        || "the offscreen document failed to load".to_owned(),
        |value| value.to_string(),
    )
}

/// Reads the manifest's declared permissions through the extension object,
/// exactly as Lilo does: WebKit drops unknown permissions at grant time, but
/// the manifest representation keeps them, and the browser-owned clipboard
/// gate needs the declaration rather than the enforceable subset.
pub(super) fn manifest_has_permission(extension: &AnyObject, permission: &str) -> bool {
    // SAFETY: extension is a live WKWebExtension; manifest is its
    // documented NSDictionary representation.
    let manifest: Option<Retained<AnyObject>> = unsafe { msg_send![extension, manifest] };
    let Some(manifest) = manifest else {
        return false;
    };
    let key = NSString::from_str("permissions");
    // SAFETY: as above.
    let permissions: Option<Retained<AnyObject>> =
        unsafe { msg_send![&*manifest, objectForKey: &*key] };
    let Some(permissions) = permissions else {
        return false;
    };
    // SAFETY: as above.
    let count: usize = unsafe { msg_send![&*permissions, count] };
    for index in 0..count {
        // SAFETY: `permissions` is the live array read above and `index` is below
        // its count.
        let entry: Option<Retained<AnyObject>> =
            unsafe { msg_send![&*permissions, objectAtIndex: index] };
        if let Some(entry) = entry {
            // SAFETY: `entry` is a live element of that array; description exists on
            // every NSObject.
            let text: Option<Retained<NSString>> = unsafe { msg_send![&*entry, description] };
            if text.is_some_and(|value| value.to_string() == permission) {
                return true;
            }
        }
    }
    false
}

/// Applies one boolean preference key behind its setter's respondsToSelector
/// guard: a WebKit without the key degrades rather than crashing (Lilo's
/// rule for every private surface), and KVC is never attempted unguarded
/// because an unknown key throws.
fn apply_bool_key(preferences: &AnyObject, key: &str, setter: objc2::runtime::Sel, value: bool) {
    // SAFETY: preferences is a live WKPreferences; the selector probes
    // and the KVC write target exactly the key the setter names.
    let responds: bool = unsafe { msg_send![preferences, respondsToSelector: setter] };
    if !responds {
        super::trace(&format!("offscreen: no setter for {key}"));
        return;
    }
    let Some(number_class) = crate::webview::class(c"NSNumber") else {
        return;
    };
    // SAFETY: as above.
    let number: Option<Retained<AnyObject>> =
        unsafe { msg_send![number_class, numberWithBool: value] };
    if let Some(number) = number {
        let key_string = NSString::from_str(key);
        // SAFETY: the respondsToSelector: check above proved the key exists, so
        // the KVC write cannot throw; `number` and `key_string` are live.
        let _: () = unsafe { msg_send![preferences, setValue: &*number, forKey: &*key_string] };
    }
}

/// Copies the configuration's preferences and applies the keys Lilo measures
/// as required for a hidden extension page. The copy replaces the object on
/// the configuration first because preference objects can be shared across
/// the controller's views — writes to the shared one would leak into every
/// extension view of the profile (Lilo's measured warning).
fn prepare_preferences(configuration: &AnyObject, clipboard: bool) {
    // SAFETY: configuration is a live WKWebViewConfiguration; preferences
    // is its documented property and copy the documented NSCopying method.
    let preferences: Option<Retained<AnyObject>> = unsafe { msg_send![configuration, preferences] };
    let Some(preferences) = preferences else {
        return;
    };
    // SAFETY: as above.
    let copied: Option<Retained<AnyObject>> = unsafe { msg_send![&*preferences, copy] };
    let Some(copied) = copied else {
        return;
    };
    // The view is never in a window, so its page counts as hidden: it
    // runs at full speed, as WebKit's own background and offscreen pages
    // do — Lilo's measured note. Public since macOS 14 (None = 2 in the
    // documented enum order Suspend/Throttle/None), still responds-guarded
    // because nothing older knows the selector.
    let scheduling_selector = sel!(setInactiveSchedulingPolicy:);
    // SAFETY: `copied` is the live copy made above; respondsToSelector: is
    // NSObject's.
    let scheduling_responds: bool =
        unsafe { msg_send![&*copied, respondsToSelector: scheduling_selector] };
    if scheduling_responds {
        // SAFETY: guarded by the respondsToSelector: check just above; 2 is the
        // documented None policy.
        let _: () = unsafe { msg_send![&*copied, setInactiveSchedulingPolicy: 2usize] };
    } else {
        super::trace("offscreen: no inactiveSchedulingPolicy setter");
    }
    apply_bool_key(
        &copied,
        "hiddenPageDOMTimerThrottlingEnabled",
        sel!(_setHiddenPageDOMTimerThrottlingEnabled:),
        false,
    );
    apply_bool_key(
        &copied,
        "pageVisibilityBasedProcessSuppressionEnabled",
        sel!(_setPageVisibilityBasedProcessSuppressionEnabled:),
        false,
    );
    if clipboard {
        apply_bool_key(&copied, "DOMPasteAllowed", sel!(_setDOMPasteAllowed:), true);
        apply_bool_key(
            &copied,
            "javaScriptCanAccessClipboard",
            sel!(_setJavaScriptCanAccessClipboard:),
            true,
        );
    }
    // SAFETY: setPreferences: is the documented setter of the live
    // configuration, given the live copy.
    let _: () = unsafe { msg_send![configuration, setPreferences: &*copied] };
}

/// Resolves the document url against the extension's base url with Lilo's
/// validation: scheme and host must stay inside the extension, so no
/// extension page reaches the web through the offscreen surface.
fn resolve_document_url(context: &AnyObject, path: &str) -> Option<Retained<AnyObject>> {
    // SAFETY: context is a live WKWebExtensionContext; baseURL is its
    // documented NSURL property, and the NSURL relative-resolution
    // initializers are documented Foundation API.
    let base: Option<Retained<AnyObject>> = unsafe { msg_send![context, baseURL] };
    let base = base?;
    let url_class = crate::webview::class(c"NSURL")?;
    let path_string = NSString::from_str(path);
    // SAFETY: as above.
    let resolved: Option<Retained<AnyObject>> =
        unsafe { msg_send![url_class, URLWithString: &*path_string, relativeToURL: &*base] };
    let resolved = resolved?;
    // SAFETY: as above.
    let resolved_scheme: Option<Retained<NSString>> = unsafe { msg_send![&*resolved, scheme] };
    // SAFETY: `resolved` is the live NSURL built above; host is its documented
    // nullable property.
    let base_scheme: Option<Retained<NSString>> = unsafe { msg_send![&*base, scheme] };
    // SAFETY: `base` is the live base URL read above; host is its documented
    // nullable property.
    let resolved_host: Option<Retained<NSString>> = unsafe { msg_send![&*resolved, host] };
    // SAFETY: as above.
    let base_host: Option<Retained<NSString>> = unsafe { msg_send![&*base, host] };
    match (resolved_scheme, base_scheme, resolved_host, base_host) {
        (Some(rs), Some(bs), Some(rh), Some(bh))
            if rs.to_string() == bs.to_string() && rh.to_string() == bh.to_string() =>
        {
            // SAFETY: absoluteURL is the live NSURL's documented property.
            let absolute: Option<Retained<AnyObject>> =
                unsafe { msg_send![&*resolved, absoluteURL] };
            absolute
        }
        _ => None,
    }
}

/// One synchronous method answer, sent through the same deferred-reply path
/// the asynchronous creation uses, so every offscreen reply has exactly one
/// shape.
fn answer(channel: usize, id: f64, outcome: Result<serde_json::Value, String>) {
    super::native_channel::reply_on_channel(channel, id, outcome);
}

/// The context's web view configuration, prepared for an offscreen document.
fn document_configuration(
    context: &AnyObject,
    extension: &AnyObject,
) -> Result<Retained<AnyObject>, String> {
    // SAFETY: every object touched here is a live documented-property
    // product of the context; the selectors used beyond documentation are
    // each behind respondsToSelector guards in their own helpers.
    let configuration: Option<Retained<AnyObject>> =
        unsafe { msg_send![context, webViewConfiguration] };
    let Some(configuration) = configuration else {
        return Err("the context exposes no webViewConfiguration".to_owned());
    };
    // Lilo's CSP-mode reset: WebKit's extension CSP mode filters every
    // frame's policy in the view, diverging from Chrome, which refuses
    // those policies at the manifest instead. Guarded, optional.
    let csp_selector = sel!(_setContentSecurityPolicyModeForExtension:);
    // SAFETY: `configuration` is the live configuration vended above;
    // respondsToSelector: is NSObject's.
    let responds: bool = unsafe { msg_send![&*configuration, respondsToSelector: csp_selector] };
    if responds {
        // SAFETY: guarded by the respondsToSelector: check just above.
        let _: () = unsafe {
            msg_send![&*configuration, _setContentSecurityPolicyModeForExtension: 0usize]
        };
    }
    let clipboard = manifest_has_permission(extension, "clipboardRead")
        || manifest_has_permission(extension, "clipboardWrite");
    prepare_preferences(&configuration, clipboard);
    Ok(configuration)
}

/// A detached web view for an offscreen document, with the delegate that
/// reports its first navigation.
fn document_view(
    configuration: &AnyObject,
    mtm: objc2::MainThreadMarker,
) -> Result<(Retained<AnyObject>, Retained<MyBroOffscreenDelegate>), String> {
    let Some(web_view_class) = crate::webview::class(c"WKWebView") else {
        return Err("WKWebView is unavailable".to_owned());
    };
    let zero_frame = NSRect::ZERO;
    let web_view: Retained<AnyObject> = {
        // SAFETY: `web_view_class` is the WKWebView class looked up above.
        let alloc: objc2::rc::Allocated<AnyObject> = unsafe { msg_send![web_view_class, alloc] };
        // SAFETY: WKWebView's documented initializer, consuming the allocation
        // above with the live configuration.
        unsafe { msg_send![alloc, initWithFrame: zero_frame, configuration: configuration] }
    };
    let delegate = MyBroOffscreenDelegate::new(mtm);
    // SAFETY: `web_view` is the view just created and `delegate` is live; the
    // documented setter holds it weakly.
    let _: () = unsafe { msg_send![&*web_view, setNavigationDelegate: &*delegate] };
    // SAFETY: as for the navigation delegate.
    let _: () = unsafe { msg_send![&*web_view, setUIDelegate: &*delegate] };
    Ok((web_view, delegate))
}

fn create_document(channel: usize, id: f64, extension_id: &str, params: &serde_json::Value) {
    if DOCUMENTS.with(|slot| slot.borrow().contains_key(extension_id)) {
        answer(
            channel,
            id,
            Err("Only a single offscreen document may be created.".to_owned()),
        );
        return;
    }
    let path = params
        .get("url")
        .and_then(|value| value.as_str())
        .unwrap_or("");
    let prepared = super::EXTENSION_RUNTIME.with(|slot| {
        let borrowed = slot.borrow();
        let runtime = borrowed.as_ref()?;
        let loaded = runtime.loaded.get(extension_id)?;
        let context = loaded.context.clone();
        let extension = loaded.extension.clone();
        Some((context, extension))
    });
    let Some((context, extension)) = prepared else {
        answer(channel, id, Err("the extension is not loaded".to_owned()));
        return;
    };
    let Some(mtm) = objc2::MainThreadMarker::new() else {
        answer(
            channel,
            id,
            Err("offscreen creation is main-thread only".to_owned()),
        );
        return;
    };
    let configuration = match document_configuration(&context, &extension) {
        Ok(configuration) => configuration,
        Err(message) => {
            answer(channel, id, Err(message));
            return;
        }
    };

    let Some(url) = resolve_document_url(&context, path) else {
        answer(
            channel,
            id,
            Err("Invalid offscreen document url".to_owned()),
        );
        return;
    };
    let (web_view, delegate) = match document_view(&configuration, mtm) {
        Ok(view) => view,
        Err(message) => {
            answer(channel, id, Err(message));
            return;
        }
    };

    // SAFETY: `url` is the live NSURL resolved above; absoluteString is its
    // documented nullable property.
    let url_string: Option<Retained<NSString>> = unsafe { msg_send![&*url, absoluteString] };
    let url_text = url_string.map_or_default(|value| value.to_string());
    DOCUMENTS.with(|slot| {
        slot.borrow_mut().insert(
            extension_id.to_owned(),
            OffscreenDocument {
                web_view: web_view.clone(),
                delegate,
                context,
                url: url_text,
            },
        );
    });
    PENDING_LOADS.with(|slot| {
        slot.borrow_mut()
            .insert(web_view_key(&web_view), (channel, id));
    });

    let Some(request_class) = crate::webview::class(c"NSURLRequest") else {
        answer(channel, id, Err("NSURLRequest is unavailable".to_owned()));
        return;
    };
    // SAFETY: NSURLRequest's documented class constructor, given a live NSURL.
    let request: Option<Retained<AnyObject>> =
        unsafe { msg_send![request_class, requestWithURL: &*url] };
    let Some(request) = request else {
        answer(
            channel,
            id,
            Err("the document request could not be built".to_owned()),
        );
        return;
    };
    // SAFETY: loadRequest: is WKWebView's documented method; the view and the
    // request are live.
    let _: Option<Retained<AnyObject>> = unsafe { msg_send![&*web_view, loadRequest: &*request] };
    super::trace(&format!(
        "offscreen: createDocument loading ext={extension_id}"
    ));
}

/// The dispatcher's offscreen branch. Replies — even the synchronous ones —
/// ride `reply_on_channel` so the method set owns exactly one reply shape;
/// createDocument's answer is deferred to navigation completion, the shape
/// Chrome guarantees for a message sent right after creation.
pub(super) fn dispatch(
    channel: usize,
    extension_id: &str,
    method: &str,
    params: &serde_json::Value,
    id: f64,
) {
    match method {
        "createDocument" => create_document(channel, id, extension_id, params),
        "closeDocument" => {
            if !DOCUMENTS.with(|slot| slot.borrow().contains_key(extension_id)) {
                answer(
                    channel,
                    id,
                    Err("No current offscreen document.".to_owned()),
                );
                return;
            }
            close_document(extension_id);
            answer(channel, id, Ok(serde_json::json!({ "ok": true })));
        }
        "hasDocument" => {
            let present = DOCUMENTS.with(|slot| slot.borrow().contains_key(extension_id));
            answer(channel, id, Ok(serde_json::json!({ "present": present })));
        }
        _ => answer(
            channel,
            id,
            Err(format!("offscreen.{method} is not implemented")),
        ),
    }
}
