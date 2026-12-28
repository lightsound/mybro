//! Checked representations of the `WKWebExtension` classes this module uses.
//! The classes come from `objc2-web-kit`; the crate-local extension traits
//! below preserve mybro's deliberate defensive reads where WebKit's
//! closed-source binary is not trusted to honor every header nullability or
//! object-type contract, the retain-then-downcast factories that must never
//! reinterpret a missing or wrong-class result, and the raw-pointer
//! completion signatures whose defensive handling is product behavior. The
//! `class(c"WKWebExtension...")` availability prechecks remain verbatim even
//! though the generated types exist: they are the macOS <15.4 runtime gate
//! for the entire extension surface, and `ClassType::class()` panics while a
//! class is absent, so the manual gate always runs first. Where a crate-local
//! accessor has the same Rust name as a generated inherent accessor, use
//! sites invoke the trait explicitly: method syntax would otherwise resolve
//! to the generated header-contract accessor and bypass mybro's chosen
//! boundary.

use std::ops::Deref;

use block2::DynBlock;
use objc2::{
    msg_send,
    rc::{Allocated, Retained},
    runtime::{AnyObject, Bool},
};
use objc2_foundation::{NSArray, NSDictionary, NSError, NSSet, NSString, NSURL, NSUUID};
use objc2_web_kit::WKWebExtensionContextPermissionStatus;
pub(super) use objc2_web_kit::{
    WKWebExtension, WKWebExtensionContext, WKWebExtensionController,
    WKWebExtensionControllerConfiguration, WKWebExtensionDataRecord, WKWebExtensionMatchPattern,
};

use crate::webview::class;

/// mybro's checked-cast and accessors for `WKWebExtensionMatchPattern`.
pub(super) trait WKWebExtensionMatchPatternExt {
    /// The object as a checked match pattern. `ClassType::class()` panics
    /// while the dynamically loaded class is absent, so the dynamic lookup
    /// establishes availability first; a loaded WebKit class never unloads.
    fn cast(object: &AnyObject) -> Option<&Self>;

    /// The documented `string` property, read defensively as nullable to
    /// preserve the existing description-fallback behavior.
    fn pattern_string(&self) -> Option<Retained<NSString>>;

    /// The shared `allURLsMatchPattern` object WebKit reports for
    /// `<all_urls>`, read defensively as nullable.
    fn all_urls() -> Option<Retained<Self>>;

    /// The documented `matchesURL:` query on this checked match pattern.
    fn matches_url(&self, url: &NSURL) -> bool;
}

impl WKWebExtensionMatchPatternExt for WKWebExtensionMatchPattern {
    fn cast(object: &AnyObject) -> Option<&Self> {
        class(c"WKWebExtensionMatchPattern")?;
        object.downcast_ref::<Self>()
    }

    fn pattern_string(&self) -> Option<Retained<NSString>> {
        // SAFETY: `self` is a checked WKWebExtensionMatchPattern and `string`
        // is its documented NSString property. The header models it as
        // nonnull, but mybro deliberately preserves a nil read as a
        // defensive product boundary rather than trusting the closed-source
        // implementation.
        unsafe { msg_send![self, string] }
    }

    fn all_urls() -> Option<Retained<Self>> {
        let match_pattern_class = class(c"WKWebExtensionMatchPattern")?;
        // SAFETY: `match_pattern_class` is the live
        // WKWebExtensionMatchPattern class and `allURLsMatchPattern` is its
        // documented class property. The header models it as nonnull, but
        // the nullable read is deliberate defense as with `string`.
        unsafe { msg_send![match_pattern_class, allURLsMatchPattern] }
    }

    fn matches_url(&self, url: &NSURL) -> bool {
        // SAFETY: `self` is a checked WKWebExtensionMatchPattern, `url` is a
        // live NSURL and `matchesURL:` is its documented predicate, invoked
        // only on the main thread.
        unsafe { self.matchesURL(Some(url)) }
    }
}

/// mybro's checked-downcast, defensive accessors and raw-completion parse
/// boundary for `WKWebExtension`.
pub(super) trait WKWebExtensionExt {
    /// The retained object as a checked extension. `ClassType::class()`
    /// panics while the dynamically loaded class is absent, so the dynamic
    /// lookup establishes availability first; a loaded WebKit class never
    /// unloads.
    fn downcast(extension: Retained<AnyObject>) -> Option<Retained<Self>>;

    /// The documented `requestedPermissions` property, read defensively as
    /// nullable and deliberately untyped so the per-element downcast stays
    /// the type boundary.
    fn requested_permissions(&self) -> Option<Retained<AnyObject>>;

    /// The documented `optionalPermissions` property, read defensively as
    /// nullable.
    fn optional_permissions(&self) -> Option<Retained<AnyObject>>;

    /// The documented `allRequestedMatchPatterns` property, read defensively
    /// as nullable.
    fn all_requested_match_patterns(&self) -> Option<Retained<AnyObject>>;

    /// The documented `optionalPermissionMatchPatterns` property, read
    /// defensively as nullable.
    fn optional_permission_match_patterns(&self) -> Option<Retained<AnyObject>>;

    /// The documented `displayName` property, read defensively as nullable.
    fn display_name(&self) -> Option<Retained<NSString>>;

    /// The documented `displayVersion` property, read defensively as
    /// nullable.
    fn display_version(&self) -> Option<Retained<NSString>>;

    /// The documented `+extensionWithResourceBaseURL:completionHandler:`
    /// parse API. The completion's pointers stay raw `AnyObject`s so every
    /// call site's retain+downcast defensive checks apply unchanged.
    fn parse_with_resource_base_url(
        url: &NSURL,
        completion: &DynBlock<dyn Fn(*mut AnyObject, *mut AnyObject)>,
    );
}

impl WKWebExtensionExt for WKWebExtension {
    fn downcast(extension: Retained<AnyObject>) -> Option<Retained<Self>> {
        class(c"WKWebExtension")?;
        extension.downcast::<Self>().ok()
    }

    fn requested_permissions(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKWebExtension and
        // `requestedPermissions` is its documented NSSet property. The header
        // models it as nonnull and typed, but mybro deliberately preserves
        // the nil-tolerant untyped read as a defensive product boundary.
        unsafe { msg_send![self, requestedPermissions] }
    }

    fn optional_permissions(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKWebExtension and
        // `optionalPermissions` is its documented NSSet property, with the
        // same deliberate defensive boundary as `requestedPermissions`.
        unsafe { msg_send![self, optionalPermissions] }
    }

    fn all_requested_match_patterns(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKWebExtension and
        // `allRequestedMatchPatterns` is its documented NSSet property, with
        // the same deliberate defensive boundary as `requestedPermissions`.
        unsafe { msg_send![self, allRequestedMatchPatterns] }
    }

    fn optional_permission_match_patterns(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKWebExtension and
        // `optionalPermissionMatchPatterns` is its documented NSSet property,
        // with the same deliberate defensive boundary as
        // `requestedPermissions`.
        unsafe { msg_send![self, optionalPermissionMatchPatterns] }
    }

    fn display_name(&self) -> Option<Retained<NSString>> {
        // SAFETY: `self` is a checked WKWebExtension and `displayName` is its
        // documented NSString property. The nullable read is deliberate
        // defensive compatibility even though the generated binding also
        // models it as nullable.
        unsafe { msg_send![self, displayName] }
    }

    fn display_version(&self) -> Option<Retained<NSString>> {
        // SAFETY: `self` is a checked WKWebExtension and `displayVersion` is
        // its documented NSString property, with the same deliberate
        // defensive boundary as `displayName`.
        unsafe { msg_send![self, displayVersion] }
    }

    fn parse_with_resource_base_url(
        url: &NSURL,
        completion: &DynBlock<dyn Fn(*mut AnyObject, *mut AnyObject)>,
    ) {
        let Some(extension_class) = class(c"WKWebExtension") else {
            // No class, no parse: answer as WebKit would for a package it
            // could not read, so the pending load ends with an error.
            completion.call((std::ptr::null_mut(), std::ptr::null_mut()));
            return;
        };
        // SAFETY: `extension_class` is the live WKWebExtension class on the
        // main thread, `url` is a live file NSURL and
        // `extensionWithResourceBaseURL:completionHandler:` is the documented
        // public parse API taking a copied completion block; no context is
        // created or loaded from the parsed object. The raw-pointer
        // completion is deliberate: the generated typed signature would not
        // change the wire format, but every call site's retain+downcast
        // defensive checks are written against raw object pointers.
        let _: () = unsafe {
            msg_send![
                extension_class,
                extensionWithResourceBaseURL: url,
                completionHandler: completion
            ]
        };
    }
}

/// mybro's factory, configuration and query surface for
/// `WKWebExtensionContext`.
pub(super) trait WKWebExtensionContextExt {
    /// The documented `+contextForExtension:` factory. The factory object is
    /// retained first and checked-downcast, so a missing, null or wrong-class
    /// result produces `None` instead of being reinterpreted. The returned
    /// wrapper is proof the context is in its not-yet-loaded configuration
    /// phase.
    fn for_extension(extension: &WKWebExtension) -> Option<UnloadedWebExtensionContext>;

    /// The documented `hasAccessToPrivateData` setter.
    fn set_has_access_to_private_data(&self, access: bool);

    /// Clears the four granted/denied permission and match-pattern
    /// dictionaries; the properties are NSDictionary-valued. mybro clears
    /// them before loading in this flow, but WebKit does not restrict them to
    /// the unloaded phase.
    fn clear_permission_and_match_pattern_dictionaries(&self);

    /// The documented `setPermissionStatus:forPermission:` call for an
    /// `NSString` permission value.
    fn set_permission_status(&self, status: isize, permission: &NSString);

    /// The documented `setPermissionStatus:forMatchPattern:` call for a
    /// checked match pattern.
    fn set_match_pattern_status(&self, status: isize, pattern: &WKWebExtensionMatchPattern);

    /// The documented `errors` property, read defensively as nullable.
    fn errors(&self) -> Option<Retained<AnyObject>>;

    /// The documented `hasInjectedContentForURL:` query.
    fn has_injected_content_for_url(&self, url: &NSURL) -> bool;
}

impl WKWebExtensionContextExt for WKWebExtensionContext {
    fn for_extension(extension: &WKWebExtension) -> Option<UnloadedWebExtensionContext> {
        let context_class = class(c"WKWebExtensionContext")?;
        // SAFETY: `context_class` is the live WKWebExtensionContext class,
        // `extension` is a checked WKWebExtension and `contextForExtension:`
        // is the documented factory. The result is read as a nullable
        // AnyObject and checked-downcast rather than trusted to be the
        // documented class, so a missing, null or wrong-class result yields
        // `None`.
        let context: Option<Retained<AnyObject>> =
            unsafe { msg_send![context_class, contextForExtension: extension] };
        context
            .and_then(|context| context.downcast::<Self>().ok())
            .map(|context| UnloadedWebExtensionContext { context })
    }

    fn set_has_access_to_private_data(&self, access: bool) {
        // SAFETY: `self` is a checked WKWebExtensionContext and
        // `setHasAccessToPrivateData:` is its documented property setter,
        // invoked only on the main thread.
        unsafe { self.setHasAccessToPrivateData(access) }
    }

    fn clear_permission_and_match_pattern_dictionaries(&self) {
        let empty: Retained<NSDictionary<AnyObject, AnyObject>> = NSDictionary::new();
        // SAFETY: `self` is a checked WKWebExtensionContext, `empty` is a
        // live NSDictionary and the four dictionary setters are its
        // documented NSDictionary-valued properties. The sends stay
        // hand-rolled because the generated setters type the dictionaries as
        // key/value-specific `NSDictionary` instantiations while mybro's
        // boundary deliberately passes one untyped empty dictionary.
        let _: () = unsafe { msg_send![self, setGrantedPermissions: &*empty] };
        // SAFETY: as above.
        let _: () = unsafe { msg_send![self, setDeniedPermissions: &*empty] };
        // SAFETY: as above.
        let _: () = unsafe { msg_send![self, setGrantedPermissionMatchPatterns: &*empty] };
        // SAFETY: as above.
        let _: () = unsafe { msg_send![self, setDeniedPermissionMatchPatterns: &*empty] };
    }

    fn set_permission_status(&self, status: isize, permission: &NSString) {
        // SAFETY: `self` is a checked WKWebExtensionContext, `permission` is
        // a checked NSString (the exact `WKWebExtensionPermission` element
        // type) and `setPermissionStatus:forPermission:` is the documented
        // grant/deny call, invoked only on the main thread. The transparent
        // status newtype wraps the same NSInteger value mybro passes.
        unsafe {
            self.setPermissionStatus_forPermission(
                WKWebExtensionContextPermissionStatus(status),
                permission,
            )
        }
    }

    fn set_match_pattern_status(&self, status: isize, pattern: &WKWebExtensionMatchPattern) {
        // SAFETY: `self` is a checked WKWebExtensionContext, `pattern` is a
        // checked WKWebExtensionMatchPattern and
        // `setPermissionStatus:forMatchPattern:` is the documented grant/deny
        // call, invoked only on the main thread.
        unsafe {
            self.setPermissionStatus_forMatchPattern(
                WKWebExtensionContextPermissionStatus(status),
                pattern,
            )
        }
    }

    fn errors(&self) -> Option<Retained<AnyObject>> {
        // SAFETY: `self` is a checked WKWebExtensionContext and `errors` is
        // its documented NSArray property. The header models it as nonnull,
        // but mybro deliberately preserves the nil-tolerant untyped read as
        // a defensive product boundary.
        unsafe { msg_send![self, errors] }
    }

    fn has_injected_content_for_url(&self, url: &NSURL) -> bool {
        // SAFETY: `self` is a checked WKWebExtensionContext, `url` is a live
        // NSURL and `hasInjectedContentForURL:` is its documented predicate,
        // invoked only on the main thread.
        unsafe { self.hasInjectedContentForURL(url) }
    }
}

/// A checked `WKWebExtensionContext` that mybro has created but not yet
/// loaded. Owning the context in this wrapper is the proof that the pre-load
/// configuration phase applies: the setters WebKit documents as settable
/// only while the context is not loaded exist only here, and `into_context`
/// releases the checked context immediately before it is passed to
/// `loadExtensionContext:`.
pub(super) struct UnloadedWebExtensionContext {
    context: Retained<WKWebExtensionContext>,
}

impl UnloadedWebExtensionContext {
    /// The documented `uniqueIdentifier` setter; WebKit allows it only while
    /// the context is not loaded, which ownership of this wrapper proves.
    pub(super) fn set_unique_identifier(&self, identifier: &NSString) {
        // SAFETY: `self.context` is a checked WKWebExtensionContext and
        // `setUniqueIdentifier:` is its documented property setter, invoked
        // only on the main thread while the context is not loaded.
        unsafe { self.context.setUniqueIdentifier(identifier) }
    }

    /// The documented `baseURL` setter; WebKit allows it only while the
    /// context is not loaded.
    pub(super) fn set_base_url(&self, base_url: &NSURL) {
        // SAFETY: `self.context` is a checked WKWebExtensionContext and
        // `setBaseURL:` is its documented property setter, invoked only on
        // the main thread while the context is not loaded.
        unsafe { self.context.setBaseURL(base_url) }
    }

    /// The documented `unsupportedAPIs` setter; WebKit allows it only while
    /// the context is not loaded.
    pub(super) fn set_unsupported_apis(&self, apis: &NSSet<NSString>) {
        // SAFETY: `self.context` is a checked WKWebExtensionContext and
        // `setUnsupportedAPIs:` is its documented NSSet-valued property,
        // invoked only on the main thread while the context is not loaded.
        unsafe { self.context.setUnsupportedAPIs(Some(apis)) }
    }

    /// Consumes the unloaded-phase proof and returns the checked context for
    /// `loadExtensionContext:`.
    pub(super) fn into_context(self) -> Retained<WKWebExtensionContext> {
        self.context
    }
}

impl Deref for UnloadedWebExtensionContext {
    type Target = WKWebExtensionContext;

    /// Shared access to operations valid on any context state. The pre-load
    /// setters live on this wrapper, not on `WKWebExtensionContext`, so this
    /// reference cannot reach them.
    fn deref(&self) -> &Self::Target {
        &self.context
    }
}

/// mybro's defensive factory and property access for
/// `WKWebExtensionControllerConfiguration`.
pub(super) trait WKWebExtensionControllerConfigurationExt {
    /// The documented `+configurationWithIdentifier:` factory, read
    /// defensively as nullable and checked-downcast so a wrong-class result
    /// produces `None` instead of being reinterpreted.
    fn with_identifier(uuid: &NSUUID) -> Option<Retained<Self>>;

    /// The documented `isPersistent` property.
    fn is_persistent(&self) -> bool;
}

impl WKWebExtensionControllerConfigurationExt for WKWebExtensionControllerConfiguration {
    fn with_identifier(uuid: &NSUUID) -> Option<Retained<Self>> {
        let configuration_class = class(c"WKWebExtensionControllerConfiguration")?;
        // SAFETY: `configuration_class` is the live
        // WKWebExtensionControllerConfiguration class, `uuid` is a live
        // NSUUID and `configurationWithIdentifier:` is the documented
        // factory. The result is read as a nullable AnyObject and
        // checked-downcast rather than trusted to be the documented class.
        let configuration: Option<Retained<AnyObject>> =
            unsafe { msg_send![configuration_class, configurationWithIdentifier: uuid] };
        let configuration = configuration?;
        configuration.downcast::<Self>().ok()
    }

    fn is_persistent(&self) -> bool {
        // SAFETY: `self` is a checked WKWebExtensionControllerConfiguration
        // and `isPersistent` is its documented BOOL property, read only on
        // the main thread.
        unsafe { self.isPersistent() }
    }
}

/// mybro's defensive factory, load/unload boundary and data-store surface
/// for `WKWebExtensionController`.
pub(super) trait WKWebExtensionControllerExt {
    /// The documented `alloc`/`initWithConfiguration:` initializer, read
    /// defensively as nullable and checked-downcast so a wrong-class result
    /// produces `None` instead of being reinterpreted.
    fn with_configuration(
        configuration: &WKWebExtensionControllerConfiguration,
    ) -> Option<Retained<Self>>;

    /// The documented `loadExtensionContext:error:` call. WebKit's failure
    /// report is surfaced as the `NSError`'s localizedDescription.
    fn load_context(&self, context: &WKWebExtensionContext) -> Result<(), String>;

    /// The documented `unloadExtensionContext:error:` call. WebKit's failure
    /// report is surfaced as the `NSError`'s localizedDescription.
    fn unload_context(&self, context: &WKWebExtensionContext) -> Result<(), String>;

    /// The documented `allExtensionDataTypes` class property, read
    /// defensively as nullable.
    fn all_extension_data_types() -> Option<Retained<NSSet<NSString>>>;

    /// The documented `fetchDataRecordsOfTypes:completionHandler:` call. The
    /// completion's records pointer stays a raw pointer so the existing
    /// null-defensive handling is preserved even though the header declares
    /// it nonnull.
    fn fetch_data_records(
        &self,
        types: &NSSet<NSString>,
        completion: &DynBlock<dyn Fn(*mut NSArray<WKWebExtensionDataRecord>)>,
    );

    /// The documented `removeDataOfTypes:fromDataRecords:completionHandler:`
    /// call.
    fn remove_data(
        &self,
        types: &NSSet<NSString>,
        records: &NSArray<WKWebExtensionDataRecord>,
        completion: &DynBlock<dyn Fn()>,
    );
}

impl WKWebExtensionControllerExt for WKWebExtensionController {
    fn with_configuration(
        configuration: &WKWebExtensionControllerConfiguration,
    ) -> Option<Retained<Self>> {
        let controller_class = class(c"WKWebExtensionController")?;
        let controller: Option<Retained<AnyObject>> = {
            // SAFETY: `controller_class` is the live WKWebExtensionController
            // class, `configuration` is a checked
            // WKWebExtensionControllerConfiguration and
            // `alloc`/`initWithConfiguration:` is the documented initializer. The
            // result is read as a nullable AnyObject and checked-downcast rather
            // than trusted to be the documented class.
            let alloc: Allocated<AnyObject> = unsafe { msg_send![controller_class, alloc] };
            // SAFETY: as above.
            unsafe { msg_send![alloc, initWithConfiguration: configuration] }
        };
        let controller = controller?;
        controller.downcast::<Self>().ok()
    }

    fn load_context(&self, context: &WKWebExtensionContext) -> Result<(), String> {
        let mut error: Option<Retained<NSError>> = None;
        // SAFETY: `self` is a checked WKWebExtensionController, `context` is
        // a checked WKWebExtensionContext and `loadExtensionContext:error:`
        // is the documented load call with an out-error parameter. The send
        // stays hand-rolled because the generated binding fabricates a
        // generic NSError when WebKit reports failure without populating the
        // out-error, while mybro's boundary surfaces its own fallback
        // message in that case.
        let loaded: Bool =
            unsafe { msg_send![self, loadExtensionContext: context, error: Some(&mut error)] };
        if !loaded.as_bool() {
            return Err(error.map_or_else(
                || "loadExtensionContext failed".to_owned(),
                |error| error.localizedDescription().to_string(),
            ));
        }
        Ok(())
    }

    fn unload_context(&self, context: &WKWebExtensionContext) -> Result<(), String> {
        let mut error: Option<Retained<NSError>> = None;
        // SAFETY: `self` is a checked WKWebExtensionController, `context` is
        // a checked WKWebExtensionContext and `unloadExtensionContext:error:`
        // is the documented unload call with an out-error parameter, with the
        // same deliberate out-error boundary as `loadExtensionContext:`.
        let unloaded: Bool =
            unsafe { msg_send![self, unloadExtensionContext: context, error: Some(&mut error)] };
        if !unloaded.as_bool() {
            return Err(error.map_or_else(
                || "unloadExtensionContext failed".to_owned(),
                |error| error.localizedDescription().to_string(),
            ));
        }
        Ok(())
    }

    fn all_extension_data_types() -> Option<Retained<NSSet<NSString>>> {
        let controller_class = class(c"WKWebExtensionController")?;
        // SAFETY: `controller_class` is the live WKWebExtensionController
        // class and `allExtensionDataTypes` is its documented class property.
        // The header models it as nonnull, but the nullable read is
        // deliberate defense as with the other extension class properties.
        unsafe { msg_send![controller_class, allExtensionDataTypes] }
    }

    fn fetch_data_records(
        &self,
        types: &NSSet<NSString>,
        completion: &DynBlock<dyn Fn(*mut NSArray<WKWebExtensionDataRecord>)>,
    ) {
        // SAFETY: `self` is a checked WKWebExtensionController, `types` is a
        // live NSSet and `fetchDataRecordsOfTypes:completionHandler:` is the
        // documented API; the copied completion block is kept alive by
        // WebKit for the duration of the call. The send stays hand-rolled
        // because the generated completion types the records pointer as
        // nonnull, while mybro deliberately preserves the null-defensive raw
        // pointer.
        let _: () = unsafe {
            msg_send![self, fetchDataRecordsOfTypes: types, completionHandler: completion]
        };
    }

    fn remove_data(
        &self,
        types: &NSSet<NSString>,
        records: &NSArray<WKWebExtensionDataRecord>,
        completion: &DynBlock<dyn Fn()>,
    ) {
        // SAFETY: `self` is a checked WKWebExtensionController, `types` is a
        // live NSSet, `records` is a live NSArray and
        // `removeDataOfTypes:fromDataRecords:completionHandler:` is the
        // documented API; the copied completion block is kept alive by
        // WebKit for the duration of the call. `NSSet<NSString>` is the exact
        // `NSSet<WKWebExtensionDataType>` element type.
        unsafe {
            self.removeDataOfTypes_fromDataRecords_completionHandler(types, records, completion)
        }
    }
}

/// mybro's defensive accessors for `WKWebExtensionDataRecord`.
pub(super) trait WKWebExtensionDataRecordExt {
    /// The documented `uniqueIdentifier` property, read defensively as
    /// nullable.
    fn unique_identifier(&self) -> Option<Retained<NSString>>;

    /// The documented `totalSizeInBytes` property.
    fn total_size_in_bytes(&self) -> usize;

    /// The documented `containedDataTypes` property, read defensively as
    /// nullable.
    fn contained_data_types(&self) -> Option<Retained<NSSet<NSString>>>;
}

impl WKWebExtensionDataRecordExt for WKWebExtensionDataRecord {
    fn unique_identifier(&self) -> Option<Retained<NSString>> {
        // SAFETY: `self` is a checked WKWebExtensionDataRecord and
        // `uniqueIdentifier` is its documented NSString property. The header
        // models it as nonnull, but mybro deliberately preserves the
        // nil-tolerant read as a defensive product boundary.
        unsafe { msg_send![self, uniqueIdentifier] }
    }

    fn total_size_in_bytes(&self) -> usize {
        // SAFETY: `self` is a checked WKWebExtensionDataRecord and
        // `totalSizeInBytes` is its documented NSUInteger property, read only
        // on the main thread.
        unsafe { self.totalSizeInBytes() }
    }

    fn contained_data_types(&self) -> Option<Retained<NSSet<NSString>>> {
        // SAFETY: `self` is a checked WKWebExtensionDataRecord and
        // `containedDataTypes` is its documented NSSet property. The header
        // models it as nonnull, but mybro deliberately preserves the
        // nil-tolerant read as a defensive product boundary. `NSSet<NSString>`
        // is the exact `NSSet<WKWebExtensionDataType>` element type.
        unsafe { msg_send![self, containedDataTypes] }
    }
}
