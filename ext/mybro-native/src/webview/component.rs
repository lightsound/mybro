//! The `mybro/webview` component shell: the object nsh hosts for one
//! element, its deferred initialization scheduling, prop application and
//! command entry points.

use std::{cell::RefCell, rc::Rc};

use nsh_core::{EventPayload, JsonValue, PayloadValue};
use nsh_platform_apple::web_evaluation::Evaluations;
use nsh_platform_macos::{ComponentContext, NativeComponent};
use objc2::{DefinedClass as _, MainThreadMarker, rc::Retained};
use objc2_app_kit::NSView;
use serde_json::json;

use super::{
    Props, WebState, content_blocking, downloads::Downloads, handler::MyBroWebHandler,
    observer::MyBroWebObserver,
};
use crate::extensions;

/// The component object nsh hosts for one `mybro/webview` element.
pub(crate) struct MyBroWebView {
    container: Retained<NSView>,
    state: Rc<RefCell<WebState>>,
}

impl Drop for MyBroWebView {
    fn drop(&mut self) {
        // `WebState` is shared through `Rc` with asynchronous initialization
        // and WebKit-owned helper objects, so neither this component drop nor
        // `WebState::drop` is a reliable browser-close boundary; the browserClose
        // command is authoritative. This is only a backstop against leaking a registration
        // if native ownership eventually does destroy the component first.
        if let Ok(mut state) = self.state.try_borrow_mut()
            && let Some(tab) = state.extension_tab.take()
        {
            extensions::unregister_tab(&tab);
        }
    }
}

impl MyBroWebView {
    pub(crate) fn new(cx: ComponentContext, mtm: MainThreadMarker) -> Self {
        let container = NSView::new(mtm);
        let evaluations = evaluations_for(&cx);
        let downloads = Downloads::new(mtm, cx.clone());
        let handler = MyBroWebHandler::new(
            mtm,
            cx.clone(),
            Rc::clone(&evaluations),
            Rc::clone(&downloads),
        );
        let observer = MyBroWebObserver::new(mtm, &handler);
        let state = Rc::new(RefCell::new(WebState {
            container: container.clone(),
            cx,
            evaluations,
            handler,
            observer,
            downloads,
            config: None,
            web: None,
            extension_tab: None,
            browser_closed: false,
            props: Props::default(),
            init_started: false,
            unavailable: false,
            pending_commands: Vec::new(),
            content_rule_lists_attached: Vec::new(),
        }));
        schedule_initialize(&state, mtm);
        Self { container, state }
    }
}

/// The evaluation engine is shared with the platform web view; its internal
/// reply payload is translated into this component's `evaluate` event.
fn evaluations_for(cx: &ComponentContext) -> Rc<Evaluations> {
    let cx = cx.clone();
    Evaluations::new(
        0,
        Box::new(move |_id, _kind, payload| {
            let EventPayload::Map(fields) = payload else {
                return;
            };
            let mut id = None;
            let mut data = None;
            for (name, value) in fields {
                match (name, value) {
                    ("id", PayloadValue::Number(n)) => id = Some(n),
                    ("data", PayloadValue::Str(s)) => data = Some(s),
                    _ => {}
                }
            }
            if let (Some(id), Some(data)) = (id, data) {
                cx.emit("evaluate", json!({ "id": id, "data": data }));
            }
        }),
    )
}

fn schedule_initialize(state: &Rc<RefCell<WebState>>, mtm: MainThreadMarker) {
    let weak = Rc::downgrade(state);
    let pending = dispatch2::MainThreadBound::new(weak, mtm);
    dispatch2::DispatchQueue::main().exec_async(move || {
        dispatch2::run_on_main(move |mtm| {
            let weak = pending.into_inner(mtm);
            let Some(state) = weak.upgrade() else { return };
            if let Ok(mut borrowed) = state.try_borrow_mut() {
                if content_blocking::resolved() {
                    borrowed.initialize();
                } else {
                    // The first navigation must not race rule-list preparation.
                    // Preparation is local and tiny, but asynchronous because the
                    // documented store API is completion-block based; creation
                    // resumes whether compilation succeeds or degrades to None.
                    let waiting = weak;
                    drop(borrowed);
                    content_blocking::with_ready(move || {
                        let Some(state) = waiting.upgrade() else {
                            return;
                        };
                        if let Some(mtm) = MainThreadMarker::new() {
                            // Preparation finishes on the main runloop. Requeue rather
                            // than borrowing inline: a nested completion delivered while
                            // this state is borrowed must not drop initialization.
                            schedule_initialize(&state, mtm);
                        }
                    });
                }
            }
        });
    });
}

fn prop_string(value: Option<&JsonValue>) -> Option<String> {
    value.and_then(|value| value.as_str()).map(str::to_owned)
}

fn prop_bool(value: Option<&JsonValue>, default: bool) -> bool {
    value.and_then(JsonValue::as_bool).unwrap_or(default)
}

fn prop_f64(value: Option<&JsonValue>, default: f64) -> f64 {
    value.and_then(JsonValue::as_f64).unwrap_or(default)
}

impl NativeComponent for MyBroWebView {
    fn view(&self) -> Retained<NSView> {
        self.container.clone()
    }

    fn set_prop(&mut self, name: &str, value: Option<&JsonValue>) {
        let mut state = self.state.borrow_mut();
        match name {
            "src" => {
                state.props.src = prop_string(value);
                if state.web.is_some() {
                    state.load_prop_source();
                }
            }
            "injectedJavaScript" => {
                state.props.injected_java_script = prop_string(value);
                if state.web.is_some() {
                    state.install_user_scripts();
                    state.load_prop_source();
                }
            }
            "injectedJavaScriptBeforeContentLoaded" => {
                state.props.injected_java_script_before = prop_string(value);
                if state.web.is_some() {
                    state.install_user_scripts();
                    state.load_prop_source();
                }
            }
            "userAgent" => {
                state.props.user_agent = prop_string(value);
                state.apply_user_agent();
            }
            "javaScriptEnabled" => {
                state.props.java_script_enabled = prop_bool(value, true);
                state.apply_java_script_enabled();
            }
            "allowsBackForwardNavigationGestures" => {
                state.props.back_forward_gestures = prop_bool(value, false);
                state.apply_back_forward_gestures();
            }
            "pageZoom" => {
                state.props.page_zoom = prop_f64(value, 1.0).clamp(0.5, 2.0);
                state.apply_page_zoom();
            }
            "incognito" => {
                let incognito = prop_bool(value, false);
                if state.init_started {
                    if incognito != state.props.incognito {
                        log::warn!(
                            "mybro/webview: ignored incognito change after webview creation"
                        );
                    }
                } else {
                    state.props.incognito = incognito;
                    state
                        .handler
                        .ivars()
                        .site_permissions
                        .set_incognito(incognito);
                    state.handler.ivars().vault.set_incognito(incognito);
                }
            }
            "sitePermissions" => {
                state
                    .handler
                    .ivars()
                    .site_permissions
                    .replace_persistent(value);
            }
            "contentBlocking" => {
                state.props.content_blocking = prop_bool(value, true);
                state.apply_content_blocking();
            }
            "browserActive" => {
                let active = prop_bool(value, false);
                state.props.browser_active = active;
                if let Some(tab) = state.extension_tab.clone() {
                    extensions::set_tab_active(&tab, active);
                }
            }
            "browserOrder" => {
                let order = prop_f64(value, f64::INFINITY);
                state.props.browser_order = order;
                if let Some(tab) = state.extension_tab.clone() {
                    extensions::set_tab_order(&tab, order);
                }
            }
            "browserCreationToken" => {
                // Creation-time correlation only: the value is read once when
                // the deferred initialization registers the tab. Later writes
                // are meaningless (a tab cannot be re-correlated) but harmless.
                state.props.browser_creation_token = prop_string(value);
            }
            "interactionStateKey" => {
                // Creation-time restore correlation only. The initial load
                // consumes it exactly once, so a later src/html reload cannot
                // apply the same session state twice.
                state.props.interaction_state_key = prop_string(value);
            }
            "html" => {
                state.props.html = prop_string(value);
                // Setting HTML loads it immediately. Removing it intentionally
                // does not navigate back to `src`: the TS owner controls that
                // transition with an explicit load, otherwise an error page
                // retry could race or reload a stale src prop.
                if state.web.is_some() && state.props.html.is_some() {
                    state.load_prop_source();
                }
            }
            "baseUrl" => {
                state.props.base_url = prop_string(value);
                if state.web.is_some() && state.props.html.is_some() {
                    state.load_prop_source();
                }
            }
            "downloadDirectory" => {
                state.props.download_directory = prop_string(value);
                state
                    .downloads
                    .set_data_dir(state.props.download_directory.as_deref());
            }
            _ => {}
        }
    }

    fn command(&mut self, name: &str, args: &JsonValue) {
        let mut state = self.state.borrow_mut();
        if name == "browserClose" {
            // Capture before committing the browser-model close. The command
            // is deliberately not queued behind deferred initialization: a
            // view without a live WKWebView has no interaction state yet.
            let close_key = args.get("interactionStateKey").and_then(|key| key.as_str());
            if let Some(pending_key) = state.props.interaction_state_key.take() {
                // A creation-time correlation that teardown reached before the
                // initial load must not strand an unreachable registry entry.
                // The same tab id remains reachable through the close/sleep
                // lifecycle itself; a reopened tab's different fresh id does not.
                if close_key != Some(pending_key.as_str()) {
                    super::interaction_state::discard_interaction_state(Some(&pending_key));
                }
            }
            if let Some(key) = close_key {
                if state.props.incognito {
                    log::warn!(
                        "mybro/webview: ignored interaction-state capture of an incognito webview"
                    );
                } else if let Some(web) = state.web.clone() {
                    let capture_allowed =
                        super::interaction_state::interaction_state_capture_allowed(
                            &super::navigation_state::web_url(&web),
                            state.handler.html_source_loaded() || state.props.html.is_some(),
                        );
                    if capture_allowed {
                        super::interaction_state::capture_web_state(&web, key);
                    }
                }
            }
            state.close_browser_tab();
            return;
        }
        if name == "captureThumbnail" && state.web.is_none() {
            // A capture that cannot start on the already-live view has nothing
            // meaningful to snapshot: queueing it behind initialization would
            // capture the blank or not-yet-settled page over a good thumbnail,
            // the opposite of what the placeholder needs. Dropping is the
            // designed behavior, and the shell's debounced triggers reissue.
            return;
        }
        if state.web.is_none() && !state.unavailable {
            state.pending_commands.push((name.to_owned(), args.clone()));
            return;
        }
        state.run_command(name, args);
    }
}
