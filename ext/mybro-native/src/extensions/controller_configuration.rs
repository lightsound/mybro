use objc2::{MainThreadMarker, msg_send, rc::Retained, runtime::AnyObject};

use super::{EXTENSION_RUNTIME, webkit_types::WKWebExtensionController};

pub(crate) fn current_controller() -> Option<Retained<WKWebExtensionController>> {
    EXTENSION_RUNTIME.with(|slot| {
        slot.borrow()
            .as_ref()
            .map(|runtime| runtime.controller.clone())
    })
}

/// Attaches the process-wide controller to a normal persistent webview
/// configuration. Without a runtime this is a no-op, preserving the existing
/// prewarm/component behavior exactly.
pub(crate) fn attach_to_configuration(config: &AnyObject) {
    if MainThreadMarker::new().is_none() {
        return;
    }
    let Some(controller) = current_controller() else {
        // Decisive for the webNavigation silence measurement: a normal-tab
        // webview created before the runtime exists never reports navigation
        // events, because WebKit copies the controller reference exactly once
        // at WKWebView init.
        super::trace("attach_to_configuration: no controller yet, webview unattached");
        return;
    };
    super::trace("attach_to_configuration: controller attached");
    // SAFETY: documented WKWebViewConfiguration.webExtensionController
    // (macOS 15.4+); `config` is a live main-thread WKWebViewConfiguration
    // and `controller` is a checked WKWebExtensionController.
    unsafe {
        let _: () = msg_send![config, setWebExtensionController: &*controller];
    }
}

/// Whether `config` already carries this process's active controller. If no
/// controller exists, any prewarmed ordinary configuration remains suitable.
pub(crate) fn configuration_matches_controller(config: &AnyObject) -> bool {
    let Some(controller) = current_controller() else {
        return true;
    };
    // SAFETY: documented WKWebViewConfiguration.webExtensionController;
    // `config` is a live main-thread WKWebViewConfiguration and `controller`
    // is a checked WKWebExtensionController.
    unsafe {
        let configured: Option<Retained<AnyObject>> = msg_send![config, webExtensionController];
        configured.is_some_and(|configured| {
            Retained::as_ptr(&configured) == Retained::as_ptr(&controller).cast::<AnyObject>()
        })
    }
}
