//! Real popup windows for `window.open`.
//!
//! A popup is deliberately independent of mybro's tab strip in v1: the tab
//! strip is TypeScript application state, while OAuth-style popups are
//! transient native windows owned by WebKit's window-open flow. The native
//! registry below owns each window/webview/delegate graph until either the
//! page calls `window.close()` or AppKit reports the window closing.

use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, VecDeque},
    ffi::c_void,
    rc::Rc,
    time::Instant,
};

use nsh_platform_macos::ComponentContext;
use objc2::{
    ClassType as _, DefinedClass as _, MainThreadMarker, MainThreadOnly, define_class, msg_send,
    rc::{Allocated, Retained, Weak},
    runtime::{AnyClass, AnyObject, Bool},
};
use objc2_app_kit::{
    NSAlert, NSAlertSecondButtonReturn, NSApplication, NSAutoresizingMaskOptions,
    NSBackingStoreType, NSScreen, NSView, NSWindow, NSWindowStyleMask,
};
use objc2_foundation::{
    NSKeyValueObservingOptions, NSNumber, NSObject, NSObjectProtocol, NSPoint, NSRect, NSSize,
    NSString,
};
use serde_json::json;

use super::navigation_policy::{
    PopupResponseDecision, admit_window_creation, blocks_top_level_scheme,
    main_frame_response_target, popup_response_decision,
};
use super::webkit_types::{
    WKFrameInfoExt as _, WKNavigationAction, WKNavigationActionExt, WKNavigationResponse,
    WKNavigationResponseExt, WKWindowFeatures, WKWindowFeaturesExt,
};
use super::{as_view, class, close_probe, web_url, webkit};

thread_local! {
    /// Live popups, keyed by the diagnostic id emitted in `popupWindow`.
    /// Everything in this module is created and called on the main thread;
    /// the thread-local is therefore a lifetime registry, not shared state.
    static POPUPS: RefCell<HashMap<usize, PopupState>> = RefCell::new(HashMap::new());
    static NEXT_POPUP_ID: Cell<usize> = const { Cell::new(1) };
    /// Close-probe tokens of popups. They are correlation ids inside native
    /// memory only — never exposed to page JavaScript.
    static NEXT_CLOSE_TOKEN: Cell<u64> = const { Cell::new(1) };
}

fn next_close_token() -> u64 {
    NEXT_CLOSE_TOKEN.with(|next| {
        let token = next.get();
        next.set(token.saturating_add(1).max(1));
        token
    })
}

struct PopupState {
    url: String,
    window: Retained<NSWindow>,
    /// The window hosting the opener webview. Popups remain independent
    /// native windows; this weak edge exists only to return keyboard focus
    /// when the key popup is closed.
    opener_window: Option<Weak<NSWindow>>,
    web: Retained<AnyObject>,
    handler: Retained<MyBroPopupHandler>,
    observer: Retained<MyBroPopupObserver>,
}

/// The context of the popup title KVO registrations. Using this observer
/// class's address keeps it distinct from observations WebKit or a superclass
/// makes, and from the tab webview observer's context.
fn popup_kvo_context() -> *mut c_void {
    std::ptr::from_ref::<AnyClass>(MyBroPopupObserver::class()) as *mut c_void
}

struct MyBroPopupObserverIvars {
    /// The registry owns both objects. Keeping this weak makes KVO inert if
    /// the delegate is released first and avoids every possible strong cycle.
    handler: Weak<MyBroPopupHandler>,
}

define_class!(
    /// Old-style KVO observer for the documented `title` property of a popup
    /// `WKWebView`. The popup window title is the only chrome state v1 tracks.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = MyBroPopupObserverIvars]
    #[name = "MyBroPopupObserver"]
    struct MyBroPopupObserver;

    unsafe impl NSObjectProtocol for MyBroPopupObserver {}

    impl MyBroPopupObserver {
        #[unsafe(method(observeValueForKeyPath:ofObject:change:context:))]
        fn observe_value(
            &self,
            key_path: Option<&NSString>,
            object: Option<&AnyObject>,
            change: Option<&AnyObject>,
            context: *mut c_void,
        ) {
            if context != popup_kvo_context() {
                // SAFETY: unrecognized KVO contexts belong to the superclass,
                // as documented for old-style key-value observation.
                unsafe {
                    let _: () = msg_send![
                        super(self),
                        observeValueForKeyPath: key_path,
                        ofObject: object,
                        change: change,
                        context: context
                    ];
                }
                return;
            }
            let Some(web) = object else { return };
            let Some(handler) = self.ivars().handler.load() else {
                return;
            };
            handler.title_changed(web);
        }
    }
);

impl MyBroPopupObserver {
    fn new(mtm: MainThreadMarker, handler: &Retained<MyBroPopupHandler>) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(MyBroPopupObserverIvars {
            handler: Weak::from(handler),
        });
        // SAFETY: NSObject's designated initializer.
        unsafe { msg_send![super(this), init] }
    }
}

struct MyBroPopupIvars {
    id: usize,
    /// Diagnostic/lifecycle events go to the originating tab component. This
    /// is deliberately not a browsing-data bridge into TypeScript.
    events: ComponentContext,
    last_title: RefCell<Option<String>>,
    /// The initial blob document URL WebKit requested when this popup was
    /// created. It may be consumed once by the first main-frame navigation;
    /// it is not a standing permission for later blob navigations.
    initial_blob: RefCell<Option<String>>,
    /// Nested popups share the originating component's window-creation burst
    /// budget instead of receiving a fresh allowance per popup.
    window_creations: Rc<RefCell<VecDeque<Instant>>>,
    /// The token of the close probe currently guarding this popup, if any.
    /// Popups have no browser-shell owner, so the whole close probe/timeout/
    /// confirmation flow is native and self-contained; the token correlates
    /// late probe answers and the timeout with the request they belong to.
    close_token: Cell<Option<u64>>,
    /// A native close confirmation alert is currently presented.
    close_confirming: Cell<bool>,
    /// The presented close confirmation, kept so browser chrome can answer it
    /// through its real buttons in harness runs.
    close_alert: RefCell<Option<Retained<NSAlert>>>,
    /// The user began closing while this popup was key. This survives the
    /// close-confirmation alert (which can itself take key focus), but is
    /// cleared if an unconfirmed close loses key focus before approval.
    restore_opener_on_close: Cell<bool>,
}

define_class!(
    /// Navigation, UI and window delegate of one popup. The three delegate
    /// roles live on one object, as they do for the tab webview handler.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = MyBroPopupIvars]
    #[name = "MyBroPopupHandler"]
    struct MyBroPopupHandler;

    unsafe impl NSObjectProtocol for MyBroPopupHandler {}

    impl MyBroPopupHandler {
        /// Popup navigations are intentionally narrower than tab navigations:
        /// ordinary web schemes stay in the popup; external schemes are
        /// cancelled and logged rather than routed through browser-shell TS.
        #[unsafe(method(webView:decidePolicyForNavigationAction:decisionHandler:))]
        fn decide_policy(
            &self,
            web: &AnyObject,
            action: &WKNavigationAction,
            decide: &block2::Block<dyn Fn(isize)>,
        ) {
            // The close guard freezes the document exactly as it does in the
            // tab webview: no navigation may proceed while a close decision
            // is pending.
            if self.ivars().close_token.get().is_some() {
                // WKNavigationActionPolicyCancel = 0.
                decide.call((0isize,));
                return;
            }
            // WKNavigationAction's documented properties; a nil targetFrame
            // means the action wants a new window.
            let frame = action.target_frame();
            let main_frame = frame
                .as_ref()
                .is_some_and(|frame| frame.is_main_frame());
            let request = WKNavigationActionExt::request(action);
            let url = request.URL();
            let scheme = url
                .as_ref()
                .and_then(|u| u.scheme())
                .map_or_default(|s| s.to_string().to_lowercase());
            let navigation_type = action.navigation_type();
            let new_window = frame.is_none();
            let url = url
                .and_then(|u| u.absoluteString())
                .map_or_default(|s| s.to_string());
            if !matches!(scheme.as_str(), "http" | "https" | "about" | "data" | "blob" | "file")
                && !scheme.is_empty()
            {
                log::warn!(
                    "mybro/webview popup: cancelled external navigation scheme for {url}"
                );
                // WKNavigationActionPolicyCancel = 0.
                decide.call((0isize,));
                return;
            }
            // targetFrame is nil for the target=_blank case that this popup
            // deliberately rewrites into itself, so dangerous schemes must be
            // stopped for that shape as well as for ordinary main frames.
            if (main_frame || new_window) && blocks_top_level_scheme(&scheme, &url) {
                log::warn!("mybro/webview popup blocked top-level {scheme} navigation");
                decide.call((0isize,));
                return;
            }
            if (main_frame || new_window) && scheme == "file" {
                log::warn!("mybro/webview popup blocked page-initiated file navigation");
                decide.call((0isize,));
                return;
            }
            if main_frame && scheme == "blob" {
                let initial = self.ivars().initial_blob.borrow_mut().take();
                // Blob is the popup mechanism itself in mybro's window.open
                // flow. Once the popup is already a blob document, another
                // blob navigation stays within the same same-origin object
                // capability the page already had; block only a script
                // navigation that reaches blob from a non-blob popup document.
                // Link activations also remain allowed here because the
                // same-popup target=_blank compatibility path depends on them.
                let current_is_blob = web_url(web)
                    .get(..5)
                    .is_some_and(|scheme| scheme.eq_ignore_ascii_case("blob:"));
                if initial.as_deref() != Some(url.as_str()) && !current_is_blob && navigation_type != 0 {
                    log::warn!("mybro/webview popup blocked script-initiated top-level blob navigation");
                    decide.call((0isize,));
                    return;
                }
            }
            // A download attribute is a would-be download too. Cancelling it
            // here is part of the same deliberate fail-closed boundary as the
            // response policy below; in particular, the same-popup
            // target=_blank rewrite must never launder it into an ordinary load.
            if nsh_platform_apple::web_download::should_download(action) {
                log::warn!("mybro/webview popup cancelled download navigation action");
                decide.call((0isize,));
                return;
            }
            // v1 choice: a link with target=_blank inside a popup is loaded in
            // that same popup. Loading it explicitly is needed because its
            // target frame is nil; merely allowing the action would ask
            // WebKit for another new window. Only link activations are
            // rewritten this way so the initial window.open request cannot be
            // reloaded underneath script that is writing into about:blank.
            if new_window && navigation_type == 0 {
                // SAFETY: WebKit's documented loadRequest: API.
                unsafe {
                    let _: Option<Retained<AnyObject>> = msg_send![web, loadRequest: &*request];
                }
                decide.call((0isize,));
                return;
            }
            // WKNavigationActionPolicyAllow = 1.
            decide.call((1isize,));
        }

        /// Navigation responses revalidate the final response target after
        /// redirects. Popups deliberately fail closed for every would-be
        /// download: they have no owner-scoped download transport, and whether
        /// one should adopt popup downloads is a product decision pending
        /// outside this hardening slice. `Download` is therefore never an
        /// answer here, even for attachments or MIME types WebKit cannot show.
        #[unsafe(method(webView:decidePolicyForNavigationResponse:decisionHandler:))]
        fn decide_response(
            &self,
            _web: &AnyObject,
            response: &WKNavigationResponse,
            decide: &block2::Block<dyn Fn(isize)>,
        ) {
            let close_guarded = self.ivars().close_token.get().is_some();
            let response_target = main_frame_response_target(response);
            let target = response_target
                .as_ref()
                .map(|(scheme, url)| (scheme.as_str(), url.as_str()));
            let can_show = WKNavigationResponseExt::can_show_mime_type(response);
            let would_download = nsh_platform_apple::web_download::is_download(response);
            let decision = popup_response_decision(close_guarded, target, can_show, would_download);
            match decision {
                PopupResponseDecision::CancelCloseProbe | PopupResponseDecision::Allow => {}
                PopupResponseDecision::CancelDangerousScheme => {
                    if let Some((scheme, _)) = target {
                        log::warn!("mybro/webview popup blocked top-level {scheme} response");
                    }
                }
                PopupResponseDecision::CancelDownload => {
                    log::warn!("mybro/webview popup cancelled download or attachment response");
                }
                PopupResponseDecision::CancelUnshowable => {
                    log::warn!("mybro/webview popup cancelled unshowable response");
                }
            }
            // WKNavigationResponsePolicyCancel = 0, Allow = 1. Policy value 2
            // (Download) is intentionally never produced in a popup.
            decide.call((isize::from(decision == PopupResponseDecision::Allow),));
        }

        /// Nested `window.open` receives the same real-popup treatment.
        #[unsafe(method(webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:))]
        fn create_web_view(
            &self,
            web: &AnyObject,
            config: &AnyObject,
            action: &WKNavigationAction,
            features: &WKWindowFeatures,
        ) -> *mut AnyObject {
            if self.ivars().close_token.get().is_some() {
                return std::ptr::null_mut();
            }
            if !admit_window_creation(&self.ivars().window_creations) {
                log::warn!("mybro/webview popup: refused nested popup burst");
                return std::ptr::null_mut();
            }
            if let Some(popup) = create(
                config,
                action,
                features,
                &self.ivars().events,
                Rc::clone(&self.ivars().window_creations),
                // SAFETY: `web` is the WKWebView this delegate serves, an NSView.
                unsafe { as_view(web).window() }.as_deref(),
            ) {
                return Retained::autorelease_return(popup);
            }
            self.ivars()
                .events
                .emit("popup", json!({ "url": action_url(action) }));
            std::ptr::null_mut()
        }

        /// OAuth completion pages commonly end with `window.close()`. WebKit
        /// reports that here; close the AppKit window and tear down the graph.
        #[unsafe(method(webViewDidClose:))]
        fn web_view_did_close(&self, _web: &AnyObject) {
            let restore = opener_restore_parts(self.ivars().id);
            restore_opener_before_close(&self.ivars().events, self.ivars().id, restore);
            teardown(self.ivars().id, true);
        }

        /// `alert()`: a sheet on the popup window when there is one.
        #[unsafe(method(webView:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:))]
        fn java_script_alert(
            &self,
            web: &AnyObject,
            message: &NSString,
            frame: &AnyObject,
            complete: &block2::Block<dyn Fn()>,
        ) {
            if self.ivars().close_token.get().is_some() {
                complete.call(());
                return;
            }
            super::dialogs::java_script_alert(self.mtm(), web, frame, &message.to_string(), complete);
        }

        /// `confirm()`: a sheet whose answer is true only for OK.
        #[unsafe(method(webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:))]
        fn java_script_confirm(
            &self,
            web: &AnyObject,
            message: &NSString,
            frame: &AnyObject,
            complete: &block2::Block<dyn Fn(Bool)>,
        ) {
            if self.ivars().close_token.get().is_some() {
                complete.call((Bool::NO,));
                return;
            }
            super::dialogs::java_script_confirm(self.mtm(), web, frame, &message.to_string(), complete);
        }

        /// `prompt()`: a sheet with a text field; cancel answers `nil`.
        #[unsafe(method(webView:runJavaScriptTextInputPanelWithPrompt:defaultText:initiatedByFrame:completionHandler:))]
        fn java_script_prompt(
            &self,
            web: &AnyObject,
            prompt: &NSString,
            default_text: Option<&NSString>,
            frame: &AnyObject,
            complete: &block2::Block<dyn Fn(*mut NSString)>,
        ) {
            if self.ivars().close_token.get().is_some() {
                complete.call((std::ptr::null_mut(),));
                return;
            }
            super::dialogs::java_script_prompt(
                self.mtm(),
                web,
                frame,
                &prompt.to_string(),
                &default_text.map_or_default(ToString::to_string),
                complete,
            );
        }


        /// The red close button (and `performClose:`, its automatable proxy)
        /// consults the delegate before closing. The close is always vetoed
        /// here: the best-effort probe decides asynchronously, and approval
        /// closes through plain `close()`, which documentedly does not consult
        /// this method — so no reentrancy flag is needed. Repeated presses
        /// coalesce into the pending decision.
        #[unsafe(method(windowShouldClose:))]
        fn window_should_close(&self, window: &NSWindow) -> Bool {
            if self.ivars().close_token.get().is_some() || self.ivars().close_confirming.get() {
                return Bool::NO;
            }
            self.ivars().restore_opener_on_close.set(window.isKeyWindow());
            request_close(self.ivars().id);
            Bool::NO
        }

        /// Losing key focus before an unconfirmed probe resolves means the
        /// user or the window server has moved focus elsewhere. The pending
        /// close must not later steal it back. Confirmation sheets are the
        /// exception: they can take key focus themselves while still being
        /// part of the popup's close interaction.
        #[unsafe(method(windowDidResignKey:))]
        fn window_did_resign_key(&self, _notification: &AnyObject) {
            if self.ivars().close_token.get().is_some() && !self.ivars().close_confirming.get() {
                self.ivars().restore_opener_on_close.set(false);
            }
        }

        /// The red close button arrives here through `NSWindow`'s delegate.
        #[unsafe(method(windowWillClose:))]
        fn window_will_close(&self, _notification: &AnyObject) {
            teardown(self.ivars().id, false);
        }
    }
);

impl MyBroPopupHandler {
    fn new(
        mtm: MainThreadMarker,
        id: usize,
        events: ComponentContext,
        initial_url: &str,
        window_creations: Rc<RefCell<VecDeque<Instant>>>,
    ) -> Retained<Self> {
        let initial_blob = initial_url
            .get(..5)
            .is_some_and(|scheme| scheme.eq_ignore_ascii_case("blob:"))
            .then(|| initial_url.to_owned());
        let this = Self::alloc(mtm).set_ivars(MyBroPopupIvars {
            id,
            events,
            last_title: RefCell::new(None),
            initial_blob: RefCell::new(initial_blob),
            window_creations,
            close_token: Cell::new(None),
            close_confirming: Cell::new(false),
            close_alert: RefCell::new(None),
            restore_opener_on_close: Cell::new(false),
        });
        // SAFETY: NSObject's designated initializer.
        unsafe { msg_send![super(this), init] }
    }

    /// Copies the webview's KVO-observed title into its window title and
    /// emits the harness-visible diagnostic transition.
    fn title_changed(&self, web: &AnyObject) {
        // SAFETY: WKWebView's documented title getter.
        let title: Option<Retained<NSString>> = unsafe { msg_send![web, title] };
        let title = title.map_or_default(|title| title.to_string());
        {
            let mut last = self.ivars().last_title.borrow_mut();
            if last.as_deref() == Some(title.as_str()) {
                return;
            }
            *last = Some(title.clone())
        };
        set_window_title(self.ivars().id, &title);
        emit_popup_event(
            &self.ivars().events,
            self.ivars().id,
            "title",
            &web_url(web),
            Some(&title),
            None,
        );
    }
}

/// Extracts the request URL WebKit intended for the popup.
pub(super) fn action_url(action: &AnyObject) -> String {
    let Some(action) = WKNavigationAction::cast(action) else {
        return String::new();
    };
    WKNavigationActionExt::request(action)
        .URL()
        .and_then(|u| u.absoluteString())
        .map_or_default(|s| s.to_string())
}

fn popup_count() -> usize {
    POPUPS.with(|popups| popups.borrow().len())
}

fn emit_popup_event(
    events: &ComponentContext,
    id: usize,
    phase: &str,
    url: &str,
    title: Option<&str>,
    size: Option<(f64, f64)>,
) {
    let mut payload = json!({
        "id": id,
        "phase": phase,
        "url": url,
        "count": popup_count(),
    });
    let key = POPUPS.with(|popups| {
        popups
            .borrow()
            .get(&id)
            .map(|state| state.window.isKeyWindow())
    });
    if let Some(fields) = payload.as_object_mut() {
        if let Some(title) = title {
            fields.insert("title".to_owned(), json!(title));
        }
        if let Some((width, height)) = size {
            fields.insert("width".to_owned(), json!(width));
            fields.insert("height".to_owned(), json!(height));
        }
        if let Some(key) = key {
            fields.insert("key".to_owned(), json!(key));
        }
        if let Some(mtm) = MainThreadMarker::new() {
            fields.insert(
                "appActive".to_owned(),
                json!(NSApplication::sharedApplication(mtm).isActive()),
            );
        }
    }
    events.emit("popupWindow", payload);
}

fn set_window_title(id: usize, title: &str) {
    POPUPS.with(|popups| {
        if let Some(state) = popups.borrow().get(&id) {
            state.window.setTitle(&NSString::from_str(title));
        }
    });
}

/// The finite double of a nullable `NSNumber` property of `WKWindowFeatures`:
/// nil, a non-NSNumber object and a NaN or infinite value all read as
/// missing.
fn finite_feature_number(object: Option<Retained<AnyObject>>) -> Option<f64> {
    let value = object?.downcast::<NSNumber>().ok()?.as_f64();
    value.is_finite().then_some(value)
}

const DEFAULT_POPUP_WIDTH: f64 = 600.0;
const DEFAULT_POPUP_HEIGHT: f64 = 700.0;
const MIN_POPUP_WIDTH: f64 = 240.0;
const MIN_POPUP_HEIGHT: f64 = 120.0;
const MAX_POPUP_DIMENSION: f64 = 10_000.0;
const MIN_VISIBLE_INTERSECTION_WIDTH: f64 = 100.0;
const MIN_VISIBLE_INTERSECTION_HEIGHT: f64 = 60.0;
/// A popup may overflow one screen substantially (for example because the
/// user keeps windows across a multi-display boundary), but dimensions more
/// than twice every visible screen frame are not a meaningful fit. This is a
/// deliberately coarse abuse margin, not an attempt to enforce exact screen
/// geometry: grossly oversized requests lose only their page-chosen position
/// and fall back to AppKit cascading.
const POPUP_SCREEN_FIT_FACTOR: f64 = 2.0;
const NOMINAL_POPUP_LEFT: f64 = 100.0;
const NOMINAL_POPUP_TOP: f64 = 100.0;
const FALLBACK_PRIMARY_TOP: f64 = 1_000.0;

/// A rectangle in AppKit screen coordinates, expressed without AppKit types
/// so the popup placement decision is unit-testable pure logic.
#[derive(Clone, Copy, Debug, PartialEq)]
struct LogicalRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct PopupFeatureValues {
    width: Option<f64>,
    height: Option<f64>,
    x: Option<f64>,
    y: Option<f64>,
}

/// The initial content rectangle and whether the page supplied a position
/// that survived validation. `positioned == false` means the position was
/// dropped entirely and the window must cascade rather than use either
/// coordinate from the page.
#[derive(Clone, Copy, Debug, PartialEq)]
struct PopupGeometry {
    frame: LogicalRect,
    positioned: bool,
}

fn finite_feature(value: Option<f64>) -> Option<f64> {
    value.filter(|value| value.is_finite())
}

fn edges_are_finite(rect: LogicalRect) -> bool {
    rect.x.is_finite()
        && rect.y.is_finite()
        && rect.width.is_finite()
        && rect.height.is_finite()
        && (rect.x + rect.width).is_finite()
        && (rect.y + rect.height).is_finite()
}

fn usable_visible_frame(rect: LogicalRect) -> bool {
    edges_are_finite(rect) && rect.width > 0.0 && rect.height > 0.0
}

fn meaningful_intersection(frame: LogicalRect, screen: LogicalRect) -> bool {
    if !edges_are_finite(frame) || !usable_visible_frame(screen) {
        return false;
    }
    let width = (frame.x + frame.width).min(screen.x + screen.width) - frame.x.max(screen.x);
    let height = (frame.y + frame.height).min(screen.y + screen.height) - frame.y.max(screen.y);
    width >= MIN_VISIBLE_INTERSECTION_WIDTH && height >= MIN_VISIBLE_INTERSECTION_HEIGHT
}

fn fits_any_screen(width: f64, height: f64, screens: &[LogicalRect]) -> bool {
    screens.iter().copied().any(|screen| {
        usable_visible_frame(screen)
            && width <= screen.width * POPUP_SCREEN_FIT_FACTOR
            && height <= screen.height * POPUP_SCREEN_FIT_FACTOR
    })
}

fn position_is_meaningfully_visible(frame: LogicalRect, screens: &[LogicalRect]) -> bool {
    edges_are_finite(frame)
        && fits_any_screen(frame.width, frame.height, screens)
        && screens
            .iter()
            .copied()
            .any(|screen| meaningful_intersection(frame, screen))
}

/// Pure popup placement policy. Widths below 240 px and heights below 120 px
/// clamp upward rather than failing: the page receives a more visible window,
/// never a smaller or rejected one. A position exists only when both web
/// coordinates are finite; a single coordinate is not a position. The
/// resulting AppKit frame must overlap at least one visible screen frame by
/// at least 100 x 60 px and must not grossly exceed every screen. Otherwise
/// the page-chosen position is dropped entirely in favor of cascading.
fn decide_popup_geometry(
    features: PopupFeatureValues,
    primary_screen_top: f64,
    visible_screens: &[LogicalRect],
) -> PopupGeometry {
    let feature_width = finite_feature(features.width);
    let feature_height = finite_feature(features.height);
    let feature_x = finite_feature(features.x);
    let feature_y = finite_feature(features.y);
    let width = feature_width
        .unwrap_or(DEFAULT_POPUP_WIDTH)
        .clamp(MIN_POPUP_WIDTH, MAX_POPUP_DIMENSION);
    let height = feature_height
        .unwrap_or(DEFAULT_POPUP_HEIGHT)
        .clamp(MIN_POPUP_HEIGHT, MAX_POPUP_DIMENSION);
    let primary_screen_top = if primary_screen_top.is_finite() {
        primary_screen_top
    } else {
        FALLBACK_PRIMARY_TOP
    };
    let requested_position = feature_x.zip(feature_y);
    // Web window coordinates are top-left based, while an NSRect origin is
    // bottom-left based. Missing or rejected coordinates use a stable nominal
    // position; fully unpositioned windows are cascaded after creation.
    let (x, top) = requested_position.unwrap_or((NOMINAL_POPUP_LEFT, NOMINAL_POPUP_TOP));
    let y = primary_screen_top - top - height;
    let requested_frame = LogicalRect {
        x,
        y,
        width,
        height,
    };
    let positioned = requested_position.is_some()
        && position_is_meaningfully_visible(requested_frame, visible_screens);
    // A rejected position is dropped as a whole before the window exists:
    // even the initial hidden rectangle must not carry one coordinate into
    // AppKit's cascade calculation.
    let frame = if positioned {
        requested_frame
    } else {
        LogicalRect {
            x: NOMINAL_POPUP_LEFT,
            y: primary_screen_top - NOMINAL_POPUP_TOP - height,
            width,
            height,
        }
    };
    PopupGeometry { frame, positioned }
}

/// Reads the primary-screen inversion anchor and every visible frame exactly
/// once at popup creation. `screens` ordering is AppKit's documented primary
/// screen first; `mainScreen` would follow the key window and invert web
/// coordinates against the wrong display on secondary-screen setups.
fn screen_geometry(mtm: MainThreadMarker) -> (f64, Vec<LogicalRect>) {
    let screens = NSScreen::screens(mtm);
    let mut primary_top = None;
    let mut visible = Vec::with_capacity(screens.len());
    for (index, screen) in screens.iter().enumerate() {
        if index == 0 {
            let frame = screen.frame();
            let top = frame.origin.y + frame.size.height;
            primary_top = top.is_finite().then_some(top);
        }
        let frame = screen.visibleFrame();
        visible.push(LogicalRect {
            x: frame.origin.x,
            y: frame.origin.y,
            width: frame.size.width,
            height: frame.size.height,
        });
    }
    (primary_top.unwrap_or(FALLBACK_PRIMARY_TOP), visible)
}

fn feature_values(features: &AnyObject) -> PopupFeatureValues {
    let features = WKWindowFeatures::cast(features);
    PopupFeatureValues {
        width: finite_feature_number(features.and_then(WKWindowFeaturesExt::width)),
        height: finite_feature_number(features.and_then(WKWindowFeaturesExt::height)),
        x: finite_feature_number(features.and_then(WKWindowFeaturesExt::x)),
        y: finite_feature_number(features.and_then(WKWindowFeaturesExt::y)),
    }
}

/// The popup content rectangle and whether windowFeatures supplied a screen
/// position that passed the visibility policy.
fn popup_frame(features: &AnyObject, mtm: MainThreadMarker) -> (NSRect, NSSize, bool) {
    let (primary_top, visible_screens) = screen_geometry(mtm);
    let geometry = decide_popup_geometry(feature_values(features), primary_top, &visible_screens);
    let frame = geometry.frame;
    let size = NSSize::new(frame.width, frame.height);
    (
        NSRect::new(NSPoint::new(frame.x, frame.y), size),
        size,
        geometry.positioned,
    )
}

/// Creates, displays and registers one real popup. The configuration object
/// is the exact object WebKit passed to the delegate method; copying it would
/// lose WebKit's opener/process-pool relationship.
pub(super) fn create(
    config: &AnyObject,
    action: &AnyObject,
    features: &AnyObject,
    events: &ComponentContext,
    window_creations: Rc<RefCell<VecDeque<Instant>>>,
    opener_window: Option<&NSWindow>,
) -> Option<Retained<AnyObject>> {
    if !webkit() {
        return None;
    }
    let mtm = MainThreadMarker::new()?;
    let url = action_url(action);
    let id = NEXT_POPUP_ID.with(|next| {
        let id = next.get();
        next.set(id.saturating_add(1));
        id
    });
    let (content_rect, content_size, positioned) = popup_frame(features, mtm);
    let web_frame = NSRect::new(NSPoint::new(0.0, 0.0), content_size);
    let handler = MyBroPopupHandler::new(mtm, id, events.clone(), &url, window_creations);
    let observer = MyBroPopupObserver::new(mtm, &handler);

    let web: Retained<AnyObject> = {
        // SAFETY: WebKit's documented WKWebView initializer. The exact borrowed
        // configuration object is passed through, as required by createWebView.
        let alloc: Allocated<AnyObject> = unsafe { msg_send![class(c"WKWebView")?, alloc] };
        // SAFETY: as above.
        unsafe { msg_send![alloc, initWithFrame: web_frame, configuration: config] }
    };

    {
        // SAFETY: delegates are main-thread objects; observation is removed in
        // teardown before either object is released.
        let _: () = unsafe { msg_send![&web, setNavigationDelegate: &**handler] };
        // SAFETY: as above.
        let _: () = unsafe { msg_send![&web, setUIDelegate: &**handler] };
        set_popup_observation(&web, &observer, true)
    };

    let container = NSView::new(mtm);
    container.setFrame(web_frame);
    // SAFETY: a WKWebView is an NSView.
    unsafe {
        let view = as_view(&web);
        view.setFrame(web_frame);
        view.setAutoresizingMask(
            NSAutoresizingMaskOptions::ViewWidthSizable
                | NSAutoresizingMaskOptions::ViewHeightSizable,
        );
        container.addSubview(view)
    };

    let style = NSWindowStyleMask::Titled
        | NSWindowStyleMask::Closable
        | NSWindowStyleMask::Miniaturizable
        | NSWindowStyleMask::Resizable;
    // SAFETY: AppKit's documented NSWindow initializer on the main thread.
    let window = unsafe {
        NSWindow::initWithContentRect_styleMask_backing_defer(
            NSWindow::alloc(mtm),
            content_rect,
            style,
            NSBackingStoreType::Buffered,
            false,
        )
    };
    // SAFETY: `window` is the live window created above. The registry
    // controls the lifetime, and with the flag off AppKit's release-on-close
    // cannot race Rust's ownership.
    unsafe { window.setReleasedWhenClosed(false) };
    window.setContentView(Some(&container));
    window.setTitle(&NSString::from_str("Popup"));
    // SAFETY: NSWindow's delegate is an object property. The generated typed
    // setter is protocol-constrained, while this handler implements the
    // informal delegate methods dynamically.
    unsafe {
        let _: () = msg_send![&*window, setDelegate: &**handler];
    }
    if !positioned {
        window.cascadeTopLeftFromPoint(NSPoint::new(0.0, 0.0));
    }
    // WebKit requires the returned webview to be visible for window.open to
    // succeed. Making it key is also what users expect of an OAuth popup.
    window.makeKeyAndOrderFront(None);
    // Report the actual content size after AppKit has applied the style mask
    // and frame conversion, not merely the numbers parsed from windowFeatures.
    let actual_content = window.contentRectForFrameRect(window.frame());

    let state = PopupState {
        url: url.clone(),
        window,
        opener_window: opener_window.map(Weak::from),
        web: web.clone(),
        handler,
        observer,
    };
    POPUPS.with(|popups| popups.borrow_mut().insert(id, state));
    emit_popup_event(
        events,
        id,
        "open",
        &url,
        None,
        Some((actual_content.size.width, actual_content.size.height)),
    );
    Some(web)
}

/// Registers or removes old-style KVO for the popup webview title.
fn set_popup_observation(web: &AnyObject, observer: &MyBroPopupObserver, add: bool) {
    let key_path = NSString::from_str("title");
    if add {
        // SAFETY: documented NSObject KVO registration. Removal uses the same
        // observer, key path and context as registration, before the webview and
        // observer are dropped.
        let _: () = unsafe {
            msg_send![
                web,
                addObserver: observer,
                forKeyPath: &*key_path,
                options: NSKeyValueObservingOptions::New,
                context: popup_kvo_context()
            ]
        };
    } else {
        // SAFETY: as above.
        let _: () = unsafe {
            msg_send![
                web,
                removeObserver: observer,
                forKeyPath: &*key_path,
                context: popup_kvo_context()
            ]
        };
    }
}

/// Closes a popup through `performClose:`, the documented user-close path:
/// it consults `windowShouldClose:` exactly as the red close button does,
/// which makes it the automatable proxy of a user close. The close probe
/// may veto and defer the actual close; plain `close()` would bypass the
/// delegate and must never be used for a user-close simulation.
pub(super) fn close(id: usize) -> bool {
    let window = POPUPS.with(|popups| popups.borrow().get(&id).map(|state| state.window.clone()));
    let Some(window) = window else {
        return false;
    };
    // SAFETY: NSWindow's documented performClose: with no sender.
    unsafe {
        let _: () = msg_send![&*window, performClose: std::ptr::null::<AnyObject>()];
    }
    true
}

/// 500 ms matches the tab close-flow timeout: long enough for ordinary
/// beforeunload handlers, bounded enough that a hung page cannot wedge a
/// close. Popups need it in native because no browser-shell owner exists.
const CLOSE_TIMEOUT_NS: i64 = 500_000_000;

fn popup_parts(
    id: usize,
) -> Option<(
    Retained<NSWindow>,
    Retained<AnyObject>,
    Retained<MyBroPopupHandler>,
)> {
    POPUPS.with(|popups| {
        popups.borrow().get(&id).map(|state| {
            (
                state.window.clone(),
                state.web.clone(),
                state.handler.clone(),
            )
        })
    })
}

/// Starts the native self-contained close probe of one popup: guard, probe
/// and timeout. Called only from `windowShouldClose:`, which vetoes the close
/// and lets this flow decide asynchronously.
fn request_close(id: usize) {
    let Some((_window, web, handler)) = popup_parts(id) else {
        return;
    };
    let token = next_close_token();
    handler.ivars().close_token.set(Some(token));
    emit_popup_event(
        &handler.ivars().events,
        id,
        "closeprobe",
        &web_url(&web),
        None,
        None,
    );
    close_probe::run_probe(&web, move |verdict| {
        close_probe_resolved(id, token, verdict)
    });
    let _ = dispatch2::DispatchQueue::main().after(
        dispatch2::DispatchTime::NOW.time(CLOSE_TIMEOUT_NS),
        move || {
            close_timed_out(id, token);
        },
    );
}

/// A late probe answer is meaningful only while its token still owns the
/// popup's close decision.
fn close_probe_resolved(id: usize, token: u64, verdict: close_probe::ProbeVerdict) {
    let Some((_window, web, handler)) = popup_parts(id) else {
        return;
    };
    if handler.ivars().close_token.get() != Some(token) || handler.ivars().close_confirming.get() {
        return;
    }
    match verdict {
        close_probe::ProbeVerdict::Result { cancel: true, .. } => {
            present_close_confirmation(id, token, &web, &handler);
        }
        close_probe::ProbeVerdict::Result { cancel: false, .. }
        | close_probe::ProbeVerdict::Unsupported
        | close_probe::ProbeVerdict::Invalid
        | close_probe::ProbeVerdict::Native => approve_close(id, token),
    }
}

/// The probe never answered (a hung page): fail open to close, as the tab
/// close flow does. Superseded tokens and answered confirmations are ignored.
fn close_timed_out(id: usize, token: u64) {
    let Some((_window, _web, handler)) = popup_parts(id) else {
        return;
    };
    if handler.ivars().close_token.get() != Some(token) || handler.ivars().close_confirming.get() {
        return;
    }
    approve_close(id, token);
}

/// The opener-focus decision for a close that is about to be committed.
/// A popup that is key now owns the keyboard focus being returned; one that
/// was key when its user close began keeps that ownership through its own
/// close-confirmation alert. Closing a background popup must not reorder
/// browser windows or reactivate the app.
fn opener_restore_parts(id: usize) -> (bool, Option<Retained<NSWindow>>) {
    POPUPS.with(|popups| {
        let states = popups.borrow();
        let Some(state) = states.get(&id) else {
            return (false, None);
        };
        (
            state.window.isKeyWindow() || state.handler.ivars().restore_opener_on_close.get(),
            state.opener_window.as_ref().and_then(Weak::load),
        )
    })
}

/// Move keyboard focus back just before the committed close. Doing it in this
/// order means AppKit never closes the key window, so it does not get a chance
/// to pick an arbitrary remaining window after the popup disappears. The close
/// is already approved at this point, so a close probe cannot be vetoed after
/// the focus handoff.
fn restore_opener_before_close(
    events: &ComponentContext,
    id: usize,
    parts: (bool, Option<Retained<NSWindow>>),
) {
    let (restore, opener) = parts;
    let visible = opener.as_ref().is_some_and(|opener| opener.isVisible());
    let key_before = opener.as_ref().is_some_and(|opener| opener.isKeyWindow());
    if restore
        && visible
        && let Some(opener) = opener.as_ref()
    {
        opener.makeKeyAndOrderFront(None);
    }
    let key_after = opener.as_ref().is_some_and(|opener| opener.isKeyWindow());
    let app_active =
        MainThreadMarker::new().is_some_and(|mtm| NSApplication::sharedApplication(mtm).isActive());
    events.emit(
        "popupWindow",
        json!({
            "id": id,
            "phase": "focusrestore",
            "count": popup_count(),
            "restoreOpener": restore,
            "openerCaptured": opener.is_some(),
            "openerVisible": visible,
            "openerKeyBefore": key_before,
            "openerKey": key_after,
            "appActive": app_active,
        }),
    );
}

/// Ends the guard and closes through plain `close()`: documented to skip
/// `windowShouldClose:`, so approval cannot veto itself. `windowWillClose:`
/// then runs the ordinary teardown.
fn approve_close(id: usize, token: u64) {
    let Some((window, _web, handler)) = popup_parts(id) else {
        return;
    };
    if handler.ivars().close_token.get() != Some(token) {
        return;
    }
    handler.ivars().close_token.set(None);
    let restore = opener_restore_parts(id);
    restore_opener_before_close(&handler.ivars().events, id, restore);
    window.close();
}

/// Generic browser-owned confirmation. The page's `returnValue` text is never
/// shown anywhere: it is legacy, untrusted and often blank or misleading.
fn present_close_confirmation(id: usize, token: u64, web: &AnyObject, handler: &MyBroPopupHandler) {
    let alert = NSAlert::new(handler.mtm());
    alert.setMessageText(&NSString::from_str("Leave this page?"));
    alert.setInformativeText(&NSString::from_str(
        "This page may have unsaved changes. If you leave now, those changes may be lost.",
    ));
    alert.addButtonWithTitle(&NSString::from_str("Stay"));
    alert.addButtonWithTitle(&NSString::from_str("Leave"));
    handler.ivars().close_confirming.set(true);
    *handler.ivars().close_alert.borrow_mut() = Some(alert.clone());
    emit_popup_event(
        &handler.ivars().events,
        id,
        "closeconfirm",
        &web_url(web),
        None,
        None,
    );
    super::dialogs::present_without_test_dismissal(&alert, web, move |response| {
        close_confirmation_answered(id, token, response == NSAlertSecondButtonReturn);
    });
}

fn close_confirmation_answered(id: usize, token: u64, leave: bool) {
    let Some((_window, _web, handler)) = popup_parts(id) else {
        return;
    };
    if !handler.ivars().close_confirming.get() {
        return;
    }
    handler.ivars().close_confirming.set(false);
    *handler.ivars().close_alert.borrow_mut() = None;
    if leave {
        approve_close(id, token);
    } else if handler.ivars().close_token.get() == Some(token) {
        // Stay: end the guard exactly once and leave the popup untouched.
        handler.ivars().close_token.set(None);
    }
}

/// Answers a presented close confirmation through its real buttons, so the
/// ordinary completion path runs. Harness-only affordance (like `close`):
/// production browser chrome never answers for the user, and without a
/// pending confirmation this is a no-op.
pub(super) fn answer_close(id: usize, leave: bool) -> bool {
    let alert = POPUPS.with(|popups| {
        popups
            .borrow()
            .get(&id)
            .and_then(|state| state.handler.ivars().close_alert.borrow().clone())
    });
    let Some(alert) = alert else {
        return false;
    };
    {
        // SAFETY: NSAlert's documented buttons array, NSArray's objectAtIndex: and
        // NSControl's performClick:. Buttons are Stay at 0 and Leave at 1 in the
        // order they were added. The click drives the real dismissal path.
        let buttons: *mut AnyObject = unsafe { msg_send![&*alert, buttons] };
        if buttons.is_null() {
            return false;
        }
        let index: usize = usize::from(leave);
        // SAFETY: as above.
        let button: *mut AnyObject = unsafe { msg_send![buttons, objectAtIndex: index] };
        if button.is_null() {
            return false;
        }
        // SAFETY: as above.
        let _: () = unsafe { msg_send![button, performClick: button] };
    }
    true
}

/// Detaches the object graph and removes the registry's strong ownership.
/// The final release is deferred one main-queue turn so a delegate callback
/// cannot deallocate the window or webview underneath AppKit/WebKit.
fn teardown(id: usize, close_window: bool) {
    let state = POPUPS.with(|popups| popups.borrow_mut().remove(&id));
    let Some(state) = state else { return };
    let events = state.handler.ivars().events.clone();
    let url = state.url.clone();

    set_popup_observation(&state.web, &state.observer, false);
    // SAFETY: breaks delegate/KVO edges before ownership is released. Popup
    // creation never adds a script-message handler. WebKit's copied window.open
    // configuration can inherit the parent's user-content-controller chain,
    // but that chain is shared configuration state rather than a popup-owned
    // cycle and must not be mutated here.
    let _: () = unsafe { msg_send![&state.web, stopLoading] };
    // SAFETY: as above.
    let _: () =
        unsafe { msg_send![&state.web, setNavigationDelegate: std::ptr::null::<AnyObject>()] };
    // SAFETY: as above.
    let _: () = unsafe { msg_send![&state.web, setUIDelegate: std::ptr::null::<AnyObject>()] };
    // SAFETY: as above.
    let _: () = unsafe { msg_send![&*state.window, setDelegate: std::ptr::null::<AnyObject>()] };
    // SAFETY: as above.
    let _: () = unsafe { msg_send![&state.web, removeFromSuperview] };
    state.window.setContentView(None);
    if close_window {
        state.window.close();
    }

    emit_popup_event(&events, id, "close", &url, None, None);

    let mtm = state.handler.mtm();
    let pending = dispatch2::MainThreadBound::new(state, mtm);
    // The bound value is released where it is dropped: on the main queue.
    dispatch2::DispatchQueue::main().exec_async(move || drop(pending));
}

#[cfg(test)]
mod tests {
    use super::{
        DEFAULT_POPUP_HEIGHT, DEFAULT_POPUP_WIDTH, LogicalRect, PopupFeatureValues,
        decide_popup_geometry,
    };

    const SCREEN: LogicalRect = LogicalRect {
        x: 0.0,
        y: 0.0,
        width: 1_440.0,
        height: 900.0,
    };

    fn features(
        width: Option<f64>,
        height: Option<f64>,
        x: Option<f64>,
        y: Option<f64>,
    ) -> PopupFeatureValues {
        PopupFeatureValues {
            width,
            height,
            x,
            y,
        }
    }

    fn geometry(features: PopupFeatureValues) -> super::PopupGeometry {
        decide_popup_geometry(features, 900.0, &[SCREEN])
    }

    #[test]
    fn popup_sizes_clamp_up_to_security_floors_and_stay_finite() {
        let tiny = geometry(features(Some(1.0), Some(1.0), None, None));
        assert_eq!(tiny.frame.width, 240.0);
        assert_eq!(tiny.frame.height, 120.0);
        assert!(tiny.frame.x.is_finite() && tiny.frame.y.is_finite());

        // Negative dimensions are below the floor, so the same upward clamp
        // applies; the page never gets a smaller key-bearing window.
        let negative = geometry(features(Some(-500.0), Some(-1.0), None, None));
        assert_eq!(negative.frame.width, 240.0);
        assert_eq!(negative.frame.height, 120.0);

        // Huge finite dimensions retain the pre-existing finite upper cap.
        let huge = geometry(features(Some(1.0e9), Some(1.0e9), None, None));
        assert_eq!(huge.frame.width, 10_000.0);
        assert_eq!(huge.frame.height, 10_000.0);

        // Non-finite feature input is missing input and therefore receives
        // the ordinary OAuth defaults rather than a clamp artifact.
        let nonfinite = geometry(features(Some(f64::NAN), Some(f64::INFINITY), None, None));
        assert_eq!(
            nonfinite.frame.width.to_bits(),
            DEFAULT_POPUP_WIDTH.to_bits()
        );
        assert_eq!(
            nonfinite.frame.height.to_bits(),
            DEFAULT_POPUP_HEIGHT.to_bits()
        );
    }

    #[test]
    fn real_harness_popup_geometry_is_unaffected() {
        // The real harness opens 420 x 360 popups at left=80, top=90. Those
        // values are comfortably inside every constraint and must remain exact.
        let geometry = geometry(features(Some(420.0), Some(360.0), Some(80.0), Some(90.0)));
        assert!(geometry.positioned);
        assert_eq!(
            geometry.frame,
            LogicalRect {
                x: 80.0,
                y: 450.0,
                width: 420.0,
                height: 360.0,
            }
        );
    }

    #[test]
    fn a_single_coordinate_is_not_a_position_and_is_dropped_entirely() {
        for (x, y) in [(Some(80.0), None), (None, Some(90.0))] {
            let geometry = geometry(features(Some(420.0), Some(360.0), x, y));
            assert!(!geometry.positioned);
            assert_eq!(geometry.frame.x, 100.0);
            assert_eq!(geometry.frame.y, 440.0);
        }
    }

    #[test]
    fn offscreen_and_zero_overlap_positions_fall_back_to_cascading() {
        for x in [5_000.0, -420.0] {
            let geometry = geometry(features(Some(420.0), Some(360.0), Some(x), Some(0.0)));
            assert!(!geometry.positioned, "x={x}");
            assert_eq!(geometry.frame.x, 100.0);
        }
    }

    #[test]
    fn partial_visibility_survives_exactly_at_the_100_by_60_edge() {
        // x=-320 leaves exactly the required 100 px of a 420 px-wide window on
        // the screen. One pixel farther out is only 99 px and is rejected.
        let horizontal = geometry(features(Some(420.0), Some(360.0), Some(-320.0), Some(0.0)));
        assert!(horizontal.positioned);
        let too_far = geometry(features(Some(420.0), Some(360.0), Some(-321.0), Some(0.0)));
        assert!(!too_far.positioned);

        // top=-300 places the window's bottom 60 px on the 900 px-high screen
        // after top-left to bottom-left conversion. One more pixel is 59 px.
        let vertical = geometry(features(Some(420.0), Some(360.0), Some(0.0), Some(-300.0)));
        assert!(vertical.positioned);
        let too_high = geometry(features(Some(420.0), Some(360.0), Some(0.0), Some(-301.0)));
        assert!(!too_high.positioned);
    }

    #[test]
    fn positions_larger_than_twice_every_screen_fall_back_to_cascading() {
        // The documented fit margin is twice the visible frame in both
        // dimensions. Equality still fits; one pixel beyond it does not.
        let at_margin = geometry(features(Some(2_880.0), Some(900.0), Some(0.0), Some(0.0)));
        assert!(at_margin.positioned);
        let beyond_margin = geometry(features(Some(2_881.0), Some(900.0), Some(0.0), Some(0.0)));
        assert!(!beyond_margin.positioned);
    }

    #[test]
    fn visibility_on_any_screen_not_only_the_primary_screen_counts() {
        let secondary = LogicalRect {
            x: 1_440.0,
            y: 0.0,
            width: 1_920.0,
            height: 1_080.0,
        };
        let geometry = decide_popup_geometry(
            features(Some(420.0), Some(360.0), Some(1_500.0), Some(0.0)),
            900.0,
            &[SCREEN, secondary],
        );
        assert!(geometry.positioned);
    }

    #[test]
    fn positions_cascade_when_no_visible_screen_is_available() {
        let geometry = decide_popup_geometry(
            features(Some(420.0), Some(360.0), Some(80.0), Some(90.0)),
            900.0,
            &[],
        );
        assert!(!geometry.positioned);
        assert_eq!(geometry.frame.x, 100.0);
    }
}
