use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};

use objc2::{
    DefinedClass as _, MainThreadMarker, MainThreadOnly, define_class, msg_send,
    rc::{Retained, Weak},
    runtime::{AnyObject, Bool},
};
use objc2_foundation::{NSArray, NSObject, NSObjectProtocol, NSString, NSURL};

use super::{
    mutation_denial::{deny_browser_mutation, deny_snapshot_capture},
    webkit_types::{WKWebExtensionContext, WKWebExtensionController},
};

pub(crate) const TAB_CHANGED_LOADING: usize = 1 << 1;
pub(crate) const TAB_CHANGED_TITLE: usize = 1 << 7;
pub(crate) const TAB_CHANGED_URL: usize = 1 << 8;

pub(super) struct TabRegistry {
    pub(super) tabs: RefCell<Vec<Weak<MyBroExtensionTab>>>,
    pub(super) active: RefCell<Weak<MyBroExtensionTab>>,
    pub(super) next_sequence: Cell<u64>,
}

impl TabRegistry {
    pub(super) fn new() -> Self {
        Self {
            tabs: RefCell::new(Vec::new()),
            active: RefCell::new(Weak::default()),
            next_sequence: Cell::new(0),
        }
    }

    pub(super) fn live_tabs(&self) -> Vec<Retained<MyBroExtensionTab>> {
        let mut tabs = self.tabs.borrow_mut();
        tabs.retain(|tab| tab.load().is_some());
        tabs.iter().filter_map(Weak::load).collect()
    }

    /// Live tabs in browser-model order. `order_key` is the browser shell's
    /// ordering input (mybro's vertical-list order); registration order is
    /// only the deterministic fallback for components that did not supply one.
    pub(super) fn ordered_tabs(&self) -> Vec<Retained<MyBroExtensionTab>> {
        let mut tabs = self.live_tabs();
        tabs.sort_by(|left, right| {
            left.ivars()
                .order_key
                .get()
                .total_cmp(&right.ivars().order_key.get())
                .then_with(|| {
                    left.ivars()
                        .registration_sequence
                        .get()
                        .cmp(&right.ivars().registration_sequence.get())
                })
        });
        tabs
    }

    pub(super) fn active_tab(&self) -> Option<Retained<MyBroExtensionTab>> {
        self.active.borrow().load()
    }

    pub(super) fn is_active(&self, tab: &MyBroExtensionTab) -> bool {
        self.active
            .borrow()
            .load()
            .is_some_and(|active| std::ptr::eq(&raw const *active, tab))
    }

    /// Clears `tab` as the active adapter, returning whether it was active.
    pub(super) fn clear_active(&self, tab: &Retained<MyBroExtensionTab>) -> bool {
        let is_active = self.is_active(tab);
        if is_active {
            *self.active.borrow_mut() = Weak::default();
        }
        is_active
    }

    pub(super) fn position(&self, needle: &MyBroExtensionTab) -> usize {
        self.ordered_tabs()
            .iter()
            .position(|tab| std::ptr::eq(&raw const **tab, needle))
            .unwrap_or(usize::MAX)
    }

    pub(super) fn register(&self, tab: &Retained<MyBroExtensionTab>) {
        let sequence = self.next_sequence.get() + 1;
        self.next_sequence.set(sequence);
        tab.ivars().registration_sequence.set(sequence);
        self.tabs.borrow_mut().push(Weak::from(tab));
    }

    pub(super) fn unregister(&self, tab: &Retained<MyBroExtensionTab>) {
        self.clear_active(tab);
        self.tabs.borrow_mut().retain(|candidate| {
            candidate
                .load()
                .is_none_or(|live| !std::ptr::eq(&raw const *live, &raw const **tab))
        });
    }
}

pub(crate) struct MyBroExtensionWindowIvars {
    pub(super) registry: Rc<TabRegistry>,
}

define_class!(
    /// The one logical browser window exposed to extension contexts.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = MyBroExtensionWindowIvars]
    #[name = "MyBroWebExtensionWindow"]
    pub(crate) struct MyBroExtensionWindow;

    unsafe impl NSObjectProtocol for MyBroExtensionWindow {}

    impl MyBroExtensionWindow {
        #[unsafe(method_id(tabsForWebExtensionContext:))]
        fn tabs_for_context(
            &self,
            _context: &AnyObject,
        ) -> Retained<NSArray<MyBroExtensionTab>> {
            let tabs = self.ivars().registry.ordered_tabs();
            NSArray::from_retained_slice(&tabs)
        }

        #[unsafe(method_id(activeTabForWebExtensionContext:))]
        fn active_tab_for_context(
            &self,
            _context: &AnyObject,
        ) -> Option<Retained<MyBroExtensionTab>> {
            self.ivars().registry.active_tab()
        }

        #[unsafe(method(windowTypeForWebExtensionContext:))]
        fn window_type_for_context(&self, _context: &AnyObject) -> isize {
            0
        }

        #[unsafe(method(windowStateForWebExtensionContext:))]
        fn window_state_for_context(&self, _context: &AnyObject) -> isize {
            0
        }

        #[unsafe(method(isPrivateForWebExtensionContext:))]
        fn is_private_for_context(&self, _context: &AnyObject) -> Bool {
            Bool::NO
        }
    }
);

impl MyBroExtensionWindow {
    pub(super) fn new(mtm: MainThreadMarker, registry: Rc<TabRegistry>) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(MyBroExtensionWindowIvars { registry });
        // SAFETY: NSObject's designated initializer on a newly allocated object.
        unsafe { msg_send![super(this), init] }
    }
}

pub(crate) struct MyBroExtensionTabIvars {
    pub(super) web: Weak<AnyObject>,
    pub(super) window: Retained<MyBroExtensionWindow>,
    pub(super) registry: Rc<TabRegistry>,
    pub(super) controller: Retained<WKWebExtensionController>,
    pub(super) order_key: Cell<f64>,
    pub(super) browser_active: Cell<bool>,
    pub(super) registration_sequence: Cell<u64>,
}

define_class!(
    /// One normal-browser webview exposed as a read-only extension tab.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = MyBroExtensionTabIvars]
    #[name = "MyBroWebExtensionTab"]
    pub(crate) struct MyBroExtensionTab;

    unsafe impl NSObjectProtocol for MyBroExtensionTab {}

    impl MyBroExtensionTab {
        #[unsafe(method_id(windowForWebExtensionContext:))]
        fn window_for_context(
            &self,
            _context: &AnyObject,
        ) -> Option<Retained<MyBroExtensionWindow>> {
            Some(self.ivars().window.clone())
        }

        #[unsafe(method(indexInWindowForWebExtensionContext:))]
        fn index_in_window_for_context(&self, _context: &AnyObject) -> usize {
            self.ivars().registry.position(self)
        }

        #[unsafe(method_id(webViewForWebExtensionContext:))]
        fn web_view_for_context(&self, _context: &AnyObject) -> Option<Retained<AnyObject>> {
            self.ivars().web.load()
        }

        #[unsafe(method_id(titleForWebExtensionContext:))]
        fn title_for_context(&self, _context: &AnyObject) -> Option<Retained<NSString>> {
            self.ivars().web.load().and_then(|web| {
                // SAFETY: the weak reference is to this tab's WKWebView, whose
                // title getter is documented public API.
                unsafe { msg_send![&web, title] }
            })
        }

        #[unsafe(method_id(urlForWebExtensionContext:))]
        fn url_for_context(&self, _context: &AnyObject) -> Option<Retained<NSURL>> {
            self.ivars().web.load().and_then(|web| {
                // SAFETY: WKWebView's documented URL getter.
                unsafe { msg_send![&web, URL] }
            })
        }

        #[unsafe(method(isLoadingCompleteForWebExtensionContext:))]
        fn is_loading_complete_for_context(&self, _context: &AnyObject) -> Bool {
            let Some(web) = self.ivars().web.load() else {
                return Bool::YES;
            };
            // SAFETY: WKWebView's documented isLoading getter.
            let loading: Bool = unsafe { msg_send![&web, isLoading] };
            Bool::new(!loading.as_bool())
        }

        #[unsafe(method(isSelectedForWebExtensionContext:))]
        fn is_selected_for_context(&self, _context: &AnyObject) -> Bool {
            Bool::new(
                self.ivars()
                    .registry
                    .active_tab()
                    .is_some_and(|active| std::ptr::eq(&raw const *active, self)),
            )
        }

        // Mutation surface: every one of these is answered with the denial
        // error and nothing else. Without these implementations WebKit would
        // fall back to driving the tab's web view directly (`loadRequest:`,
        // `reload`/`reloadFromOrigin`, `goBack`/`goForward`, `pageZoom`), so
        // the omission that looks inert in the other adapter methods is a
        // real browser-mutation leak here.
        #[unsafe(method(loadURL:forWebExtensionContext:completionHandler:))]
        fn load_url_for_context(
            &self,
            _url: &AnyObject,
            _context: &AnyObject,
            completion: &block2::Block<dyn Fn(*mut AnyObject)>,
        ) {
            deny_browser_mutation(completion);
        }

        #[unsafe(method(reloadFromOrigin:forWebExtensionContext:completionHandler:))]
        fn reload_from_origin_for_context(
            &self,
            _from_origin: Bool,
            _context: &AnyObject,
            completion: &block2::Block<dyn Fn(*mut AnyObject)>,
        ) {
            deny_browser_mutation(completion);
        }

        #[unsafe(method(goBackForWebExtensionContext:completionHandler:))]
        fn go_back_for_context(
            &self,
            _context: &AnyObject,
            completion: &block2::Block<dyn Fn(*mut AnyObject)>,
        ) {
            deny_browser_mutation(completion);
        }

        #[unsafe(method(goForwardForWebExtensionContext:completionHandler:))]
        fn go_forward_for_context(
            &self,
            _context: &AnyObject,
            completion: &block2::Block<dyn Fn(*mut AnyObject)>,
        ) {
            deny_browser_mutation(completion);
        }

        #[unsafe(method(setZoomFactor:forWebExtensionContext:completionHandler:))]
        fn set_zoom_factor_for_context(
            &self,
            _zoom_factor: f64,
            _context: &AnyObject,
            completion: &block2::Block<dyn Fn(*mut AnyObject)>,
        ) {
            deny_browser_mutation(completion);
        }

        #[unsafe(method(takeSnapshotUsingConfiguration:forWebExtensionContext:completionHandler:))]
        fn take_snapshot_for_context(
            &self,
            _configuration: &AnyObject,
            _context: &AnyObject,
            completion: &block2::Block<dyn Fn(*mut AnyObject, *mut AnyObject)>,
        ) {
            deny_snapshot_capture(completion);
        }
    }
);

impl MyBroExtensionTab {
    pub(super) fn new(
        mtm: MainThreadMarker,
        web: &AnyObject,
        window: &Retained<MyBroExtensionWindow>,
        registry: Rc<TabRegistry>,
        controller: &Retained<WKWebExtensionController>,
        order_key: f64,
        browser_active: bool,
    ) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(MyBroExtensionTabIvars {
            web: Weak::new(web),
            window: window.clone(),
            registry,
            controller: controller.clone(),
            order_key: Cell::new(order_key),
            browser_active: Cell::new(browser_active),
            registration_sequence: Cell::new(0),
        });
        // SAFETY: NSObject's designated initializer on a newly allocated object.
        unsafe { msg_send![super(this), init] }
    }

    /// The live webview of this tab while the component owns it; the weak
    /// reference is the only honest lifetime because the browser shell
    /// destroys webviews without consulting the extension registry.
    pub(super) fn webview(&self) -> Option<Retained<AnyObject>> {
        self.ivars().web.load()
    }
}

pub(crate) struct MyBroExtensionControllerDelegateIvars {
    pub(super) window: Weak<MyBroExtensionWindow>,
}

define_class!(
    /// Duck-typed controller delegate. `WKWebExtensionControllerDelegate` is
    /// absent from the Objective-C runtime protocol table on macOS 15.4+, so
    /// WebKit's optional-method lookup is satisfied by these exact selectors.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = MyBroExtensionControllerDelegateIvars]
    #[name = "MyBroWebExtensionControllerDelegate"]
    pub(crate) struct MyBroExtensionControllerDelegate;

    unsafe impl NSObjectProtocol for MyBroExtensionControllerDelegate {}

    impl MyBroExtensionControllerDelegate {
        #[unsafe(method_id(webExtensionController:openWindowsForExtensionContext:))]
        fn open_windows_for_context(
            &self,
            _controller: &AnyObject,
            _context: &AnyObject,
        ) -> Retained<NSArray<MyBroExtensionWindow>> {
            let windows: Vec<_> = self.ivars().window.load().into_iter().collect();
            NSArray::from_retained_slice(&windows)
        }

        #[unsafe(method_id(webExtensionController:focusedWindowForExtensionContext:))]
        fn focused_window_for_context(
            &self,
            _controller: &AnyObject,
            _context: &AnyObject,
        ) -> Option<Retained<MyBroExtensionWindow>> {
            self.ivars().window.load()
        }

        #[unsafe(method(webExtensionController:connectUsingMessagePort:forExtensionContext:completionHandler:))]
        fn connect_using_message_port(
            &self,
            _controller: &AnyObject,
            port: &AnyObject,
            context: &AnyObject,
            completion: &block2::Block<dyn Fn(*mut AnyObject)>,
        ) {
            super::native_channel::trace("delegate connectUsingMessagePort entered");
            super::native_channel::connect_port(port, context);
            super::native_channel::trace("delegate connect_port returned, calling completion");
            // The documented contract requires exactly one completion call;
            // a nil error accepts the connection (the refusal shape for
            // other hosts is the disconnected port, not a connect error).
            completion.call((std::ptr::null_mut(),));
            super::native_channel::trace("delegate completion returned");
        }

        #[unsafe(method(webExtensionController:sendMessage:toApplicationWithIdentifier:forExtensionContext:replyHandler:))]
        fn send_message_to_application(
            &self,
            _controller: &AnyObject,
            _message: &AnyObject,
            application_identifier: &AnyObject,
            _context: &AnyObject,
            reply: &block2::Block<dyn Fn(*mut AnyObject, *mut AnyObject)>,
        ) {
            super::native_channel::trace("delegate sendMessage one-shot entered");
            super::native_channel::send_one_shot(application_identifier, reply);
        }

        #[unsafe(method(webExtensionController:openNewTabUsingConfiguration:forExtensionContext:completionHandler:))]
        fn open_new_tab_using_configuration(
            &self,
            _controller: &AnyObject,
            configuration: &AnyObject,
            context: &AnyObject,
            completion: &block2::Block<dyn Fn(*mut AnyObject, *mut AnyObject)>,
        ) {
            super::open_new_tab::open_new_tab(configuration, context, completion);
        }

        #[unsafe(method(webExtensionController:presentPopupForAction:forExtensionContext:completionHandler:))]
        fn present_popup_for_action(
            &self,
            _controller: &AnyObject,
            action: &AnyObject,
            context: &AnyObject,
            completion: &block2::Block<dyn Fn(*mut AnyObject)>,
        ) {
            super::action_popup::present_popup(self, action, context, completion);
        }

        #[unsafe(method(popoverDidClose:))]
        fn popover_did_close(&self, notification: &AnyObject) {
            super::action_popup::popover_did_close(notification);
        }
    }
);

impl MyBroExtensionControllerDelegate {
    pub(super) fn new(
        mtm: MainThreadMarker,
        window: &Retained<MyBroExtensionWindow>,
    ) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(MyBroExtensionControllerDelegateIvars {
            window: Weak::from(window),
        });
        // SAFETY: NSObject's designated initializer on a newly allocated object.
        unsafe { msg_send![super(this), init] }
    }
}

/// The adapter-lifecycle methods of the generated `WKWebExtensionController`
/// type. Every send stays dynamic because mybro's adapters satisfy WebKit's
/// protocols only by duck-typed selector adoption, so the generated
/// protocol-object signatures do not apply.
pub(super) trait WKWebExtensionControllerAdapterExt {
    /// The documented `setDelegate:` setter. `delegate` is mybro's custom
    /// main-thread controller-delegate adapter.
    fn set_extension_delegate(&self, delegate: &MyBroExtensionControllerDelegate);

    /// The documented `didOpenWindow:` lifecycle broadcast for mybro's
    /// logical window adapter.
    fn did_open_window(&self, window: &MyBroExtensionWindow);

    /// The documented `didFocusWindow:` lifecycle broadcast.
    fn did_focus_window(&self, window: &MyBroExtensionWindow);

    /// The documented `didOpenTab:` lifecycle broadcast.
    fn did_open_tab(&self, tab: &MyBroExtensionTab);

    /// The documented `didCloseTab:windowIsClosing:` lifecycle broadcast.
    fn did_close_tab(&self, tab: &MyBroExtensionTab, window_is_closing: bool);

    /// The documented `didActivateTab:previousActiveTab:` lifecycle
    /// broadcast; `previous` is the nullable documented parameter.
    fn did_activate_tab(&self, tab: &MyBroExtensionTab, previous: Option<&MyBroExtensionTab>);

    /// The documented `didMoveTab:fromIndex:inWindow:` lifecycle broadcast.
    fn did_move_tab(&self, tab: &MyBroExtensionTab, from: usize, window: &MyBroExtensionWindow);

    /// The documented `didChangeTabProperties:forTab:` lifecycle broadcast;
    /// `properties` is the `NSUInteger` bitmask from WKWebExtensionTab.h.
    fn did_change_tab_properties(&self, properties: usize, tab: &MyBroExtensionTab);
}

impl WKWebExtensionControllerAdapterExt for WKWebExtensionController {
    fn set_extension_delegate(&self, delegate: &MyBroExtensionControllerDelegate) {
        // SAFETY: `self` is a checked WKWebExtensionController, `delegate` is
        // a live main-thread mybro adapter object and `setDelegate:` is the
        // documented setter.
        let _: () = unsafe { msg_send![self, setDelegate: delegate] };
    }

    fn did_open_window(&self, window: &MyBroExtensionWindow) {
        // SAFETY: `self` is a checked WKWebExtensionController, `window` is a
        // live main-thread mybro adapter object and `didOpenWindow:` is the
        // documented lifecycle method.
        let _: () = unsafe { msg_send![self, didOpenWindow: window] };
    }

    fn did_focus_window(&self, window: &MyBroExtensionWindow) {
        // SAFETY: `self` is a checked WKWebExtensionController, `window` is a
        // live main-thread mybro adapter object and `didFocusWindow:` is the
        // documented lifecycle method.
        let _: () = unsafe { msg_send![self, didFocusWindow: window] };
    }

    fn did_open_tab(&self, tab: &MyBroExtensionTab) {
        // SAFETY: `self` is a checked WKWebExtensionController, `tab` is a
        // live main-thread mybro adapter object and `didOpenTab:` is the
        // documented lifecycle method.
        let _: () = unsafe { msg_send![self, didOpenTab: tab] };
    }

    fn did_close_tab(&self, tab: &MyBroExtensionTab, window_is_closing: bool) {
        // SAFETY: `self` is a checked WKWebExtensionController, `tab` is a
        // live main-thread mybro adapter object and
        // `didCloseTab:windowIsClosing:` is the documented lifecycle method.
        let _: () = unsafe {
            msg_send![self, didCloseTab: tab, windowIsClosing: Bool::new(window_is_closing)]
        };
    }

    fn did_activate_tab(&self, tab: &MyBroExtensionTab, previous: Option<&MyBroExtensionTab>) {
        let _: () = {
            match previous {
                // SAFETY: `self` is a checked WKWebExtensionController, `tab` and
                // `previous` are live main-thread mybro adapter objects and
                // `didActivateTab:previousActiveTab:` is the documented lifecycle
                // method with a nullable previous tab.
                Some(previous) => unsafe {
                    msg_send![self, didActivateTab: tab, previousActiveTab: previous]
                },
                // SAFETY: as above, with nil for the absent previous tab.
                None => unsafe {
                    msg_send![
                        self,
                        didActivateTab: tab,
                        previousActiveTab: std::ptr::null::<AnyObject>()
                    ]
                },
            }
        };
    }

    fn did_move_tab(&self, tab: &MyBroExtensionTab, from: usize, window: &MyBroExtensionWindow) {
        // SAFETY: `self` is a checked WKWebExtensionController, `tab` and
        // `window` are live main-thread mybro adapter objects and
        // `didMoveTab:fromIndex:inWindow:` is the documented lifecycle
        // method.
        let _: () = unsafe { msg_send![self, didMoveTab: tab, fromIndex: from, inWindow: window] };
    }

    fn did_change_tab_properties(&self, properties: usize, tab: &MyBroExtensionTab) {
        // SAFETY: `self` is a checked WKWebExtensionController, `tab` is a
        // live main-thread mybro adapter object and
        // `didChangeTabProperties:forTab:` is the documented lifecycle
        // method.
        let _: () = unsafe { msg_send![self, didChangeTabProperties: properties, forTab: tab] };
    }
}

/// The adapter-lifecycle methods of the generated `WKWebExtensionContext`
/// type, dynamic for the same duck-typed adapter reason as the controller
/// broadcasts.
pub(super) trait WKWebExtensionContextAdapterExt {
    /// The documented `didOpenWindow:` per-context lifecycle method for
    /// mybro's logical window adapter.
    fn did_open_window(&self, window: &MyBroExtensionWindow);

    /// The documented `didFocusWindow:` per-context lifecycle method.
    fn did_focus_window(&self, window: &MyBroExtensionWindow);

    /// The documented `didOpenTab:` per-context lifecycle method.
    fn did_open_tab(&self, tab: &MyBroExtensionTab);

    /// The documented `didCloseTab:windowIsClosing:` per-context lifecycle
    /// method.
    fn did_close_tab(&self, tab: &MyBroExtensionTab, window_is_closing: bool);

    /// The documented `didActivateTab:previousActiveTab:` per-context
    /// lifecycle method; `previous` is the nullable documented parameter.
    fn did_activate_tab(&self, tab: &MyBroExtensionTab, previous: Option<&MyBroExtensionTab>);

    /// The documented `didChangeTabProperties:forTab:` per-context lifecycle
    /// method; `properties` is the `NSUInteger` bitmask from
    /// WKWebExtensionTab.h.
    fn did_change_tab_properties(&self, properties: usize, tab: &MyBroExtensionTab);
}

impl WKWebExtensionContextAdapterExt for WKWebExtensionContext {
    fn did_open_window(&self, window: &MyBroExtensionWindow) {
        // SAFETY: `self` is a checked WKWebExtensionContext, `window` is a
        // live main-thread mybro adapter object and `didOpenWindow:` is the
        // documented lifecycle method.
        let _: () = unsafe { msg_send![self, didOpenWindow: window] };
    }

    fn did_focus_window(&self, window: &MyBroExtensionWindow) {
        // SAFETY: `self` is a checked WKWebExtensionContext, `window` is a
        // live main-thread mybro adapter object and `didFocusWindow:` is the
        // documented lifecycle method.
        let _: () = unsafe { msg_send![self, didFocusWindow: window] };
    }

    fn did_open_tab(&self, tab: &MyBroExtensionTab) {
        // SAFETY: `self` is a checked WKWebExtensionContext, `tab` is a live
        // main-thread mybro adapter object and `didOpenTab:` is the
        // documented lifecycle method.
        let _: () = unsafe { msg_send![self, didOpenTab: tab] };
    }

    fn did_close_tab(&self, tab: &MyBroExtensionTab, window_is_closing: bool) {
        // SAFETY: `self` is a checked WKWebExtensionContext, `tab` is a live
        // main-thread mybro adapter object and
        // `didCloseTab:windowIsClosing:` is the documented lifecycle method.
        let _: () = unsafe {
            msg_send![self, didCloseTab: tab, windowIsClosing: Bool::new(window_is_closing)]
        };
    }

    fn did_activate_tab(&self, tab: &MyBroExtensionTab, previous: Option<&MyBroExtensionTab>) {
        let _: () = {
            match previous {
                // SAFETY: `self` is a checked WKWebExtensionContext, `tab` and
                // `previous` are live main-thread mybro adapter objects and
                // `didActivateTab:previousActiveTab:` is the documented lifecycle
                // method with a nullable previous tab.
                Some(previous) => unsafe {
                    msg_send![self, didActivateTab: tab, previousActiveTab: previous]
                },
                // SAFETY: as above, with nil for the absent previous tab.
                None => unsafe {
                    msg_send![
                        self,
                        didActivateTab: tab,
                        previousActiveTab: std::ptr::null::<AnyObject>()
                    ]
                },
            }
        };
    }

    fn did_change_tab_properties(&self, properties: usize, tab: &MyBroExtensionTab) {
        // SAFETY: `self` is a checked WKWebExtensionContext, `tab` is a live
        // main-thread mybro adapter object and
        // `didChangeTabProperties:forTab:` is the documented lifecycle
        // method.
        let _: () = unsafe { msg_send![self, didChangeTabProperties: properties, forTab: tab] };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2::sel;

    #[test]
    fn controller_delegate_exposes_the_native_messaging_selectors() {
        use objc2::ClassType as _;
        let class = MyBroExtensionControllerDelegate::class();
        for selector in [
            sel!(webExtensionController:connectUsingMessagePort:forExtensionContext:completionHandler:),
            sel!(webExtensionController:sendMessage:toApplicationWithIdentifier:forExtensionContext:replyHandler:),
        ] {
            // SAFETY: instancesRespondToSelector: is a documented NSObject
            // class method; the class object outlives the test.
            let responds: Bool = unsafe { msg_send![class, instancesRespondToSelector: selector] };
            assert!(responds.as_bool(), "missing selector {selector:?}");
        }
    }
}
