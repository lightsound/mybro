use std::path::PathBuf;

use super::{
    inspection_parse::parse_extension_for_inspection,
    random_uuid::random_uuid,
    services::{services_result, services_result_mut},
};
use crate::extension_store::{self, InspectedExtension};

pub(super) fn inspect_impl(path: String) -> Result<InspectedExtension, String> {
    let source = PathBuf::from(path);
    let token = random_uuid()?;
    let root = services_result(|services| services.root.clone())?;
    let (mut inspection, _) = extension_store::stage_package(&root, &source, &token)?;
    let parsed = match parse_extension_for_inspection(&inspection.staged_dir) {
        Ok(parsed) => parsed,
        Err(error) => {
            let _ = crate::ext_package::remove_tree(&inspection.staged_dir);
            return Err(format!(
                "WebKit could not parse the extension package: {error}"
            ));
        }
    };
    if parsed.all_urls_matches_file
        && (parsed
            .required_host_patterns
            .iter()
            .chain(parsed.optional_host_patterns.iter())
            .any(|pattern| pattern == "<all_urls>")
            || inspection
                .metadata
                .required_host_patterns
                .iter()
                .chain(inspection.metadata.optional_host_patterns.iter())
                .any(|pattern| pattern == "<all_urls>"))
    {
        let _ = crate::ext_package::remove_tree(&inspection.staged_dir);
        return Err(
            "<all_urls> includes file-scheme access in this WebKit and is not supported".to_owned(),
        );
    }
    inspection.metadata.name = parsed
        .display_name
        .unwrap_or_else(|| inspection.metadata.name.clone());
    inspection.metadata.version = parsed
        .display_version
        .unwrap_or_else(|| inspection.metadata.version.clone());
    inspection.metadata.required_permissions = parsed.required_permissions;
    inspection.metadata.required_host_patterns = parsed.required_host_patterns;
    inspection.metadata.optional_permissions = parsed.optional_permissions;
    inspection.metadata.optional_host_patterns = parsed.optional_host_patterns;
    let metadata = inspection.metadata.clone();
    services_result_mut(|services| {
        services.store.insert_inspection(inspection);
        Ok(())
    })?;
    Ok(metadata)
}

pub(super) fn discard_inspection_impl(token: String) -> Result<(), String> {
    services_result_mut(|services| services.store.discard_inspection(&token))
}

/// Validates, signature-verifies and privately stages a `.crx` package for
/// the Chrome-compat route. Same shape as `inspect_impl`: WebKit's canonical
/// parse still runs on the normalized tree, and nothing is installed.
pub(super) fn inspect_crx_impl(path: String) -> Result<InspectedExtension, String> {
    let source = PathBuf::from(path);
    let token = random_uuid()?;
    let root = services_result(|services| services.root.clone())?;
    let (mut inspection, _) = extension_store::stage_crx_package(&root, &source, &token)?;
    let parsed = match parse_extension_for_inspection(&inspection.staged_dir) {
        Ok(parsed) => parsed,
        Err(error) => {
            let _ = crate::ext_package::remove_tree(&inspection.staged_dir);
            return Err(format!(
                "WebKit could not parse the extension package: {error}"
            ));
        }
    };
    // Chrome-compat consent binds OUR classification, not WebKit's lossy
    // permission parse: WebKit silently drops permissions it does not know
    // (measured 2026-12-19), so the display names/versions come from WebKit
    // but the permission sets stay the validator's.
    inspection.metadata.name = parsed
        .display_name
        .unwrap_or_else(|| inspection.metadata.name.clone());
    inspection.metadata.version = parsed
        .display_version
        .unwrap_or_else(|| inspection.metadata.version.clone());
    let metadata = inspection.metadata.clone();
    services_result_mut(|services| {
        services.store.insert_inspection(inspection);
        Ok(())
    })?;
    Ok(metadata)
}
