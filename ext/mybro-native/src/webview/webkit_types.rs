//! Checked representations of the WebKit and CoreLocation classes this
//! module uses. The WebKit classes come from `objc2-web-kit`; the
//! crate-local extension traits below preserve mybro's deliberate defensive
//! reads where WebKit's closed-source binary is not trusted to honor every
//! header nullability or object-type contract. CoreLocation remains
//! dynamically loaded. Where a crate-local accessor has the
//! same Rust name as a generated inherent accessor, use sites invoke the
//! trait explicitly: method syntax would otherwise resolve to the generated
//! header-contract accessor and bypass mybro's chosen boundary.

use block2::DynBlock;
use objc2::{
    MainThreadMarker, MainThreadOnly, extern_class, msg_send, rc::Retained, runtime::AnyObject,
};
use objc2_app_kit::NSEventModifierFlags;
use objc2_foundation::{NSError, NSObject, NSString, NSURLRequest, NSURLResponse};
pub(crate) use objc2_web_kit::{
    WKContentRuleList, WKContentRuleListStore, WKDownload, WKFrameInfo, WKNavigationAction,
    WKNavigationResponse, WKOpenPanelParameters, WKPreferences, WKScriptMessage, WKSecurityOrigin,
    WKUserContentController, WKWebViewConfiguration, WKWebpagePreferences, WKWebsiteDataStore,
    WKWindowFeatures,
};

use crate::webview::{class, webkit};

/// Checked-cast support for the generated `WKDownload` type.
pub(crate) trait WKDownloadExt {
    /// The object as a checked download. `ClassType::class()` panics while
    /// the class is absent, so the dynamic lookup establishes availability
    /// first; a loaded WebKit class never unloads.
    fn cast(object: &AnyObject) -> Option<&Self>;
}

impl WKDownloadExt for WKDownload {
    fn cast(object: &AnyObject) -> Option<&Self> {
        class(c"WKDownload")?;
        object.downcast_ref::<Self>()
    }
}

extern_class!(
    /// The dynamically loaded `CLLocationManager` class, declared locally so
    /// its runtime class lookup introduces no CoreLocation linkage.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "CLLocationManager"]
    pub(crate) struct LocationManager;
);

extern_class!(
    /// The dynamically loaded `CLLocation` class, declared locally so its
    /// runtime class lookup introduces no CoreLocation linkage.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "CLLocation"]
    pub(crate) struct Location;
);

/// mybro's defensive factory and raw-completion boundary for
/// `WKContentRuleListStore`.
pub(crate) trait WKContentRuleListStoreExt {
    /// WebKit's default store, `None` while WebKit itself is unavailable,
    /// the store API answers nil, or the answer is not a content-rule-list
    /// store.
    fn default_store() -> Option<Retained<Self>>;

    /// The documented `lookUpContentRuleListForIdentifier:completionHandler:`
    /// lookup. A miss has no object and falls through to compilation.
    fn lookup_list(
        &self,
        identifier: &NSString,
        completion: &DynBlock<dyn Fn(*mut WKContentRuleList, *mut NSError)>,
    );

    /// The documented
    /// `compileContentRuleListForIdentifier:encodedContentRuleList:completionHandler:`
    /// compile.
    fn compile_list(
        &self,
        identifier: &NSString,
        encoded: &NSString,
        completion: &DynBlock<dyn Fn(*mut WKContentRuleList, *mut NSError)>,
    );
}

impl WKContentRuleListStoreExt for WKContentRuleListStore {
    fn default_store() -> Option<Retained<Self>> {
        if !webkit() {
            return None;
        }
        let cls = class(c"WKContentRuleListStore")?;
        // SAFETY: WebKit's documented +[WKContentRuleListStore defaultStore]
        // API (macOS 10.13+), used on the main thread. The result is read as
        // a nullable AnyObject and checked-downcast rather than trusted to be
        // the documented class, so a missing, null or wrong-class result
        // yields `None`.
        let store: Option<Retained<AnyObject>> = unsafe { msg_send![cls, defaultStore] };
        let store = store?;
        store.downcast::<Self>().ok()
    }

    fn lookup_list(
        &self,
        identifier: &NSString,
        completion: &DynBlock<dyn Fn(*mut WKContentRuleList, *mut NSError)>,
    ) {
        // SAFETY: `self` is a checked WKContentRuleListStore, this is its
        // documented lookup API (macOS 10.13+), and it is invoked on the
        // main thread with a copied completion block. The raw list pointer is
        // deliberately the same type the pre-migration mirror used: retaining
        // it is the completion boundary's only object operation. In
        // particular, no class-proving message is sent here because WebKit's
        // completion queue is not a stable contract and mybro's cross-thread
        // handoff defense forbids object access off the main thread.
        unsafe {
            self.lookUpContentRuleListForIdentifier_completionHandler(
                Some(identifier),
                Some(completion),
            )
        }
    }

    fn compile_list(
        &self,
        identifier: &NSString,
        encoded: &NSString,
        completion: &DynBlock<dyn Fn(*mut WKContentRuleList, *mut NSError)>,
    ) {
        // SAFETY: `self` is a checked WKContentRuleListStore, this is its
        // documented compile API (macOS 10.13+), and it is invoked on the
        // main thread with a copied completion block. The raw list pointer
        // boundary is the same as lookup's.
        unsafe {
            self.compileContentRuleListForIdentifier_encodedContentRuleList_completionHandler(
                Some(identifier),
                Some(encoded),
                Some(completion),
            )
        }
    }
}

/// mybro's construction and property surface for `WKWebViewConfiguration`.
pub(crate) trait WKWebViewConfigurationExt {
    /// A new configuration, `None` while the WebKit class is unavailable or
    /// the caller is not on the main thread.
    fn new_configuration() -> Option<Retained<Self>>;

    /// The documented `preferences` property (nonnull per the header).
    fn preferences(&self) -> Retained<WKPreferences>;

    /// The documented `userContentController` property (nonnull per the
    /// header).
    fn user_content_controller(&self) -> Retained<WKUserContentController>;

    /// The documented `websiteDataStore` property (nonnull per the header).
    fn website_data_store(&self) -> Retained<WKWebsiteDataStore>;

    /// The documented `setWebsiteDataStore:` property setter.
    fn set_website_data_store(&self, store: &WKWebsiteDataStore);

    /// The documented `defaultWebpagePreferences` property (nonnull per the
    /// header).
    fn default_webpage_preferences(&self) -> Retained<WKWebpagePreferences>;

    /// The deprecated `processPool` property, deliberately kept as a nullable
    /// untyped object. `objc2-web-kit` marks even the `WKProcessPool` type
    /// itself deprecated, so naming that type cannot pass mybro's
    /// zero-warning lane without a new suppression; sharing the pool remains
    /// deliberate and this hand-rolled boundary preserves it exactly.
    fn process_pool_object(&self) -> Option<Retained<AnyObject>>;

    /// The deprecated `setProcessPool:` property setter, hand-rolled for the
    /// same deliberate no-suppression boundary as `process_pool_object`.
    fn set_process_pool_object(&self, pool: &AnyObject);
}

impl WKWebViewConfigurationExt for WKWebViewConfiguration {
    fn new_configuration() -> Option<Retained<Self>> {
        class(c"WKWebViewConfiguration")?;
        let mtm = MainThreadMarker::new()?;
        // SAFETY: the dynamic lookup above established the class's
        // availability, `+new` is NSObject's documented construction API for
        // this MainThreadOnly type, and `mtm` proves the main thread.
        Some(unsafe { Self::new(mtm) })
    }

    fn preferences(&self) -> Retained<WKPreferences> {
        // SAFETY: `self` is a checked WKWebViewConfiguration, `preferences`
        // is its documented nonnull WKPreferences property, and mybro uses
        // it only on the main thread.
        unsafe { Self::preferences(self) }
    }

    fn user_content_controller(&self) -> Retained<WKUserContentController> {
        // SAFETY: `self` is a checked WKWebViewConfiguration,
        // `userContentController` is its documented nonnull property, and
        // mybro uses it only on the main thread.
        unsafe { self.userContentController() }
    }

    fn website_data_store(&self) -> Retained<WKWebsiteDataStore> {
        // SAFETY: `self` is a checked WKWebViewConfiguration,
        // `websiteDataStore` is its documented nonnull property, and mybro
        // uses it only on the main thread.
        unsafe { self.websiteDataStore() }
    }

    fn set_website_data_store(&self, store: &WKWebsiteDataStore) {
        // SAFETY: `self` is a checked WKWebViewConfiguration, `store` is a
        // checked WKWebsiteDataStore and `setWebsiteDataStore:` is the
        // documented property setter, invoked only on the main thread.
        unsafe { self.setWebsiteDataStore(store) }
    }

    fn default_webpage_preferences(&self) -> Retained<WKWebpagePreferences> {
        // SAFETY: `self` is a checked WKWebViewConfiguration,
        // `defaultWebpagePreferences` is its documented nonnull property, and
        // mybro uses it only on the main thread.
        unsafe { self.defaultWebpagePreferences() }
    }

    fn process_pool_object(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKWebViewConfiguration and this is its
        // documented processPool property, invoked only on the main thread.
        // The send stays hand-rolled because mybro deliberately still shares
        // the deprecated pool and cannot name objc2-web-kit's deprecated
        // WKProcessPool type under the zero-warning/no-suppression rule.
        unsafe { msg_send![self, processPool] }
    }

    fn set_process_pool_object(&self, pool: &AnyObject) {
        // SAFETY: `self` is a checked WKWebViewConfiguration, `pool` is the
        // process-pool object WebKit itself returned, and `setProcessPool:` is
        // the documented setter, invoked only on the main thread. The send is
        // hand-rolled for the same deprecation boundary as the getter.
        unsafe {
            let _: () = msg_send![self, setProcessPool: pool];
        }
    }
}

/// mybro's exact-signature surface for `WKPreferences`.
pub(crate) trait WKPreferencesExt {
    /// The documented `setElementFullscreenEnabled:` property setter.
    fn set_element_fullscreen_enabled(&self, enabled: bool);

    /// The documented `setJavaScriptCanOpenWindowsAutomatically:` property
    /// setter.
    fn set_java_script_can_open_windows_automatically(&self, enabled: bool);
}

impl WKPreferencesExt for WKPreferences {
    fn set_element_fullscreen_enabled(&self, enabled: bool) {
        // SAFETY: `self` is a checked WKPreferences and
        // `setElementFullscreenEnabled:` is its documented BOOL property
        // setter, invoked only on the main thread.
        unsafe { self.setElementFullscreenEnabled(enabled) }
    }

    fn set_java_script_can_open_windows_automatically(&self, enabled: bool) {
        // SAFETY: `self` is a checked WKPreferences and
        // `setJavaScriptCanOpenWindowsAutomatically:` is its documented BOOL
        // property setter, invoked only on the main thread.
        unsafe { self.setJavaScriptCanOpenWindowsAutomatically(enabled) }
    }
}

/// mybro's defensive class factories for `WKWebsiteDataStore`.
pub(crate) trait WKWebsiteDataStoreExt {
    /// The documented `+defaultDataStore`, read defensively as nullable and
    /// checked-downcast rather than reinterpreted.
    fn default_store() -> Option<Retained<Self>>;

    /// The documented `+nonPersistentDataStore`, read defensively as nullable
    /// and checked-downcast. Incognito creation treats `None` as a failure,
    /// never as permission to fall back to the persistent store.
    fn non_persistent_store() -> Option<Retained<Self>>;
}

impl WKWebsiteDataStoreExt for WKWebsiteDataStore {
    fn default_store() -> Option<Retained<Self>> {
        let cls = class(c"WKWebsiteDataStore")?;
        // SAFETY: `cls` is the live WKWebsiteDataStore class and
        // `defaultDataStore` is its documented class property, used on the
        // main thread. The result is read as a nullable AnyObject and
        // checked-downcast rather than trusted to be the documented class.
        let store: Option<Retained<AnyObject>> = unsafe { msg_send![cls, defaultDataStore] };
        let store = store?;
        store.downcast::<Self>().ok()
    }

    fn non_persistent_store() -> Option<Retained<Self>> {
        let cls = class(c"WKWebsiteDataStore")?;
        // SAFETY: `cls` is the live WKWebsiteDataStore class and
        // `nonPersistentDataStore` is its documented private-browsing store
        // factory, used on the main thread. The generated binding models the
        // result as nonnull, while mybro's fail-closed incognito boundary
        // deliberately preserves nil as `None`; the object is also
        // checked-downcast rather than reinterpreted.
        let store: Option<Retained<AnyObject>> = unsafe { msg_send![cls, nonPersistentDataStore] };
        let store = store?;
        store.downcast::<Self>().ok()
    }
}

/// mybro's checked-cast and defensive accessors for `WKSecurityOrigin`.
pub(crate) trait WKSecurityOriginExt {
    /// The object as a checked security origin. Same checked-class rationale
    /// as `WKDownloadExt::cast`.
    fn cast(object: &AnyObject) -> Option<&Self>;

    /// The documented `protocol` property, read defensively as nullable.
    fn protocol(&self) -> Option<Retained<NSString>>;

    /// The documented `host` property, read defensively as nullable.
    fn host(&self) -> Option<Retained<NSString>>;

    /// The documented `port` property.
    fn port(&self) -> isize;
}

impl WKSecurityOriginExt for WKSecurityOrigin {
    fn cast(object: &AnyObject) -> Option<&Self> {
        class(c"WKSecurityOrigin")?;
        object.downcast_ref::<Self>()
    }

    fn protocol(&self) -> Option<Retained<NSString>> {
        // SAFETY: `self` is a checked WKSecurityOrigin and `protocol` is its
        // documented NSString property. The header models it as nonnull, but
        // mybro deliberately preserves a nil read as a defensive product
        // boundary rather than trusting the closed-source implementation.
        unsafe { msg_send![self, protocol] }
    }

    fn host(&self) -> Option<Retained<NSString>> {
        // SAFETY: `self` is a checked WKSecurityOrigin and `host` is its
        // documented NSString property. As with `protocol`, the defensive
        // nullable read is intentional product behavior.
        unsafe { msg_send![self, host] }
    }

    fn port(&self) -> isize {
        // SAFETY: `self` is a checked WKSecurityOrigin, `port` is its
        // documented NSInteger property, and mybro uses it only on the main
        // thread.
        unsafe { Self::port(self) }
    }
}

/// mybro's checked-cast and defensive accessors for `WKFrameInfo`.
pub(crate) trait WKFrameInfoExt {
    /// The object as a checked frame. Same checked-class rationale as
    /// `WKDownloadExt::cast`.
    fn cast(object: &AnyObject) -> Option<&Self>;

    /// The documented `isMainFrame` property.
    fn is_main_frame(&self) -> bool;

    /// The documented `request` property, read defensively as nullable even
    /// though the header says nonnull. Invoke this trait explicitly: plain
    /// method syntax resolves to the generated nonnull accessor.
    fn request(&self) -> Option<Retained<NSURLRequest>>;

    /// The documented `securityOrigin` property, read defensively as
    /// nullable even though the header says nonnull.
    fn security_origin(&self) -> Option<Retained<WKSecurityOrigin>>;
}

impl WKFrameInfoExt for WKFrameInfo {
    fn cast(object: &AnyObject) -> Option<&Self> {
        class(c"WKFrameInfo")?;
        object.downcast_ref::<Self>()
    }

    fn is_main_frame(&self) -> bool {
        // SAFETY: `self` is a checked WKFrameInfo, `isMainFrame` is its
        // documented BOOL property, and mybro uses it only on the main
        // thread.
        unsafe { self.isMainFrame() }
    }

    fn request(&self) -> Option<Retained<NSURLRequest>> {
        // SAFETY: `self` is a checked WKFrameInfo and `request` is its
        // documented NSURLRequest property. The generated binding models it
        // as nonnull, while the nullable hand-rolled read is deliberate
        // defense against edge-case opaque or nil frame requests.
        unsafe { msg_send![self, request] }
    }

    fn security_origin(&self) -> Option<Retained<WKSecurityOrigin>> {
        // SAFETY: `self` is a checked WKFrameInfo and `securityOrigin` is its
        // documented WKSecurityOrigin property. The header models it as
        // nonnull, but the nullable read is deliberate defense against the
        // closed-source implementation violating that contract.
        unsafe { msg_send![self, securityOrigin] }
    }
}

/// mybro's defensive accessors for `WKScriptMessage`.
pub(crate) trait WKScriptMessageExt {
    /// The documented `frameInfo` property, read defensively as nullable.
    fn frame_info(&self) -> Option<Retained<WKFrameInfo>>;

    /// The documented `body` property. It is an untyped `id`, so it stays
    /// `AnyObject` here.
    fn body(&self) -> Option<Retained<AnyObject>>;

    /// The documented `webView` property, read defensively as nullable. The
    /// webview itself is not yet typed, so it stays `AnyObject` here.
    fn web_view(&self) -> Option<Retained<AnyObject>>;
}

impl WKScriptMessageExt for WKScriptMessage {
    fn frame_info(&self) -> Option<Retained<WKFrameInfo>> {
        // SAFETY: `self` is a checked WKScriptMessage and `frameInfo` is its
        // documented WKFrameInfo property. The generated header binding models
        // it as nonnull, while mybro deliberately retains the nullable read.
        unsafe { msg_send![self, frameInfo] }
    }

    fn body(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKScriptMessage and `body` is its
        // documented untyped `id` property. It deliberately remains untyped
        // and nullable here.
        unsafe { msg_send![self, body] }
    }

    fn web_view(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKScriptMessage and `webView` is its
        // documented nullable WKWebView property. The webview type is a later
        // migration slice, so the object deliberately stays untyped here.
        unsafe { msg_send![self, webView] }
    }
}

/// mybro's checked-cast and accessors for `WKNavigationAction`.
pub(crate) trait WKNavigationActionExt {
    /// The object as a checked navigation action. Same checked-class
    /// rationale as `WKDownloadExt::cast`.
    fn cast(object: &AnyObject) -> Option<&Self>;

    /// The documented `targetFrame` property; nil means the action wants a
    /// new window.
    fn target_frame(&self) -> Option<Retained<WKFrameInfo>>;

    /// The documented `request` property (nonnull per the header).
    fn request(&self) -> Retained<NSURLRequest>;

    /// The documented `sourceFrame` property (nullable).
    fn source_frame(&self) -> Option<Retained<WKFrameInfo>>;

    /// The documented `navigationType` property as its `NSInteger` value.
    fn navigation_type(&self) -> isize;

    /// The documented `modifierFlags` property.
    fn modifier_flags(&self) -> NSEventModifierFlags;
}

impl WKNavigationActionExt for WKNavigationAction {
    fn cast(object: &AnyObject) -> Option<&Self> {
        class(c"WKNavigationAction")?;
        object.downcast_ref::<Self>()
    }

    fn target_frame(&self) -> Option<Retained<WKFrameInfo>> {
        // SAFETY: `self` is a checked WKNavigationAction, `targetFrame` is its
        // documented nullable WKFrameInfo property, and mybro uses it only on
        // the main thread.
        unsafe { self.targetFrame() }
    }

    fn request(&self) -> Retained<NSURLRequest> {
        // SAFETY: `self` is a checked WKNavigationAction, `request` is its
        // documented nonnull NSURLRequest property, and mybro uses it only on
        // the main thread.
        unsafe { Self::request(self) }
    }

    fn source_frame(&self) -> Option<Retained<WKFrameInfo>> {
        // SAFETY: `self` is a checked WKNavigationAction, `sourceFrame` is its
        // documented nullable WKFrameInfo property, and mybro uses it only on
        // the main thread.
        unsafe { self.sourceFrame() }
    }

    fn navigation_type(&self) -> isize {
        // SAFETY: `self` is a checked WKNavigationAction, `navigationType` is
        // its documented WKNavigationType (NSInteger) property, and mybro
        // uses it only on the main thread.
        unsafe { self.navigationType() }.0
    }

    fn modifier_flags(&self) -> NSEventModifierFlags {
        // SAFETY: `self` is a checked WKNavigationAction, `modifierFlags` is
        // its documented NSEventModifierFlags property, and mybro uses it
        // only on the main thread.
        unsafe { self.modifierFlags() }
    }
}

/// mybro's accessors for `WKNavigationResponse`.
pub(crate) trait WKNavigationResponseExt {
    /// The documented `isForMainFrame` property.
    fn is_for_main_frame(&self) -> bool;

    /// The documented `response` property, read defensively as nullable even
    /// though the header says nonnull. Invoke this trait explicitly: plain
    /// method syntax resolves to the generated nonnull accessor.
    fn response(&self) -> Option<Retained<NSURLResponse>>;

    /// The documented `canShowMIMEType` property.
    fn can_show_mime_type(&self) -> bool;
}

impl WKNavigationResponseExt for WKNavigationResponse {
    fn is_for_main_frame(&self) -> bool {
        // SAFETY: `self` is a checked WKNavigationResponse, `isForMainFrame`
        // is its documented BOOL property, and mybro uses it only on the main
        // thread.
        unsafe { self.isForMainFrame() }
    }

    fn response(&self) -> Option<Retained<NSURLResponse>> {
        // SAFETY: `self` is a checked WKNavigationResponse and `response` is
        // its documented NSURLResponse property. The generated binding models
        // it as nonnull, while the nullable hand-rolled read is deliberate
        // defense against the closed-source implementation violating that
        // contract.
        unsafe { msg_send![self, response] }
    }

    fn can_show_mime_type(&self) -> bool {
        // SAFETY: `self` is a checked WKNavigationResponse,
        // `canShowMIMEType` is its documented BOOL property, and mybro uses
        // it only on the main thread.
        unsafe { self.canShowMIMEType() }
    }
}

/// mybro's accessors for `WKOpenPanelParameters`.
pub(crate) trait WKOpenPanelParametersExt {
    /// The documented `allowsMultipleSelection` property.
    fn allows_multiple_selection(&self) -> bool;

    /// The documented `allowsDirectories` property.
    fn allows_directories(&self) -> bool;
}

impl WKOpenPanelParametersExt for WKOpenPanelParameters {
    fn allows_multiple_selection(&self) -> bool {
        // SAFETY: `self` is a checked WKOpenPanelParameters,
        // `allowsMultipleSelection` is its documented BOOL property, and
        // mybro uses it only on the main thread.
        unsafe { self.allowsMultipleSelection() }
    }

    fn allows_directories(&self) -> bool {
        // SAFETY: `self` is a checked WKOpenPanelParameters,
        // `allowsDirectories` is its documented BOOL property, and mybro
        // uses it only on the main thread.
        unsafe { self.allowsDirectories() }
    }
}

/// mybro's checked-cast and deliberately untyped accessors for
/// `WKWindowFeatures`.
pub(crate) trait WKWindowFeaturesExt {
    /// The object as checked window features. Same checked-class rationale
    /// as `WKDownloadExt::cast`.
    fn cast(object: &AnyObject) -> Option<&Self>;

    /// The documented `width` property. Deliberately `AnyObject`, not
    /// `NSNumber`: the defensive downstream type check is product behavior.
    fn width(&self) -> Option<Retained<AnyObject>>;

    /// The documented `height` property, kept `AnyObject` like `width`.
    fn height(&self) -> Option<Retained<AnyObject>>;

    /// The documented `x` property, kept `AnyObject` like `width`.
    fn x(&self) -> Option<Retained<AnyObject>>;

    /// The documented `y` property, kept `AnyObject` like `width`.
    fn y(&self) -> Option<Retained<AnyObject>>;
}

impl WKWindowFeaturesExt for WKWindowFeatures {
    fn cast(object: &AnyObject) -> Option<&Self> {
        class(c"WKWindowFeatures")?;
        object.downcast_ref::<Self>()
    }

    fn width(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKWindowFeatures and `width` is its
        // documented nullable property. The object deliberately stays untyped
        // so the downstream finite-NSNumber check remains the type boundary.
        unsafe { msg_send![self, width] }
    }

    fn height(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKWindowFeatures and `height` is its
        // documented nullable property, with the same deliberate untyped
        // boundary as `width`.
        unsafe { msg_send![self, height] }
    }

    fn x(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKWindowFeatures and `x` is its
        // documented nullable property, with the same deliberate untyped
        // boundary as `width`.
        unsafe { msg_send![self, x] }
    }

    fn y(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKWindowFeatures and `y` is its
        // documented nullable property, with the same deliberate untyped
        // boundary as `width`.
        unsafe { msg_send![self, y] }
    }
}
