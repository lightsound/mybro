//! The native backing survey for `chrome.runtime.getContexts`, a gap API
//! WebKit does not implement (no symbol in upstream sources; Bitwarden
//! feature-detects it and falls back to `extension.getViews` whose popup
//! classification is unmeasured here). Composition follows Lilo's measured
//! shape, with the honest approximations documented per entry: BACKGROUND is
//! reported whenever the manifest declares a service worker because WebKit
//! exposes no worker-running state through documented API (the same
//! approximation Lilo ships); TAB ids are registry order indices until M5
//! tab identity exists; windowId is the single-window constant 1.

use objc2::msg_send;
use objc2::runtime::AnyObject;
use objc2_foundation::NSString;

use super::{EXTENSION_RUNTIME, action_popup};

/// Reads the installed manifest of the extension for the pieces the survey
/// reports; absent keys simply drop their context entries.
fn manifest_of(package_dir: &std::path::Path) -> Option<serde_json::Value> {
    let text = std::fs::read_to_string(package_dir.join("manifest.json")).ok()?;
    serde_json::from_str(&text).ok()
}

fn make_context(
    context_type: &str,
    document_url: Option<&str>,
    extension_id: &str,
    tab_id: i64,
    window_id: i64,
) -> serde_json::Value {
    let origin = format!("chrome-extension://{extension_id}");
    serde_json::json!({
        "contextType": context_type,
        "contextId": format!("{context_type}:{tab_id}:{}", document_url.unwrap_or("")),
        "documentUrl": document_url,
        "documentOrigin": origin,
        "tabId": tab_id,
        "frameId": if tab_id == -1 { -1 } else { 0 },
        "windowId": window_id,
        "incognito": false,
    })
}

/// Reads the live URL of a tab adapter's webview; dead or unreadable views
/// contribute nothing, matching the registry's own liveness discipline.
fn tab_url(tab: &super::MyBroExtensionTab) -> Option<String> {
    let web = tab.webview()?;
    // SAFETY: the adapter's webview accessor is mybro's own weak-backed
    // lookup, so `web` is live; URL is the documented nullable WKWebView
    // property.
    let url: Option<objc2::rc::Retained<AnyObject>> = unsafe { msg_send![&*web, URL] };
    let url = url?;
    // SAFETY: absoluteString is NSURL's documented nullable property.
    let absolute: Option<objc2::rc::Retained<NSString>> =
        unsafe { msg_send![&*url, absoluteString] };
    absolute.map(|value| value.to_string())
}

/// The context list of one extension, composed live on every call: stale
/// copies would answer popup-open questions wrong exactly when Bitwarden
/// asks them.
pub(super) fn contexts_json(extension_id: &str) -> serde_json::Value {
    let mut contexts = Vec::new();
    EXTENSION_RUNTIME.with(|slot| {
        let borrowed = slot.borrow();
        let Some(runtime) = borrowed.as_ref() else {
            return;
        };
        let Some(loaded) = runtime.loaded.get(extension_id) else {
            return;
        };

        // BACKGROUND: declared shape only. Chrome reports the context only
        // while the worker runs; WebKit exposes no documented worker-running
        // state, so this is the declared-worker approximation — correct for
        // every use Bitwarden makes, which never inspects BACKGROUND.
        if let Some(manifest) = manifest_of(&loaded.package_dir) {
            let worker = manifest
                .get("background")
                .and_then(|background| background.get("service_worker"))
                .and_then(|worker| worker.as_str());
            if let Some(worker) = worker {
                contexts.push(make_context(
                    "BACKGROUND",
                    Some(&format!("chrome-extension://{extension_id}/{worker}")),
                    extension_id,
                    -1,
                    -1,
                ));
            }
        }

        // POPUP: real live state — presentations still on screen, with the
        // webview's current URL rather than the manifest's default path.
        for url in action_popup::open_popup_urls(extension_id) {
            contexts.push(make_context("POPUP", Some(&url), extension_id, -1, -1));
        }

        // OFFSCREEN_DOCUMENT: real live state — the browser owns the surface
        // end to end (WebKit knows no offscreen namespace), so the entry is
        // exactly the document the registry holds, present and vanishing
        // with it. No documentId, matching the deliberate absence everywhere.
        if let Some(url) = super::offscreen::document_present(extension_id) {
            contexts.push(make_context(
                "OFFSCREEN_DOCUMENT",
                Some(&url),
                extension_id,
                -1,
                -1,
            ));
        }

        // TAB: browser tabs currently showing this extension's pages. The
        // tabId is the registry order index — stable within a session but
        // not Chrome's identity model, which is M5 scope.
        for (index, tab) in runtime.registry.ordered_tabs().iter().enumerate() {
            let Some(url) = tab_url(tab) else {
                continue;
            };
            let host_matches = url
                .strip_prefix("chrome-extension://")
                .or_else(|| url.strip_prefix("webkit-extension://"))
                .map(|rest| rest.split(['/', '?', '#']).next().unwrap_or(""))
                .is_some_and(|host| host.eq_ignore_ascii_case(extension_id));
            if host_matches {
                contexts.push(make_context(
                    "TAB",
                    Some(&url),
                    extension_id,
                    i64::try_from(index).unwrap_or(i64::MAX),
                    1,
                ));
            }
        }
    });
    serde_json::json!({ "contexts": contexts })
}
