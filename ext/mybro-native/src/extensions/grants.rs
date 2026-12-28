use objc2_foundation::NSString;

use super::{
    GRANTED_EXPLICITLY,
    objc_collections::{match_pattern_string, object_description, set_objects},
    webkit_types::{
        WKWebExtension, WKWebExtensionContext, WKWebExtensionContextExt as _,
        WKWebExtensionExt as _, WKWebExtensionMatchPattern, WKWebExtensionMatchPatternExt as _,
    },
};

/// Grants every permission WebKit parsed from the fixture manifest on the
/// main thread. Permission elements are `NSString` values; a malformed
/// wrong-class element is not sent to the grant call.
pub(super) fn grant_requested_permissions(
    extension_object: &WKWebExtension,
    context: &WKWebExtensionContext,
) -> Vec<String> {
    let Some(requested) = extension_object.requested_permissions() else {
        return Vec::new();
    };
    let permissions = set_objects(&requested);
    for permission in &permissions {
        if let Some(permission) = permission.downcast_ref::<NSString>() {
            context.set_permission_status(GRANTED_EXPLICITLY, permission);
        }
    }
    permissions
        .iter()
        .map(|object| object_description(object))
        .collect()
}

/// Grants every requested host match pattern, including declarative
/// content-script matches, as the milestone-0 fixture requires, on the main
/// thread. A malformed wrong-class element is not sent to the grant call.
pub(super) fn grant_requested_match_patterns(
    extension_object: &WKWebExtension,
    context: &WKWebExtensionContext,
) -> Vec<String> {
    let Some(requested) = extension_object.all_requested_match_patterns() else {
        return Vec::new();
    };
    let patterns = set_objects(&requested);
    let mut strings = Vec::new();
    for pattern in &patterns {
        if let Some(pattern) = WKWebExtensionMatchPattern::cast(pattern) {
            context.set_match_pattern_status(GRANTED_EXPLICITLY, pattern);
        }
        strings.push(match_pattern_string(pattern));
    }
    strings.sort();
    strings
}
