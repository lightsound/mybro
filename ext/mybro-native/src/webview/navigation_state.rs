use nsh_core::JsonValue;
use objc2::{
    msg_send,
    rc::Retained,
    runtime::{AnyObject, Bool},
};
use objc2_foundation::{NSString, NSURL};
use serde_json::json;

use crate::extensions;

/// The current absolute URL of a `WKWebView`, or an empty string.
pub(super) fn web_url(web: &AnyObject) -> String {
    // SAFETY: WKWebView's documented URL getter.
    let url: Option<Retained<NSURL>> = unsafe { msg_send![web, URL] };
    url.and_then(|u| u.absoluteString())
        .map_or_default(|s| s.to_string())
}

/// Whether WebKit still considers the webview's main navigation in flight.
pub(super) fn web_loading(web: &AnyObject) -> bool {
    // SAFETY: WKWebView's documented isLoading getter.
    let loading: Bool = unsafe { msg_send![web, isLoading] };
    loading.as_bool()
}

/// Whether the webview's website data store writes data to disk. A missing
/// store is reported as persistent: diagnostics must fail closed, never give
/// a false incognito positive.
fn data_store_persistent(web: &AnyObject) -> bool {
    // SAFETY: WKWebView.configuration, WKWebViewConfiguration.websiteDataStore
    // and WKWebsiteDataStore.isPersistent are documented public API.
    let config: Retained<AnyObject> = unsafe { msg_send![web, configuration] };
    // SAFETY: as above.
    let store: Option<Retained<AnyObject>> = unsafe { msg_send![&config, websiteDataStore] };
    let Some(store) = store else { return true };
    // SAFETY: as above.
    let persistent: Bool = unsafe { msg_send![&store, isPersistent] };
    persistent.as_bool()
}

/// Navigation state of a `WKWebView` plus mybro-only creation diagnostics.
pub(super) fn navigation_state(web: &AnyObject, loading: bool, prewarm_adopted: bool) -> JsonValue {
    let (title, back, forward) = {
        // SAFETY: WKWebView getters.
        let title: Option<Retained<NSString>> = unsafe { msg_send![web, title] };
        // SAFETY: as above.
        let back: Bool = unsafe { msg_send![web, canGoBack] };
        // SAFETY: as above.
        let forward: Bool = unsafe { msg_send![web, canGoForward] };
        (title, back.as_bool(), forward.as_bool())
    };
    json!({
        "url": web_url(web),
        "title": title.map_or_default(|t| t.to_string()),
        "loading": loading,
        "canGoBack": back,
        "canGoForward": forward,
        "dataStorePersistent": data_store_persistent(web),
        "prewarmAdopted": prewarm_adopted,
    })
}

/// Extension property bits for one deduplicated navigation-state transition.
/// `canGoBack`, persistence and prewarm diagnostics are webview-chrome state,
/// not extension tab properties, so they deliberately produce no bits.
pub(super) fn extension_property_bits(previous: Option<&JsonValue>, current: &JsonValue) -> usize {
    let Some(previous) = previous else {
        return extensions::TAB_CHANGED_LOADING
            | extensions::TAB_CHANGED_TITLE
            | extensions::TAB_CHANGED_URL;
    };
    let mut bits = 0;
    if previous.get("loading") != current.get("loading") {
        bits |= extensions::TAB_CHANGED_LOADING;
    }
    if previous.get("title") != current.get("title") {
        bits |= extensions::TAB_CHANGED_TITLE;
    }
    if previous.get("url") != current.get("url") {
        bits |= extensions::TAB_CHANGED_URL;
    }
    bits
}
