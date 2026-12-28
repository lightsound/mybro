use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Mutex, OnceLock},
};

use super::{data_dir::extension_store_root, test_fixture_configured};
use crate::extension_store::{ExtensionRecord, ExtensionStore};

/// Native-owned extension persistence plus runtime load errors. The store is
/// process-global because the one normal-browser controller is process-global.
pub(super) struct ExtensionServices {
    pub(super) root: PathBuf,
    pub(super) store: ExtensionStore,
    pub(super) load_errors: HashMap<String, String>,
    /// Evidence of the most recent WebKit extension-data deletion, kept for
    /// the fixture harness's uninstall proof. In-memory only.
    pub(super) last_data_deletion: Option<String>,
}

static SERVICES: OnceLock<Mutex<Result<ExtensionServices, String>>> = OnceLock::new();

fn open_extension_services() -> Result<ExtensionServices, String> {
    let fixture_mode = test_fixture_configured();
    let root = extension_store_root(fixture_mode)?;
    let store = ExtensionStore::open(root.clone())?;
    Ok(ExtensionServices {
        root,
        store,
        load_errors: HashMap::new(),
        last_data_deletion: None,
    })
}

fn services() -> &'static Mutex<Result<ExtensionServices, String>> {
    SERVICES.get_or_init(|| Mutex::new(open_extension_services()))
}

pub(super) fn lock_services() -> std::sync::MutexGuard<'static, Result<ExtensionServices, String>> {
    services()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub(super) fn services_result<R>(f: impl FnOnce(&ExtensionServices) -> R) -> Result<R, String> {
    let guard = lock_services();
    match &*guard {
        Ok(services) => Ok(f(services)),
        Err(error) => Err(error.clone()),
    }
}

pub(super) fn services_result_mut<R>(
    f: impl FnOnce(&mut ExtensionServices) -> Result<R, String>,
) -> Result<R, String> {
    let mut guard = lock_services();
    match &mut *guard {
        Ok(services) => f(services),
        Err(error) => Err(error.clone()),
    }
}

fn records_with_errors(services: &ExtensionServices) -> Result<Vec<ExtensionRecord>, String> {
    let mut records = services.store.records()?;
    for record in &mut records {
        record.load_error = services.load_errors.get(&record.id).cloned();
    }
    Ok(records)
}

pub(super) fn list_records() -> Result<Vec<ExtensionRecord>, String> {
    services_result(records_with_errors)?
}

pub(super) fn set_load_error(id: &str, error: Option<String>) {
    let _ = services_result_mut(|services| {
        match error {
            Some(error) => {
                services.load_errors.insert(id.to_owned(), error);
            }
            None => {
                services.load_errors.remove(id);
            }
        }
        Ok(())
    });
}
