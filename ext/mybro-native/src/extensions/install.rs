use super::{
    LIFECYCLE_LOCK, consume_inspection, parse_and_load,
    random_uuid::random_uuid,
    remove_package_install_quietly,
    services::{list_records, services_result_mut, set_load_error},
    unload_extension_on_main,
};
use crate::extension_store::{self, ExtensionRecord};

const MAX_INSTALLS: usize = 32;

pub(super) fn install_impl(token: String) -> Result<Vec<ExtensionRecord>, String> {
    let _lifecycle = LIFECYCLE_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let inspection = consume_inspection(&token)?;
    if list_records()?.len() >= MAX_INSTALLS {
        let _ = crate::ext_package::remove_tree(&inspection.staged_dir);
        return Err(format!("MyBro holds at most {MAX_INSTALLS} extensions"));
    }
    let id = random_uuid()?;
    let install_id = id.clone();
    let package_dir = services_result_mut(|services| {
        extension_store::move_inspection_to_slot(&services.store, &inspection, &install_id, 1)
    })
    .inspect_err(|_error| {
        let _ = crate::ext_package::remove_tree(&inspection.staged_dir);
    })?;

    let now = extension_store::now_secs();
    let record = ExtensionRecord {
        id: id.clone(),
        name: inspection.metadata.name.clone(),
        version: inspection.metadata.version.clone(),
        enabled: true,
        source_kind: inspection.metadata.source_kind.clone(),
        active_slot: 1,
        required_permissions: inspection.metadata.required_permissions.clone(),
        required_host_patterns: inspection.metadata.required_host_patterns.clone(),
        optional_permissions: inspection.metadata.optional_permissions.clone(),
        optional_host_patterns: inspection.metadata.optional_host_patterns.clone(),
        unsupported_features: inspection.metadata.unsupported_features.clone(),
        consent_timestamp: now,
        installed_at: now,
        updated_at: now,
        tree_hash: inspection.metadata.tree_hash.clone(),
        load_error: None,
        route: if inspection.metadata.chrome.is_some() {
            "chrome".to_owned()
        } else {
            "scoped".to_owned()
        },
        chrome_id: inspection
            .metadata
            .chrome
            .as_ref()
            .map(|chrome| chrome.chrome_id.clone()),
        zip_sha256: inspection
            .metadata
            .chrome
            .as_ref()
            .map(|chrome| chrome.zip_sha256.clone()),
    };
    if let Err(error) = parse_and_load(record.clone(), package_dir.clone()) {
        remove_package_install_quietly(&package_dir);
        set_load_error(&id, None);
        return Err(error);
    }
    let save = services_result_mut(|services| services.store.put_record(record.clone()));
    if let Err(error) = save {
        let _ = unload_extension_on_main(&id);
        remove_package_install_quietly(&package_dir);
        return Err(error);
    }
    list_records()
}
