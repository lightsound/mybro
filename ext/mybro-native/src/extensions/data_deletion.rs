use std::{sync::mpsc, time::Duration};

use block2::RcBlock;
use objc2::rc::Retained;
use objc2_foundation::NSArray;

use super::{
    EXTENSION_RUNTIME, run_on_main,
    webkit_types::{
        WKWebExtensionController, WKWebExtensionControllerExt as _, WKWebExtensionDataRecord,
        WKWebExtensionDataRecordExt as _,
    },
};

/// Deletes every WebKit data record whose documented unique identifier is the
/// install record id, using every data type WebKit exposes. The nested
/// completions stay on the main thread; only the small evidence result crosses
/// back to the lifecycle thread.
pub(super) fn remove_extension_data(id: &str) -> Result<String, String> {
    let id_owned = id.to_owned();
    let (sender, receiver) = mpsc::channel();
    run_on_main(move || {
        EXTENSION_RUNTIME.with(|slot| {
            let borrowed = slot.borrow();
            let Some(runtime) = borrowed.as_ref() else {
                let _ = sender.send(Err("the extension controller is not initialized".to_owned()));
                return Ok(());
            };
            let Some(types) = WKWebExtensionController::all_extension_data_types() else {
                let _ = sender.send(Err("WebKit exposed no extension data types".to_owned()));
                return Ok(());
            };
            let controller = runtime.controller.clone();
            let wanted = id_owned.clone();
            let removal_types = types.clone();
            let fetched =
                RcBlock::new(move |records_ptr: *mut NSArray<WKWebExtensionDataRecord>| {
                    // SAFETY: WebKit's completion contract passes a live
                    // autoreleased NSArray (or null) on the main thread;
                    // retaining keeps it alive for the duration of the block.
                    let Some(records) = (unsafe { Retained::retain(records_ptr) }) else {
                        let _ = sender.send(Ok("no WebKit extension data record".to_owned()));
                        return;
                    };
                    let mut matching: Vec<Retained<WKWebExtensionDataRecord>> = Vec::new();
                    let mut bytes = 0usize;
                    let mut type_names = Vec::new();
                    for record in &records {
                        if record
                            .unique_identifier()
                            .is_none_or(|unique| unique.to_string() != wanted)
                        {
                            continue;
                        }
                        bytes = bytes.saturating_add(record.total_size_in_bytes());
                        if let Some(contained) = record.contained_data_types() {
                            for data_type in &contained {
                                type_names.push(data_type.to_string());
                            }
                        }
                        matching.push(record);
                    }
                    if matching.is_empty() {
                        let _ = sender.send(Ok("no WebKit extension data record".to_owned()));
                        return;
                    }
                    type_names.sort();
                    type_names.dedup();
                    let count = matching.len();
                    let array = NSArray::from_retained_slice(&matching);
                    let done_sender = sender.clone();
                    let keep_alive = (controller.clone(), removal_types.clone());
                    let done = RcBlock::new(move || {
                        let _ = &keep_alive;
                        let _ = done_sender.send(Ok(format!(
                        "removed {count} WebKit extension data record(s), {bytes} bytes, types: {}",
                        type_names.join(",")
                    )));
                    });
                    controller.remove_data(&removal_types, &array, &done);
                });
            runtime.controller.fetch_data_records(&types, &fetched);
            Ok(())
        })
    })?;
    receiver
        .recv_timeout(Duration::from_secs(20))
        .map_err(|_| "WebKit extension data deletion did not finish".to_owned())?
}
