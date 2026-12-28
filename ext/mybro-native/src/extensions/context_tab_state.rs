use objc2::rc::Retained;

use super::{
    MyBroExtensionWindow, TAB_CHANGED_LOADING, TAB_CHANGED_TITLE, TAB_CHANGED_URL, TabRegistry,
    WKWebExtensionContextAdapterExt as _, webkit_types::WKWebExtensionContext,
};

/// Replays the live browser-window/tab state into a newly loaded context on
/// the main thread. Controller-level `didOpen*` calls made before this
/// context existed only broadcast to contexts loaded at that moment, so a
/// context that finishes loading after a webview registered would otherwise
/// have an empty tab set. Window registration precedes tab registration, and
/// activation is replayed only for the active tab; WebKit derives
/// selection/highlighting from that activation and the adapter state.
pub(super) fn sync_context_tab_state(
    context: &WKWebExtensionContext,
    window: &Retained<MyBroExtensionWindow>,
    registry: &TabRegistry,
) {
    context.did_open_window(window);
    context.did_focus_window(window);
    for tab in &registry.ordered_tabs() {
        context.did_open_tab(tab);
        context.did_change_tab_properties(
            TAB_CHANGED_LOADING | TAB_CHANGED_TITLE | TAB_CHANGED_URL,
            tab,
        );
    }
    if let Some(active) = registry.active_tab() {
        context.did_activate_tab(&active, None);
    }
}

/// Removes the live tab registrations from one context before unloading it.
/// The user-visible tabs remain open in mybro; these messages only make the
/// extension-visible lifecycle honest and prevent a reloaded/reused context
/// from accumulating stale or duplicate tab state. The browser window is
/// genuinely still open, so only tab registrations are closed here.
pub(super) fn close_context_tab_state(context: &WKWebExtensionContext, registry: &TabRegistry) {
    for tab in registry.live_tabs() {
        context.did_close_tab(&tab, false);
    }
}
