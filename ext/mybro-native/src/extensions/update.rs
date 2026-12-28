use super::{
    LIFECYCLE_LOCK, consume_inspection, parse_and_load, remove_package_install_quietly,
    restore_record_after_failed_update,
    services::{list_records, services_result, services_result_mut},
    unload_extension_on_main,
};
use crate::extension_store::{self, ExtensionRecord};

pub(super) fn update_impl(id: String, token: String) -> Result<Vec<ExtensionRecord>, String> {
    let _lifecycle = LIFECYCLE_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if !extension_store::valid_token(&id) {
        return Err("invalid extension id".to_owned());
    }
    let old_record = services_result_mut(|services| services.store.record(&id))?
        .ok_or_else(|| "the extension is not installed".to_owned())?;
    let inspection = consume_inspection(&token)?;
    let slot = services_result(|services| services.store.next_slot(&id, old_record.active_slot))?;
    let package_dir = services_result_mut(|services| {
        extension_store::move_inspection_to_slot(&services.store, &inspection, &id, slot)
    })
    .inspect_err(|_error| {
        let _ = crate::ext_package::remove_tree(&inspection.staged_dir);
    })?;

    let now = extension_store::now_secs();
    let new_record = ExtensionRecord {
        id: id.clone(),
        name: inspection.metadata.name.clone(),
        version: inspection.metadata.version.clone(),
        enabled: old_record.enabled,
        source_kind: inspection.metadata.source_kind.clone(),
        active_slot: slot,
        required_permissions: inspection.metadata.required_permissions.clone(),
        required_host_patterns: inspection.metadata.required_host_patterns.clone(),
        optional_permissions: inspection.metadata.optional_permissions.clone(),
        optional_host_patterns: inspection.metadata.optional_host_patterns.clone(),
        unsupported_features: inspection.metadata.unsupported_features.clone(),
        consent_timestamp: now,
        installed_at: old_record.installed_at,
        updated_at: now,
        tree_hash: inspection.metadata.tree_hash.clone(),
        load_error: None,
        route: if inspection.metadata.chrome.is_some() {
            "chrome".to_owned()
        } else {
            old_record.route.clone()
        },
        chrome_id: inspection
            .metadata
            .chrome
            .as_ref()
            .map(|chrome| chrome.chrome_id.clone())
            .or_else(|| old_record.chrome_id.clone()),
        zip_sha256: inspection
            .metadata
            .chrome
            .as_ref()
            .map(|chrome| chrome.zip_sha256.clone())
            .or_else(|| old_record.zip_sha256.clone()),
    };

    let cleanup_failed_update = || {
        remove_package_install_quietly(&package_dir);
    };
    if old_record.enabled {
        if let Err(error) = unload_extension_on_main(&id) {
            cleanup_failed_update();
            return Err(error);
        }
        if let Err(error) = parse_and_load(new_record.clone(), package_dir.clone()) {
            let restore_error = restore_record_after_failed_update(&old_record);
            cleanup_failed_update();
            return Err(match restore_error {
                Some(restore) => {
                    format!("{error}; restoring the previous version also failed: {restore}")
                }
                None => error,
            });
        }
    }

    if let Err(error) = services_result_mut(|services| services.store.put_record(new_record)) {
        if old_record.enabled {
            let _ = unload_extension_on_main(&id);
            let _ = restore_record_after_failed_update(&old_record);
        }
        cleanup_failed_update();
        return Err(error);
    }
    let old_slot =
        services_result(|services| services.store.slot_path(&id, old_record.active_slot));
    if let Ok(old_slot) = old_slot
        && old_slot != package_dir
    {
        remove_package_install_quietly(&old_slot);
    }
    list_records()
}
