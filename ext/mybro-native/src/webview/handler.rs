//! Navigation delegate, UI delegate and script-message handler object of one
//! web view, together with the per-component state it owns.

use std::{
    cell::{Cell, RefCell},
    collections::{HashSet, VecDeque},
    rc::Rc,
    time::Instant,
};

use nsh_core::{JsonValue, element::codes};
use nsh_platform_apple::web_evaluation::Evaluations;
use nsh_platform_macos::ComponentContext;
use objc2::{
    DefinedClass as _, MainThreadMarker, MainThreadOnly, define_class, msg_send,
    rc::{Retained, Weak},
    runtime::{AnyObject, Bool},
};
use objc2_app_kit::NSEventModifierFlags;
use objc2_foundation::{
    NSError, NSObject, NSObjectProtocol, NSString, NSURL, NSURLErrorFailingURLErrorKey,
};
use serde_json::json;
use zeroize::Zeroizing;

use super::authentication::AuthenticationChallenge;
use super::downloads::Downloads;
use super::geolocation::{self, Geolocation};
use super::media_capture::{MediaCaptureDeduper, capture_states};
use super::navigation_policy::{
    admit_window_creation, blocks_top_level_scheme, bridge_message_opens_tab, file_credit_key,
    insecure_exception_key, main_frame_response_target,
};
use super::navigation_state::{extension_property_bits, navigation_state, web_url};
use super::notification::WebNotifications;
use super::permissions::{PermissionKind, SitePermissions};
use super::vault::Vault;
use super::webkit_runtime::{as_view, class, describe};
use super::webkit_types::{
    WKFrameInfoExt as _, WKNavigationAction, WKNavigationActionExt, WKNavigationResponse,
    WKNavigationResponseExt, WKOpenPanelParameters, WKOpenPanelParametersExt as _, WKScriptMessage,
    WKScriptMessageExt, WKSecurityOrigin, WKSecurityOriginExt as _,
};
use super::{close_probe, dialogs, popup};
use crate::extensions;

/// The failing URL in an `NSError`'s userInfo. Foundation usually stores an
/// NSURL under `NSURLErrorFailingURLErrorKey`, but older producers can store
/// the URL string under the same key.
fn error_failing_url(error: &AnyObject) -> Option<String> {
    // SAFETY: NSError/NSDictionary/NSURL getters, sent dynamically because the
    // error arrives as the delegate method's object type.
    let info: Option<Retained<AnyObject>> = unsafe { msg_send![error, userInfo] };
    // SAFETY: as above.
    let value: Option<Retained<AnyObject>> = unsafe {
        msg_send![
            &*info?,
            objectForKey: NSURLErrorFailingURLErrorKey
        ]
    };
    let value = value?;
    if let Some(url_class) = class(c"NSURL") {
        // SAFETY: `value` was just checked to be an NSURL; absoluteString is its
        // documented nullable property.
        let is_url: Bool = unsafe { msg_send![&*value, isKindOfClass: url_class] };
        if is_url.as_bool() {
            // SAFETY: as above.
            let absolute: Option<Retained<NSString>> =
                unsafe { msg_send![&*value, absoluteString] };
            if let Some(absolute) = absolute {
                return Some(absolute.to_string());
            }
        }
    }
    let text = describe(&value);
    (!text.is_empty()).then_some(text)
}

/// The identity of a native object (a navigation) in a map.
fn download_key(object: &AnyObject) -> usize {
    std::ptr::from_ref::<AnyObject>(object) as usize
}

pub(super) struct MyBroWebIvars {
    cx: ComponentContext,
    evaluations: Rc<Evaluations>,
    downloads: Rc<Downloads>,
    /// Trusted persistent permission props plus this component's session
    /// decisions. Incognito components consult only the session half.
    pub(super) site_permissions: SitePermissions,
    navigation: Cell<Option<usize>>,
    /// Whether the committed document is still the browser-supplied HTML
    /// string. The declarative html prop alone cannot represent this because
    /// removing that prop intentionally does not navigate away.
    html_source_loaded: Cell<bool>,
    /// Identity of the navigation object returned by the HTML-string load
    /// until that navigation commits or settles. It is object identity only,
    /// never navigation or page data.
    html_navigation: Cell<Option<usize>>,
    /// Response policies that converted a navigation into a download.
    downloading: RefCell<HashSet<usize>>,
    /// The last navigation state this webview emitted; KVO reports every
    /// property transition, so identical payloads are noise rather than state.
    last_navigation_state: RefCell<Option<JsonValue>>,
    /// The last estimated-progress value this webview emitted.
    last_progress: Cell<Option<f64>>,
    /// Combined camera/microphone capture snapshots already emitted. The two
    /// KVO keys transition independently but the component event is combined.
    media_capture: RefCell<MediaCaptureDeduper>,
    /// Session-only TLS exceptions of this one component instance, keyed as
    /// `host` for the default HTTPS port and `host:port` otherwise.
    insecure_exceptions: RefCell<HashSet<String>>,
    /// CoreLocation backing of this one component instance's page shim.
    geolocation: Geolocation,
    /// Web Notification backing of this one component instance's page shim.
    pub(super) notifications: WebNotifications,
    /// Password-vault capture/prompt state of this one component instance.
    pub(super) vault: Vault,
    /// The webview whose page bridge this handler serves. Popup webviews use
    /// the exact configuration WebKit supplies, which can inherit this shared
    /// user-content controller; the weak owner lets the handler drop messages
    /// sent by those popups instead of attributing them to the tab.
    pub(super) web: RefCell<Option<Weak<AnyObject>>>,
    /// One-shot credit for a file: load explicitly commanded by browser
    /// chrome. Page-initiated file: navigations never get this credit.
    shell_file_load: RefCell<Option<String>>,
    shell_extension_load: RefCell<Option<String>>,
    /// Canonical file: keys browser chrome has opened in this component. They
    /// are the only files a later Back/Forward or Reload navigation type may
    /// revisit; page links do not widen the set.
    opened_file_loads: RefCell<HashSet<String>>,
    /// Popup windows and openInNewTab emissions share one burst budget so a
    /// page cannot route around either shape of new-window creation.
    window_creations: Rc<RefCell<VecDeque<Instant>>>,
    /// Whether this component reused the prewarmed persistent-store webview.
    pub(super) prewarm_adopted: Cell<bool>,
    /// The token of the close probe currently guarding this document, if any.
    /// While set, navigation policy cancels every navigation and new-window
    /// creation, JavaScript dialogs auto-complete, and downloads are refused:
    /// the closest documented approximation of WebKit's internal dismissal
    /// guards. It is cleared only by a matching endCloseProbe or by teardown.
    close_guard: Cell<Option<u64>>,
}

/// Both extension origin schemes: webkit-extension serves the scoped route,
/// chrome-extension the chrome-compat route. Neither can reach an OS handler
/// because WebKit serves them in-process, so policy treats them identically.
fn is_extension_scheme(scheme: &str) -> bool {
    scheme == "webkit-extension" || scheme == "chrome-extension"
}

define_class!(
    /// Navigation delegate and script message handler of one web view.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = MyBroWebIvars]
    #[name = "MyBroWebHandler"]
    pub(super) struct MyBroWebHandler;

    unsafe impl NSObjectProtocol for MyBroWebHandler {}

    impl MyBroWebHandler {
        #[unsafe(method(userContentController:didReceiveScriptMessage:))]
        fn did_receive_message(&self, _controller: &AnyObject, message: &WKScriptMessage) {
            // The weak owner comparison is object identity, not equality: a
            // popup inheriting this user-content controller through WebKit's
            // exact window.open configuration must not post into the tab's
            // bridge.
            let sender = message.web_view();
            let owner = self
                .ivars()
                .web
                .borrow()
                .as_ref()
                .and_then(Weak::load);
            let (Some(owner), Some(sender)) = (owner, sender) else {
                return;
            };
            if !std::ptr::eq(&raw const *owner, &raw const *sender) {
                log::warn!("mybro/webview: ignored script message from an inherited popup bridge");
                return;
            }
            let body = WKScriptMessageExt::body(message);
            // Vault posts carry a password across the page boundary. Every
            // bridge body is therefore zeroized on drop even though only the
            // consumed vault path ever contains secret material; WebKit's own
            // page-side copy is necessarily outside native control.
            let data = Zeroizing::new(body.map_or_default(|b| describe(&b)));
            // Page bridge messages are forgeable, so a mybro:open-tab post is
            // new-window creation just as much as window.open or target=_blank.
            // Count it in the same per-component budget before TypeScript can
            // turn it into browser UI. Explicit context-menu choices are chrome
            // gestures and do not arrive as this message type.
            if bridge_message_opens_tab(&data) && !admit_window_creation(&self.ivars().window_creations) {
                log::warn!("mybro/webview: refused open-tab bridge burst");
                return;
            }
            if self
                .ivars()
                .vault
                .handle_script_message(&sender, message, data.as_str())
            {
                return;
            }
            if self
                .ivars()
                .geolocation
                .handle_script_message(&sender, message, data.as_str())
            {
                return;
            }
            if self.ivars().notifications.handle_script_message(
                &sender,
                message,
                &data,
                &self.ivars().cx,
            ) {
                return;
            }
            self.ivars().cx.emit("message", json!({ "data": data.as_str() }));
        }

        /// Downloads and new-window navigations are native decisions; ordinary
        /// same-frame navigations stay allowed.
        #[unsafe(method(webView:decidePolicyForNavigationAction:decisionHandler:))]
        fn decide_policy(
            &self,
            _web: &AnyObject,
            action: &WKNavigationAction,
            decide: &block2::Block<dyn Fn(isize)>,
        ) {
            // While a close probe owns this document, no navigation may leave
            // or reshape it: the guard is the documented-policy approximation
            // of WebKit's internal navigation-disabler during beforeunload.
            if self.ivars().close_guard.get().is_some() {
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
            let source_origin = action
                .source_frame()
                .and_then(|frame| frame.security_origin())
                .map_or_default(|origin| geolocation::security_origin_string(&origin));
            let modifiers = action.modifier_flags();
            let navigation_type = action.navigation_type();
            let (new_window, url) = (
                frame.is_none(),
                url.and_then(|u| u.absoluteString())
                    .map_or_default(|s| s.to_string()),
            );
            let open_in_new_tab = |cx: &ComponentContext| {
                if !admit_window_creation(&self.ivars().window_creations) {
                    log::warn!("mybro/webview: refused new-tab burst from web content");
                    return;
                }
                cx.emit(
                    "openInNewTab",
                    json!({
                        "url": url,
                        "modifiers": {
                            "command": modifiers.contains(NSEventModifierFlags::Command),
                            "shift": modifiers.contains(NSEventModifierFlags::Shift),
                            "option": modifiers.contains(NSEventModifierFlags::Option),
                            "control": modifiers.contains(NSEventModifierFlags::Control),
                        },
                    }),
                );
            };
            // A shell-initiated file load is a one-shot capability consumed by
            // the next matching main-frame action. Any other main-frame action
            // clears it so a cancelled or superseded browser load cannot be
            // replayed later by page content.
            let shell_file = main_frame && scheme == "file" && self.consume_shell_file_load(&url);
            // WKNavigationTypeBackForward = 2 and WKNavigationTypeReload = 3.
            // Those types are only noise signals because script history and
            // reload calls can produce them too; the opened-file set keeps the
            // concession narrow by applying only to files browser chrome has
            // already opened in this component. This is what preserves user
            // Back/Forward gestures and Reload for local files without opening
            // file: navigation to pages in general.
            let user_file_step = main_frame
                && scheme == "file"
                && matches!(navigation_type, 2 | 3)
                && self.opened_file_load(&url);
            if main_frame && !shell_file {
                self.clear_shell_file_load();
            }
            // Same one-shot discipline as the file credit: any non-matching
            // main-frame action retires a pending extension credit, so a
            // superseded or cancelled chrome load cannot be replayed by page
            // content navigating to that exact URL later.
            let shell_extension_credit = main_frame
                && is_extension_scheme(&scheme)
                && self.consume_shell_extension_load(&url);
            if main_frame && !shell_extension_credit {
                *self.ivars().shell_extension_load.borrow_mut() = None;
            }
            if main_frame && blocks_top_level_scheme(&scheme, &url) {
                log::warn!("mybro/webview blocked top-level {scheme} navigation");
                decide.call((0isize,));
                return;
            }
            // The extension scheme is not an external scheme at all: WebKit
            // serves it inside this process, so it can never reach an OS
            // handler. Browser-chrome loads carry the one-shot credit; any
            // other initiation shape stays cancelled rather than funneled to
            // a user prompt, because a confirmation that lands the user on an
            // extension page is a phishing surface, not a choice.
            let shell_extension = shell_extension_credit;
            if is_extension_scheme(&scheme) && !shell_extension {
                if main_frame {
                    log::warn!("mybro/webview cancelled page-initiated extension navigation");
                }
                decide.call((0isize,));
                return;
            }
            if !scheme.is_empty()
                && !matches!(scheme.as_str(), "http" | "https" | "about" | "data" | "blob" | "file")
                && !is_extension_scheme(&scheme)
            {
                // WKNavigationTypeLinkActivated = 0 is only a noise filter,
                // not a trust boundary: WebKit reports a script-synthesized
                // element.click() with the same type as a human link click.
                // The browser-chrome confirmation funnel in TypeScript is the
                // security boundary. Direct assignments such as location.href
                // are still filtered here; the macOS harness observes
                // navigationType -1 for them, which is also the SDK's explicit
                // WKNavigationTypeOther value.
                if navigation_type == 0 {
                    self.ivars().cx.emit(
                        "externalNavigation",
                        json!({ "url": url, "origin": source_origin }),
                    );
                } else {
                    log::warn!(
                        "mybro/webview cancelled script-initiated external navigation (scheme {scheme}, navigationType {navigation_type})"
                    );
                }
                // WKNavigationActionPolicyCancel = 0.
                decide.call((0isize,));
                return;
            }
            if main_frame && scheme == "file" && !shell_file && !user_file_step {
                log::warn!("mybro/webview blocked page-initiated file navigation");
                decide.call((0isize,));
                return;
            }
            let download = nsh_platform_apple::web_download::should_download(action);
            if download {
                // A download attribute wins over the link's target, as it did
                // when the script bridge stepped aside for the built-in flow.
                // WKNavigationActionPolicyDownload = 2.
                decide.call((2isize,));
                return;
            }
            if new_window {
                open_in_new_tab(&self.ivars().cx);
                // WKNavigationActionPolicyCancel = 0.
                decide.call((0isize,));
                return;
            }
            // WKNavigationTypeLinkActivated = 0. WKWebView reports a
            // command-click on a same-frame link as an ordinary same-frame
            // navigation with the command modifier rather than as a
            // target-frameless new-window navigation.
            if navigation_type == 0
                && modifiers.contains(NSEventModifierFlags::Command)
                && matches!(scheme.as_str(), "http" | "https")
            {
                open_in_new_tab(&self.ivars().cx);
                decide.call((0isize,));
                return;
            }
            if main_frame {
                self.ivars().vault.note_navigation_target(&url);
            }
            // WKNavigationActionPolicyAllow = 1.
            decide.call((1isize,));
        }

        /// Server-trust challenges use only this component instance's
        /// session-memory exceptions. Every other authentication method keeps
        /// WebKit's default handling.
        #[unsafe(method(webView:didReceiveAuthenticationChallenge:completionHandler:))]
        fn authentication_challenge(
            &self,
            _web: &AnyObject,
            challenge: &AnyObject,
            complete: &block2::Block<dyn Fn(isize, *mut AnyObject)>,
        ) {
            // Foundation's documented enum values are UseCredential = 0 and
            // PerformDefaultHandling = 1.
            const USE_CREDENTIAL: isize = 0;
            const DEFAULT_HANDLING: isize = 1;
            let default = || {
                complete.call((DEFAULT_HANDLING, std::ptr::null_mut()));
            };
            // WebKit's challenge object is a forwarding
            // `WKNSURLAuthenticationChallenge`: its documented methods work
            // but its class does not implement them directly, which makes
            // objc2's debug verification panic before forwarding. The
            // `authentication` wrappers fix each documented
            // selector + signature pairing over the raw-runtime sends.
            let Some(space) = AuthenticationChallenge::new(challenge).protection_space() else {
                default();
                return;
            };
            if space
                .authentication_method()
                .map(|m| m.to_string())
                .as_deref()
                != Some("NSURLAuthenticationMethodServerTrust")
            {
                default();
                return;
            }
            let host = space.host();
            let port = space.port();
            let key = host.and_then(|host| {
                insecure_exception_key(&host.to_string(), u16::try_from(port).ok())
            });
            let Some(key) = key else {
                default();
                return;
            };
            if !self.ivars().insecure_exceptions.borrow().contains(&key) {
                default();
                return;
            }
            let Some(credential) = space.credential() else {
                default();
                return;
            };
            complete.call((
                USE_CREDENTIAL,
                (&raw const *credential).cast_mut(),
            ));
        }

        /// The page's `getUserMedia` asks the user. Answers enter the same
        /// site-permission memory as the other consent prompts.
        #[unsafe(method(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:))]
        fn media_capture(
            &self,
            web: &AnyObject,
            origin: &AnyObject,
            _frame: &AnyObject,
            kind: isize,
            decide: &block2::Block<dyn Fn(isize)>,
        ) {
            // Full origins are the security boundary here: different schemes
            // or ports on one host must not inherit camera/microphone consent.
            let origin = WKSecurityOrigin::cast(origin)
                .map_or_default(geolocation::security_origin_string);
            let permission_kind = PermissionKind::Media(kind);
            if let Some(granted) = self
                .ivars()
                .site_permissions
                .decision(&origin, permission_kind)
            {
                // WKPermissionDecisionGrant = 1, Deny = 2.
                decide.call((if granted { 1 } else { 2 },));
                return;
            }
            let permissions = self.ivars().site_permissions.clone();
            let cx = self.ivars().cx.clone();
            let decide = decide.copy();
            let prompt_origin = origin.clone();
            dialogs::media_permission(self.mtm(), web, &origin, kind, move |granted| {
                permissions.remember_decision(&prompt_origin, permission_kind, granted);
                permissions.publish_decision(&cx, &prompt_origin, permission_kind, granted);
                // WKPermissionDecisionGrant = 1, Deny = 2.
                decide.call((if granted { 1 } else { 2 },));
            });
        }

        /// macOS 27 WebKit exposes a native geolocation provider and asks the
        /// embedding app for the origin decision. Use the same consent memory as
        /// the fallback shim; on older WebKit versions this
        /// selector simply never fires.
        #[unsafe(method(webView:requestGeolocationPermissionForOrigin:initiatedByFrame:decisionHandler:))]
        fn geolocation_permission(
            &self,
            web: &AnyObject,
            origin: &AnyObject,
            _frame: &AnyObject,
            decide: &block2::Block<dyn Fn(isize)>,
        ) {
            let origin = WKSecurityOrigin::cast(origin)
                .map_or_default(geolocation::security_origin_string);
            let decide = decide.copy();
            self.ivars().geolocation.request_webview_permission(
                web,
                origin,
                move |granted| {
                    // WKPermissionDecisionGrant = 1, Deny = 2.
                    decide.call((if granted { 1 } else { 2 },));
                },
            );
        }

        /// `<input type="file">`: the open panel, the files the user chose
        /// to the page. Without this method WebKit shows nothing.
        #[unsafe(method(webView:runOpenPanelWithParameters:initiatedByFrame:completionHandler:))]
        fn run_open_panel(
            &self,
            _web: &AnyObject,
            parameters: &WKOpenPanelParameters,
            _frame: &AnyObject,
            complete: &block2::Block<dyn Fn(*mut objc2_foundation::NSArray<NSURL>)>,
        ) {
            // A file picker is modal page UI too; it must not appear during a
            // close probe. Answer with no files, as a cancel would.
            if self.ivars().close_guard.get().is_some() {
                complete.call((std::ptr::null_mut(),));
                return;
            }
            dialogs::open_panel(
                self.mtm(),
                parameters.allows_multiple_selection(),
                parameters.allows_directories(),
                complete,
            );
        }

        /// `alert()`: a sheet on the web view's window when there is one.
        #[unsafe(method(webView:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:))]
        fn java_script_alert(
            &self,
            web: &AnyObject,
            message: &NSString,
            frame: &AnyObject,
            complete: &block2::Block<dyn Fn()>,
        ) {
            // JavaScript dialogs must never appear while a close probe owns
            // the document: complete them invisibly, as WebKit's internal
            // dismissal guards do. alert has no answer, confirm is false,
            // prompt is nil.
            if self.ivars().close_guard.get().is_some() {
                complete.call(());
                return;
            }
            dialogs::java_script_alert(self.mtm(), web, frame, &message.to_string(), complete);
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
            if self.ivars().close_guard.get().is_some() {
                complete.call((Bool::NO,));
                return;
            }
            dialogs::java_script_confirm(self.mtm(), web, frame, &message.to_string(), complete);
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
            if self.ivars().close_guard.get().is_some() {
                complete.call((std::ptr::null_mut(),));
                return;
            }
            dialogs::java_script_prompt(
                self.mtm(),
                web,
                frame,
                &prompt.to_string(),
                &default_text.map_or_default(ToString::to_string),
                complete,
            );
        }


        /// `window.open` receives a real native popup. The legacy `popup`
        /// event is now only a fallback for creation failure; emitting it for
        /// a successful popup would make the browser shell open a duplicate
        /// tab and break the opener relationship the native window provides.
        #[unsafe(method(webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:))]
        fn create_web_view(
            &self,
            web: &AnyObject,
            config: &AnyObject,
            action: &AnyObject,
            features: &AnyObject,
        ) -> *mut AnyObject {
            if self.ivars().close_guard.get().is_some() {
                return std::ptr::null_mut();
            }
            if !admit_window_creation(&self.ivars().window_creations) {
                log::warn!("mybro/webview: refused popup window creation burst");
                return std::ptr::null_mut();
            }
            if let Some(popup) = popup::create(
                config,
                action,
                features,
                &self.ivars().cx,
                Rc::clone(&self.ivars().window_creations),
                // SAFETY: `web` is the WKWebView this delegate serves, an NSView.
                unsafe { as_view(web).window() }.as_deref(),
            ) {
                return Retained::autorelease_return(popup);
            }
            log::warn!("mybro/webview: popup window creation failed");
            self.ivars()
                .cx
                .emit("popup", json!({ "url": popup::action_url(action) }));
            std::ptr::null_mut()
        }

        /// What the page cannot show, or the server sends as an attachment,
        /// becomes a WebKit download.
        #[unsafe(method(webView:decidePolicyForNavigationResponse:decisionHandler:))]
        fn decide_response(
            &self,
            _web: &AnyObject,
            response: &WKNavigationResponse,
            decide: &block2::Block<dyn Fn(isize)>,
        ) {
            // A response arriving during a close probe belongs to a navigation
            // the guard is freezing; cancel rather than render or download it.
            if self.ivars().close_guard.get().is_some() {
                // WKNavigationResponsePolicyCancel = 0.
                decide.call((0isize,));
                return;
            }
            let response_target = main_frame_response_target(response);
            if let Some((scheme, url)) = response_target.as_ref()
                && blocks_top_level_scheme(scheme, url)
            {
                log::warn!("mybro/webview blocked top-level {scheme} response");
                decide.call((0isize,));
                return;
            }
            let download = nsh_platform_apple::web_download::is_download(response);
            // Conservative blob policy: a tab's top-level blob URL may continue
            // only when WebKit is converting it to a download. Blob previews do
            // not render as top-level tab documents. Popup webviews have a
            // narrow exception because blob documents are how their window
            // content is represented. Same-document blob object use (images,
            // media, workers and downloads) is unaffected by these main-frame
            // navigation decisions.
            if response_target
                .as_ref()
                .is_some_and(|(scheme, _)| scheme == "blob")
                && !download
            {
                log::warn!("mybro/webview blocked top-level blob response");
                decide.call((0isize,));
                return;
            }
            if download && let Some(navigation) = self.ivars().navigation.get() {
                self.ivars().downloading.borrow_mut().insert(navigation);
            }
            // WKNavigationResponsePolicyCancel = 0, Allow = 1, Download = 2.
            decide.call((if download {
                2
            } else {
                isize::from(WKNavigationResponseExt::can_show_mime_type(response))
            },));
        }

        #[unsafe(method(webView:navigationAction:didBecomeDownload:))]
        fn action_download(&self, _web: &AnyObject, _action: &AnyObject, download: &AnyObject) {
            if self.ivars().close_guard.get().is_some() {
                close_probe::cancel_download_object(download);
                return;
            }
            self.ivars().downloads.adopt(download);
        }

        #[unsafe(method(webView:navigationResponse:didBecomeDownload:))]
        fn response_download(
            &self,
            _web: &AnyObject,
            _response: &AnyObject,
            download: &AnyObject,
        ) {
            if self.ivars().close_guard.get().is_some() {
                close_probe::cancel_download_object(download);
                return;
            }
            self.ivars().downloads.adopt(download);
        }

        #[unsafe(method(webView:didStartProvisionalNavigation:))]
        fn did_start(&self, web: &AnyObject, navigation: Option<&AnyObject>) {
            if let Some(navigation) = navigation
                && self.ivars().html_navigation.get() != Some(download_key(navigation))
            {
                // A different main-frame navigation supersedes any HTML-string
                // load that had not committed yet. The html-source flag itself
                // is cleared only when that replacement actually commits.
                self.ivars().html_navigation.set(None);
            }
            self.ivars().evaluations.navigated();
            self.ivars().geolocation.reset_for_navigation();
            self.ivars().notifications.reset_for_navigation(&self.ivars().cx);
            self.ivars().last_progress.set(None);
            self.ivars().navigation.set(navigation.map(download_key));
            self.ivars().cx.emit("loadStart", navigation_state(web, true, self.ivars().prewarm_adopted.get()));
            self.emit_navigation_state(web, true);
        }

        /// The only public committed-navigation boundary. `WKWebView.URL` may
        /// already contain a provisional target before this callback, so the
        /// vault samples it here and stores exact-origin identity itself.
        #[unsafe(method(webView:didCommitNavigation:))]
        fn did_commit(&self, web: &AnyObject, navigation: Option<&AnyObject>) {
            if let Some(navigation) = navigation {
                let key = download_key(navigation);
                let was_html_navigation = self.ivars().html_navigation.get() == Some(key);
                self.ivars().html_navigation.set(None);
                if !was_html_navigation {
                    self.ivars().html_source_loaded.set(false);
                }
            }
            self.ivars().vault.note_committed_url(&web_url(web));
        }

        #[unsafe(method(webViewWebContentProcessDidTerminate:))]
        fn process_terminated(&self, _web: &AnyObject) {
            self.ivars().evaluations.process_terminated();
            self.ivars().geolocation.reset_for_navigation();
            self.ivars().notifications.reset_for_navigation(&self.ivars().cx);
            self.ivars().vault.process_terminated();
            self.ivars().cx.emit(
                "error",
                json!({
                    "message": "The web content process terminated",
                    "code": codes::WEBVIEW_TERMINATED,
                }),
            );
        }

        #[unsafe(method(webView:didFinishNavigation:))]
        fn did_finish(&self, web: &AnyObject, navigation: Option<&AnyObject>) {
            if let Some(navigation) = navigation {
                let key = download_key(navigation);
                if self.ivars().html_navigation.get() == Some(key) {
                    self.ivars().html_navigation.set(None);
                }
                self.ivars().downloading.borrow_mut().remove(&key);
            }
            self.ivars().cx.emit("load", navigation_state(web, false, self.ivars().prewarm_adopted.get()));
            self.emit_navigation_state(web, false);
        }

        #[unsafe(method(webView:didFailNavigation:withError:))]
        fn did_fail(
            &self,
            web: &AnyObject,
            navigation: Option<&AnyObject>,
            error: &NSError,
        ) {
            self.failed(web, navigation, error, false);
        }

        #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
        fn did_fail_provisional(
            &self,
            web: &AnyObject,
            navigation: Option<&AnyObject>,
            error: &NSError,
        ) {
            self.failed(web, navigation, error, true);
        }
    }
);

impl MyBroWebHandler {
    pub(super) fn new(
        mtm: MainThreadMarker,
        cx: ComponentContext,
        evaluations: Rc<Evaluations>,
        downloads: Rc<Downloads>,
    ) -> Retained<Self> {
        let site_permissions = SitePermissions::new();
        let this = Self::alloc(mtm).set_ivars(MyBroWebIvars {
            cx: cx.clone(),
            evaluations,
            downloads,
            site_permissions: site_permissions.clone(),
            navigation: Cell::new(None),
            html_source_loaded: Cell::new(false),
            html_navigation: Cell::new(None),
            downloading: RefCell::new(HashSet::new()),
            last_navigation_state: RefCell::new(None),
            last_progress: Cell::new(None),
            media_capture: RefCell::new(MediaCaptureDeduper::default()),
            insecure_exceptions: RefCell::new(HashSet::new()),
            geolocation: Geolocation::new(site_permissions.clone(), cx.clone(), mtm),
            notifications: WebNotifications::new(site_permissions, mtm),
            vault: Vault::new(cx, mtm),
            web: RefCell::new(None),
            shell_file_load: RefCell::new(None),
            shell_extension_load: RefCell::new(None),
            opened_file_loads: RefCell::new(HashSet::new()),
            window_creations: Rc::new(RefCell::new(VecDeque::new())),
            prewarm_adopted: Cell::new(false),
            close_guard: Cell::new(None),
        });
        // SAFETY: NSObject's designated initializer.
        unsafe { msg_send![super(this), init] }
    }

    /// Marks the document source as browser-supplied HTML and remembers only
    /// the identity of that load's navigation so its own commit does not
    /// clear the marker. The next different committed main-frame document does.
    pub(super) fn note_html_source_load(&self, navigation: Option<&AnyObject>) {
        self.ivars().html_source_loaded.set(true);
        self.ivars()
            .html_navigation
            .set(navigation.map(download_key));
    }

    /// An explicit URL load supersedes any still-uncommitted HTML load, but
    /// the html-source marker remains true until the URL document commits:
    /// during the transition the visible document can still be the HTML one.
    pub(super) fn note_url_source_load(&self) {
        self.ivars().html_navigation.set(None);
    }

    pub(super) fn html_source_loaded(&self) -> bool {
        self.ivars().html_source_loaded.get()
    }

    /// Emits a navigation state only when its observable payload changed.
    /// KVO can fire for `URL` and `title` around the same logical navigation,
    /// while the delegate callbacks report the same transitions as well.
    pub(super) fn emit_navigation_state(&self, web: &AnyObject, loading: bool) {
        let state = navigation_state(web, loading, self.ivars().prewarm_adopted.get());
        let mut last = self.ivars().last_navigation_state.borrow_mut();
        if last.as_ref() == Some(&state) {
            return;
        }
        let property_bits = extension_property_bits(last.as_ref(), &state);
        *last = Some(state.clone());
        drop(last);
        extensions::note_navigation_state(web, property_bits);
        self.ivars().cx.emit("navigationStateChange", state);
    }

    /// Emits WebKit's documented estimated-progress KVO value as a lightweight
    /// event, clamped to its documented 0...1 range and de-duplicated because
    /// unrelated navigation callbacks can make KVO report the same value again.
    pub(super) fn emit_progress(&self, web: &AnyObject) {
        // SAFETY: WKWebView's documented estimatedProgress getter.
        let progress: f64 = unsafe { msg_send![web, estimatedProgress] };
        if !progress.is_finite() {
            return;
        }
        let progress = progress.clamp(0.0, 1.0);
        if self.ivars().last_progress.get() == Some(progress) {
            return;
        }
        self.ivars().last_progress.set(Some(progress));
        self.ivars()
            .cx
            .emit("progress", json!({ "progress": progress }));
    }

    /// Emits the combined camera/microphone capture snapshot for one observed
    /// property transition. The event is deliberately combined because sleep
    /// exclusion cares about capture ownership, not which of the two KVO keys
    /// happened to report first; unchanged combined snapshots are noise.
    pub(super) fn emit_media_capture(&self, web: &AnyObject) {
        let (camera, microphone) = capture_states(web);
        let payload = {
            let mut deduper = self.ivars().media_capture.borrow_mut();
            deduper.payload(camera, microphone)
        };
        if let Some(payload) = payload {
            self.ivars().cx.emit("mediaCapture", payload);
        }
    }

    /// Arms the tokened close guard. A newer token supersedes an older one;
    /// the guard is never visible to page JavaScript.
    pub(super) fn begin_close_guard(&self, token: u64) {
        self.ivars().close_guard.set(Some(token));
    }

    /// Clears the close guard exactly once per token. A mismatched or stale
    /// token must never clear another probe's guard.
    pub(super) fn end_close_guard(&self, token: u64) {
        if self.ivars().close_guard.get() == Some(token) {
            self.ivars().close_guard.set(None);
        }
    }

    /// Stops this component's CoreLocation service before the web object graph
    /// is torn down.
    pub(super) fn geolocation_shutdown(&self) {
        self.ivars().geolocation.shutdown();
    }

    /// Closes this component's live host notifications before teardown.
    pub(super) fn notifications_shutdown(&self) {
        self.ivars().notifications.shutdown(&self.ivars().cx);
    }

    /// Destroys this component's pending captured credential before teardown.
    pub(super) fn vault_shutdown(&self) {
        self.ivars().vault.shutdown();
    }

    /// Adds a session-only server-trust exception. It belongs to this handler,
    /// hence to exactly one component instance; it is never persisted or shared
    /// across tabs.
    pub(super) fn allow_insecure(&self, host: &str, port: Option<u16>) {
        let Some(key) = insecure_exception_key(host, port) else {
            return;
        };
        if self
            .ivars()
            .insecure_exceptions
            .borrow_mut()
            .insert(key.clone())
        {
            log::warn!("mybro/webview: session-only insecure TLS exception added for {key}");
        }
    }

    /// Marks the next matching file: main-frame navigation as browser-chrome
    /// initiated. The pending credit is deliberately one-shot; only its
    /// consumption records an opened file for later Back/Forward or Reload.
    pub(super) fn mark_shell_file_load(&self, url: &str) {
        if let Some(key) = file_credit_key(url) {
            *self.ivars().shell_file_load.borrow_mut() = Some(key);
        }
        if url.starts_with("webkit-extension://") || url.starts_with("chrome-extension://") {
            *self.ivars().shell_extension_load.borrow_mut() = Some(url.to_owned());
        }
    }

    /// The extension-page counterpart of the file credit: browser chrome
    /// (the popup host, an options or welcome tab, harnesses) navigates
    /// webviews to extension pages, and WebKit reports those loads with the
    /// same navigationType a page's own `location.href` assignment carries.
    /// The one-shot exact-URL credit is what tells the two apart: a web page
    /// cannot spend it because spending requires the browser chrome to have
    /// just initiated that exact load. Page-initiated extension navigations
    /// stay cancelled — Chrome blocks top-level chrome-extension navigation
    /// from web pages as well, and extension pages that legitimately embed
    /// or reach each other are revisited with the WAR policy work (V3).
    fn consume_shell_extension_load(&self, url: &str) -> bool {
        let expected = self.ivars().shell_extension_load.borrow_mut().take();
        expected.as_deref() == Some(url)
    }

    fn consume_shell_file_load(&self, url: &str) -> bool {
        let expected = self.ivars().shell_file_load.borrow_mut().take();
        let key = file_credit_key(url);
        let opened = expected.is_some() && expected == key;
        if opened && let Some(key) = key {
            self.ivars().opened_file_loads.borrow_mut().insert(key);
        }
        opened
    }

    fn opened_file_load(&self, url: &str) -> bool {
        file_credit_key(url)
            .is_some_and(|key| self.ivars().opened_file_loads.borrow().contains(&key))
    }

    fn clear_shell_file_load(&self) {
        *self.ivars().shell_file_load.borrow_mut() = None;
    }

    fn failed(
        &self,
        web: &AnyObject,
        navigation: Option<&AnyObject>,
        error: &NSError,
        provisional: bool,
    ) {
        if let Some(navigation) = navigation
            && self.ivars().html_navigation.get() == Some(download_key(navigation))
        {
            self.ivars().html_navigation.set(None);
        }
        let downloading = navigation.is_some_and(|navigation| {
            self.ivars()
                .downloading
                .borrow_mut()
                .remove(&download_key(navigation))
        });
        // WebKit reports 102 for a navigation deliberately converted into a
        // download.
        let domain = error.domain().to_string();
        let code = error.code();
        if downloading && domain == "WebKitErrorDomain" && code == 102 {
            return;
        }
        // NSURLErrorCancelled is routine browser traffic: loading a new URL
        // cancels the in-flight navigation it replaces. It is not a failure
        // the user needs to see.
        if domain == "NSURLErrorDomain" && code == -999 {
            return;
        }
        let message = error.localizedDescription();
        let url = error_failing_url(error).unwrap_or_else(|| web_url(web));
        // Extension-page load failures are otherwise invisible: unlike web
        // pages they have no error surface the user can act on, and the
        // spike harness reads this log line as evidence.
        if url.starts_with("webkit-extension://") || url.starts_with("chrome-extension://") {
            log::warn!(
                "mybro/webview extension page failed to load: {domain} {code} {message} ({url})"
            );
        }
        self.ivars().cx.emit(
            "error",
            json!({
                "message": message.to_string(),
                "domain": domain,
                "nsError": code,
                "url": url,
                "provisional": provisional,
            }),
        );
    }
}
