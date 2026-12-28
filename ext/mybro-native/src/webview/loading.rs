//! Loading and request helpers of the custom web view: document loads with
//! scoped file access or one-shot headers, no-result script evaluation, and
//! explicit download starts.

use std::rc::Rc;

use nsh_core::JsonValue;
use objc2::{msg_send, rc::Retained, runtime::AnyObject};
use objc2_foundation::{NSMutableURLRequest, NSString, NSURL, NSURLRequest};

use super::{downloads::Downloads, navigation_policy::file_read_scope};

/// Starts an explicit download for a context-menu URL. Only http(s) requests
/// are accepted here too; the TS menu is page-triggered input, not a trust
/// boundary. WebKit delivers the transfer through the same download delegate
/// as navigation downloads.
pub(super) fn start_download(web: &AnyObject, downloads: &Rc<Downloads>, args: &JsonValue) {
    let Some(raw) = args.get("url").and_then(|url| url.as_str()) else {
        log::warn!("mybro/webview: ignored invalid startDownload command");
        return;
    };
    let Some(url) = NSURL::URLWithString(&NSString::from_str(raw)) else {
        log::warn!("mybro/webview: ignored unparseable startDownload URL");
        return;
    };
    let scheme = url.scheme().map(|scheme| scheme.to_string().to_lowercase());
    if !matches!(scheme.as_deref(), Some("http" | "https")) {
        log::warn!("mybro/webview: ignored startDownload for a non-web URL");
        return;
    }
    // Foundation's documented NSMutableURLRequest API.
    let request = NSMutableURLRequest::requestWithURL(&url);
    let downloads = Rc::clone(downloads);
    let done = block2::RcBlock::new(move |download: *mut AnyObject| {
        if !download.is_null() {
            // SAFETY: WebKit's completion supplies a live WKDownload.
            // SAFETY: WebKit's documented startDownloadUsingRequest:completionHandler:
            // (macOS 11.3+).
            downloads.adopt(unsafe { &*download });
        }
    });
    // SAFETY: as above.
    let _: () = unsafe {
        msg_send![
            web,
            startDownloadUsingRequest: &*request,
            completionHandler: &*done
        ]
    };
}

pub(super) fn evaluate_javascript(web: &AnyObject, script: &str) {
    // SAFETY: WebKit's documented API; no result is needed.
    unsafe {
        let _: () = msg_send![
            web,
            evaluateJavaScript: &*NSString::from_str(script),
            completionHandler: std::ptr::null::<AnyObject>()
        ];
    }
}

/// Loads `src`, giving a local file access only to its own folder, as the
/// built-in web view does.
pub(super) fn load_url(web: &AnyObject, src: &str) {
    let url = NSURL::URLWithString(&NSString::from_str(src));
    let dir = file_read_scope(src);
    let scope =
        dir.and_then(|dir| NSURL::URLWithString(&NSString::from_str(&format!("file://{dir}"))));
    if let (Some(url), Some(scope), Some(_)) = (&url, scope, dir) {
        // SAFETY: Foundation's and WebKit's documented API.
        let _: Option<Retained<AnyObject>> = unsafe {
            msg_send![
                web,
                loadFileURL: &**url,
                allowingReadAccessToURL: &*scope
            ]
        };
    } else if let Some(url) = url {
        let request = NSURLRequest::requestWithURL(&url);
        // SAFETY: as above.
        let _: Option<Retained<AnyObject>> = unsafe { msg_send![web, loadRequest: &*request] };
    }
}

/// `load()`: the page's request with the app's headers. Only this request
/// carries them; WebKit makes later requests itself.
pub(super) fn load_with_headers(web: &AnyObject, src: &str, headers: Option<&JsonValue>) {
    if file_read_scope(src).is_some() {
        load_url(web, src);
        return;
    }
    let Some(url) = NSURL::URLWithString(&NSString::from_str(src)) else {
        return;
    };
    // Foundation's documented NSMutableURLRequest API.
    let request = NSMutableURLRequest::requestWithURL(&url);
    if let Some(headers) = headers.and_then(|headers| headers.as_object()) {
        for (name, value) in headers {
            if let Some(value) = value.as_str() {
                request.setValue_forHTTPHeaderField(
                    Some(&NSString::from_str(value)),
                    &NSString::from_str(name),
                );
            }
        }
    }
    // SAFETY: WebKit's documented loadRequest:.
    unsafe {
        let _: Option<Retained<AnyObject>> = msg_send![web, loadRequest: &*request];
    }
}
