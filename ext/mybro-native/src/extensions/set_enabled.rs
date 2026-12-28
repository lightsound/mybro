use super::{
    EXTENSION_RUNTIME, LIFECYCLE_LOCK, parse_and_load, run_on_main,
    services::{list_records, services_result, services_result_mut, set_load_error},
    unload_extension_on_main,
};
use crate::extension_store::ExtensionRecord;

/// Whether the runtime currently holds a loaded context or a pending load
/// for `id`. The pending half matters: a startup load still in flight must
/// not be duplicated by a well-meaning enable toggle. Any runtime failure
/// reads as "nothing loaded", which sends the caller down the honest load
/// path where the real error surfaces.
fn extension_load_active(id: &str) -> bool {
    let id = id.to_owned();
    run_on_main(move || {
        EXTENSION_RUNTIME.with(|slot| {
            Ok(slot.borrow().as_ref().is_some_and(|runtime| {
                runtime.loaded.contains_key(&id) || runtime.pending.contains_key(&id)
            }))
        })
    })
    .unwrap_or(false)
}

pub(super) fn set_enabled_impl(id: String, enabled: bool) -> Result<Vec<ExtensionRecord>, String> {
    let _lifecycle = LIFECYCLE_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut record = services_result_mut(|services| services.store.record(&id))?
        .ok_or_else(|| "the extension is not installed".to_owned())?;
    if record.enabled == enabled && (!enabled || extension_load_active(&id)) {
        return list_records();
    }
    // An already-"enabled" record with no live context and no pending load is
    // inconsistent state — a startup load failure or crash-inconsistent
    // persistence — and the naive early return above would make recovery
    // impossible: the toggle would no-op forever. Falling through performs
    // the load and repairs the state.
    if enabled {
        let package_dir = services_result(|services| services.store.active_path(&record))?;
        parse_and_load(record.clone(), package_dir)?;
        record.enabled = true;
        if let Err(error) =
            services_result_mut(|services| services.store.put_record(record.clone()))
        {
            let _ = unload_extension_on_main(&id);
            return Err(error);
        }
    } else {
        unload_extension_on_main(&id)?;
        record.enabled = false;
        services_result_mut(|services| services.store.put_record(record.clone()))?;
        set_load_error(&id, None);
    }
    list_records()
}
