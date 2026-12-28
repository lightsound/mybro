use super::{
    LIFECYCLE_LOCK,
    data_deletion::remove_extension_data,
    restore_record_after_failed_update,
    services::{list_records, services_result, services_result_mut},
    unload_extension_on_main,
};
use crate::extension_store::ExtensionRecord;

pub(super) fn uninstall_impl(id: String) -> Result<Vec<ExtensionRecord>, String> {
    let _lifecycle = LIFECYCLE_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let record = services_result_mut(|services| services.store.record(&id))?
        .ok_or_else(|| "the extension is not installed".to_owned())?;
    unload_extension_on_main(&id)?;
    if let Err(error) = uninstall_after_unload(&id, &record) {
        // The context is already gone but the record survives, so a bare
        // error return would strand the extension enabled-yet-unloaded, with
        // no way back: re-enabling would early-return on the stored flag.
        // Restore the pre-uninstall runtime state from the still-present
        // active slot — mirroring update_impl's restore-on-failure — so the
        // user can retry; a disabled record needs no restore because its
        // pre-uninstall runtime state is exactly "not loaded".
        let restore_error = restore_record_after_failed_update(&record);
        return Err(match restore_error {
            Some(restore) => {
                format!("{error}; restoring the extension also failed: {restore}")
            }
            None => error,
        });
    }
    list_records()
}

/// The destructive tail of uninstall after the context is unloaded, in
/// priority order: WebKit extension data first (it is keyed by the extension
/// identity and becomes unreachable once the record is gone), then the
/// package copy, then the record itself.
fn uninstall_after_unload(id: &str, record: &ExtensionRecord) -> Result<(), String> {
    let evidence = remove_extension_data(id)?;
    let _ = services_result_mut(|services| {
        services.last_data_deletion = Some(evidence.clone());
        Ok(())
    });
    let package_root = services_result(|services| services.store.package_root(&record.id))?;
    crate::ext_package::remove_tree(&package_root).map_err(|error| error.to_string())?;
    services_result_mut(|services| {
        services.store.remove_record(id)?;
        services.load_errors.remove(id);
        Ok(())
    })?;
    Ok(())
}
