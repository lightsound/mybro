use nsh_core::element::codes;
use objc2_app_kit::NSAutoresizingMaskOptions;
use serde_json::json;

use super::{WebState, as_view, creation::make_web, webkit};
use crate::extensions;

impl WebState {
    /// Makes the configuration and web view after the mount frame. The first
    /// `WKWebView` of a process is expensive enough that doing it in the
    /// component factory would stall the surface that mounts it.
    pub(super) fn initialize(&mut self) {
        if self.init_started || self.web.is_some() || self.unavailable {
            return;
        }
        self.init_started = true;
        if !webkit() {
            self.initialization_failed("WebKit could not be loaded");
            return;
        }
        let Some((config, web)) = make_web(
            &self.handler,
            &self.observer,
            self.props.incognito,
            self.props.src.as_deref(),
        ) else {
            self.initialization_failed("WKWebView could not be created");
            return;
        };
        // SAFETY: a WKWebView is an NSView.
        unsafe {
            let view = as_view(&web);
            view.setFrame(self.container.bounds());
            view.setAutoresizingMask(
                NSAutoresizingMaskOptions::ViewWidthSizable
                    | NSAutoresizingMaskOptions::ViewHeightSizable,
            );
            self.container.addSubview(view)
        };
        self.evaluations.set_web(Some(&web));
        self.extension_tab = (!self.browser_closed)
            .then(|| {
                extensions::register_tab(
                    &web,
                    self.props.incognito,
                    self.props.browser_order,
                    self.props.browser_active,
                )
            })
            .flatten();
        // A creation token correlates this exact webview with the extension
        // `tabs.create` request that caused it; only now — with the adapter
        // registered and alive — may WebKit's parked completion resolve. The
        // token is one-time: take it out of the props either way.
        if let Some(token) = self.props.browser_creation_token.take()
            && let Some(tab) = &self.extension_tab
        {
            extensions::complete_open_new_tab_registration(&token, tab);
        }
        // The stored configuration remains at the untyped webview seam in
        // this migration slice; creation and prewarm are the typed surface.
        self.config = Some(config.into());
        self.web = Some(web);
        self.apply_all();
        let pending = std::mem::take(&mut self.pending_commands);
        for (name, args) in pending {
            self.run_command(&name, &args);
        }
    }

    /// Applies the browser shell's committed close independently of native
    /// view destruction. JS/native ownership can keep a removed webview object
    /// alive after its row leaves the window, but the extension-facing tab
    /// must close exactly when the browser model says it closed.
    pub(super) fn close_browser_tab(&mut self) {
        self.browser_closed = true;
        if let Some(tab) = self.extension_tab.take() {
            extensions::unregister_tab(&tab);
        }
    }

    /// Reports an unavailable web view and settles what was queued for it:
    /// evaluations answer their abort error, the other commands are no-ops.
    fn initialization_failed(&mut self, message: &str) {
        self.unavailable = true;
        self.cx.emit(
            "error",
            json!({
                "message": message,
                "code": codes::UNAVAILABLE,
            }),
        );
        let pending = std::mem::take(&mut self.pending_commands);
        for (name, args) in pending {
            self.run_command(&name, &args);
        }
    }
}
