use std::{path::Path, sync::mpsc, time::Duration};

use block2::RcBlock;
use objc2::{rc::Retained, runtime::AnyObject};
use objc2_foundation::{NSString, NSURL};

use super::{
    objc_collections::{match_pattern_strings, object_description, permission_strings},
    run_on_main, web_extension_available,
    webkit_types::{
        WKWebExtension, WKWebExtensionExt as _, WKWebExtensionMatchPattern,
        WKWebExtensionMatchPatternExt as _,
    },
};

#[derive(Clone, Debug, Default)]
pub(super) struct ParsedExtensionAccess {
    pub(super) required_permissions: Vec<String>,
    pub(super) required_host_patterns: Vec<String>,
    pub(super) optional_permissions: Vec<String>,
    pub(super) optional_host_patterns: Vec<String>,
    pub(super) display_name: Option<String>,
    pub(super) display_version: Option<String>,
    pub(super) all_urls_matches_file: bool,
}

/// Parses the staged package with WebKit without creating or loading a
/// context. Inspection uses WebKit's own canonical permission/match-pattern
/// sets because those are exactly what a later context can request; parsing
/// alone does not inject, emit events or write extension storage.
pub(super) fn parse_extension_for_inspection(
    package_dir: &Path,
) -> Result<ParsedExtensionAccess, String> {
    if !web_extension_available() {
        return Err("WKWebExtension is unavailable on this macOS version".to_owned());
    }
    let path = package_dir.to_path_buf();
    let (sender, receiver) = mpsc::channel();
    run_on_main(move || {
        let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
        let completion = RcBlock::new(
            move |extension_ptr: *mut AnyObject, error_ptr: *mut AnyObject| {
                // SAFETY: WebKit hands this callback live object pointers, or
                // nil, on the main thread for its duration.
                let result = if let Some(error) = unsafe { error_ptr.as_ref() } {
                    Err(object_description(error))
                } else {
                    // SAFETY: as for the error; `retain` claims a strong
                    // reference on the completion-owned extension object.
                    let extension = unsafe { Retained::retain(extension_ptr) };
                    extension.and_then(WKWebExtension::downcast).map_or_else(
                        || Err("WKWebExtension loading returned no extension".to_owned()),
                        |extension| Ok(parse_extension(&extension)),
                    )
                };
                let _ = sender.send(result);
            },
        );
        WKWebExtension::parse_with_resource_base_url(&url, &completion);
        Ok(())
    })?;
    receiver
        .recv_timeout(Duration::from_secs(20))
        .map_err(|_| "the extension package did not finish parsing".to_owned())?
}

/// Reads the checked extension's documented inspection properties through
/// the typed boundary. WebKit headers declare the string properties non-null;
/// the Option handling is kept as defensive compatibility.
fn parse_extension(extension: &WKWebExtension) -> ParsedExtensionAccess {
    let file_url = NSURL::URLWithString(&NSString::from_str("file:///etc/passwd"));
    let all_urls_matches_file = WKWebExtensionMatchPattern::all_urls()
        .is_some_and(|pattern| file_url.is_some_and(|url| pattern.matches_url(&url)));
    ParsedExtensionAccess {
        required_permissions: extension
            .requested_permissions()
            .as_deref()
            .map_or_else(Vec::new, permission_strings),
        required_host_patterns: extension
            .all_requested_match_patterns()
            .as_deref()
            .map_or_else(Vec::new, match_pattern_strings),
        optional_permissions: extension
            .optional_permissions()
            .as_deref()
            .map_or_else(Vec::new, permission_strings),
        optional_host_patterns: extension
            .optional_permission_match_patterns()
            .as_deref()
            .map_or_else(Vec::new, match_pattern_strings),
        display_name: extension
            .display_name()
            .map(|value| value.to_string())
            .filter(|value| !value.is_empty()),
        display_version: extension
            .display_version()
            .map(|value| value.to_string())
            .filter(|value| !value.is_empty()),
        all_urls_matches_file,
    }
}
