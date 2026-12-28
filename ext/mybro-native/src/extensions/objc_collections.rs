use objc2::{msg_send, rc::Retained, runtime::AnyObject};
use objc2_foundation::{NSArray, NSSet, NSString};

use super::webkit_types::{WKWebExtensionMatchPattern, WKWebExtensionMatchPatternExt};

pub(super) fn object_description(object: &AnyObject) -> String {
    // SAFETY: every NSObject implements description.
    let description: Retained<NSString> = unsafe { msg_send![object, description] };
    description.to_string()
}

/// A match-pattern object's canonical string, or its description when the
/// string is absent or the object is not a `WKWebExtensionMatchPattern`.
pub(super) fn match_pattern_string(pattern: &AnyObject) -> String {
    WKWebExtensionMatchPattern::cast(pattern)
        .and_then(WKWebExtensionMatchPatternExt::pattern_string)
        .map_or_else(|| object_description(pattern), |string| string.to_string())
}

/// Reads the elements of an `NSArray` as retained objects. An object that is
/// not an `NSArray` reads as empty.
pub(super) fn array_objects(array: &AnyObject) -> Vec<Retained<AnyObject>> {
    array
        .downcast_ref::<NSArray<AnyObject>>()
        .map_or_else(Vec::new, NSArray::to_vec)
}

/// Reads the elements of an `NSSet` as retained objects. An object that is
/// not an `NSSet` reads as empty.
pub(super) fn set_objects(set: &AnyObject) -> Vec<Retained<AnyObject>> {
    set.downcast_ref::<NSSet<AnyObject>>()
        .map_or_else(Vec::new, NSSet::to_vec)
}

/// Reads a match-pattern set as its canonical WebKit pattern strings.
pub(super) fn match_pattern_strings(set: &AnyObject) -> Vec<String> {
    let mut strings: Vec<String> = set_objects(set)
        .iter()
        .map(|pattern| match_pattern_string(pattern))
        .collect();
    strings.sort();
    strings.dedup();
    strings
}

/// Reads a permission set as strings.
pub(super) fn permission_strings(set: &AnyObject) -> Vec<String> {
    let mut strings: Vec<String> = set_objects(set)
        .iter()
        .map(|permission| object_description(permission))
        .collect();
    strings.sort();
    strings.dedup();
    strings
}
