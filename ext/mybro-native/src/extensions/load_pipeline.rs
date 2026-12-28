use std::{
    path::PathBuf,
    sync::mpsc,
    time::{Duration, Instant},
};

use block2::RcBlock;
use dispatch2::DispatchQueue;
use objc2::{rc::Retained, runtime::AnyObject};
use objc2_foundation::{NSString, NSURL};

use super::{
    EXTENSION_RUNTIME, FRESH_CONTROLLER_SECONDS, LoadedExtension, PendingExtensionLoad,
    context_lifecycle::prepare_and_load_context,
    objc_collections::object_description,
    pending_load::{LoadGeneration, claim_pending_entry, invalidate_pending_entry},
    run_on_main,
    runtime_bootstrap::ensure_runtime,
    services::set_load_error,
    webkit_types::{WKWebExtension, WKWebExtensionExt as _},
};
use crate::extension_store::ExtensionRecord;

fn fresh_controller_wait(created: Instant) -> Duration {
    let elapsed = created.elapsed().as_secs_f64();
    if elapsed >= FRESH_CONTROLLER_SECONDS {
        Duration::ZERO
    } else {
        Duration::from_secs_f64(FRESH_CONTROLLER_SECONDS - elapsed)
    }
}

impl LoadGeneration for PendingExtensionLoad {
    fn load_generation(&self) -> u64 {
        self.generation
    }
}

fn finish_pending_load(id: &str, generation: u64) -> Result<(), String> {
    EXTENSION_RUNTIME.with(|slot| {
        let mut borrowed = slot.borrow_mut();
        let Some(runtime) = borrowed.as_mut() else {
            return Err("the extension controller is not initialized".to_owned());
        };
        let pending = claim_pending_entry(&mut runtime.pending, id, generation)?;
        let Some(extension) = pending.extension.clone() else {
            runtime.pending.insert(id.to_owned(), pending);
            return Err("the extension package has not finished parsing".to_owned());
        };
        let result = prepare_and_load_context(
            &runtime.controller,
            &runtime.window,
            &runtime.registry,
            &pending.record,
            &extension,
        );
        match result {
            Ok(context) => {
                runtime.loaded.insert(
                    id.to_owned(),
                    LoadedExtension {
                        record: pending.record,
                        package_dir: pending.package_dir,
                        extension,
                        context,
                    },
                );
                set_load_error(id, None);
                Ok(())
            }
            Err(error) => {
                set_load_error(id, Some(error.clone()));
                Err(error)
            }
        }
    })
}

fn schedule_pending_finish(id: String, generation: u64, wait: Duration) {
    if wait.is_zero() {
        if let Err(error) = finish_pending_load(&id, generation) {
            log::error!("mybro/extensions: startup extension load failed: {error}");
        }
        return;
    }
    let when = dispatch2::DispatchTime::try_from(wait).unwrap_or(dispatch2::DispatchTime::NOW);
    let scheduled = DispatchQueue::main().after(when, move || {
        if let Err(error) = finish_pending_load(&id, generation) {
            log::error!("mybro/extensions: startup extension load failed: {error}");
        }
    });
    if let Err(error) = scheduled {
        log::error!("mybro/extensions: startup extension load could not be scheduled: {error:?}");
    }
}

fn finish_extension_parse(
    id: String,
    generation: u64,
    extension_ptr: *mut AnyObject,
    error_ptr: *mut AnyObject,
) {
    let (extension, error) = {
        // SAFETY: WebKit's completion contract passes either a live autoreleased
        // extension object or null, and either a live autoreleased error or null,
        // on the main thread. Retaining the extension makes it safe to store.
        (
            unsafe { Retained::retain(extension_ptr) }.and_then(WKWebExtension::downcast),
            unsafe { error_ptr.as_ref() }.map(object_description),
        )
    };
    let mut finish: Option<(String, u64, Duration)> = None;
    EXTENSION_RUNTIME.with(|slot| {
        let mut borrowed = slot.borrow_mut();
        let Some(runtime) = borrowed.as_mut() else {
            return;
        };
        let current = runtime
            .pending
            .get(&id)
            .is_some_and(|pending| pending.generation == generation);
        if !current {
            return;
        }
        if let Some(error) = error {
            let pending = runtime.pending.remove(&id);
            set_load_error(&id, Some(error.clone()));
            if let Some(reply) = pending.and_then(|pending| pending.reply) {
                let _ = reply.send(Err(error));
            }
            return;
        }
        let Some(extension) = extension else {
            let pending = runtime.pending.remove(&id);
            let error = "WKWebExtension loading returned no extension".to_owned();
            set_load_error(&id, Some(error.clone()));
            if let Some(reply) = pending.and_then(|pending| pending.reply) {
                let _ = reply.send(Err(error));
            }
            return;
        };
        let mut reply = None;
        if let Some(pending) = runtime.pending.get_mut(&id) {
            pending.extension = Some(extension);
            reply.clone_from(&pending.reply);
        }
        if let Some(reply) = reply {
            let _ = reply.send(Ok(()));
        }
        if runtime
            .pending
            .get(&id)
            .is_some_and(|pending| pending.auto_finish)
        {
            finish = Some((
                id.clone(),
                generation,
                fresh_controller_wait(runtime.created),
            ));
        }
    });
    if let Some((id, generation, wait)) = finish {
        schedule_pending_finish(id, generation, wait);
    }
}

/// Starts WebKit's asynchronous package parse on the main thread. Completion
/// is generation-checked before it may become a loaded context, so a disable,
/// update or uninstall supersedes stale work.
pub(super) fn start_pending_load(
    record: ExtensionRecord,
    package_dir: PathBuf,
    reply: Option<mpsc::Sender<Result<(), String>>>,
    auto_finish: bool,
) -> Result<u64, String> {
    ensure_runtime()?;
    EXTENSION_RUNTIME.with(|slot| {
        let mut borrowed = slot.borrow_mut();
        let runtime = borrowed
            .as_mut()
            .expect("ensure_runtime leaves the runtime initialized");
        runtime.next_generation = runtime.next_generation.wrapping_add(1).max(1);
        let generation = runtime.next_generation;
        runtime.pending.insert(
            record.id.clone(),
            PendingExtensionLoad {
                record: record.clone(),
                package_dir: package_dir.clone(),
                generation,
                extension: None,
                reply,
                auto_finish,
            },
        );
        let url = NSURL::fileURLWithPath(&NSString::from_str(&package_dir.to_string_lossy()));
        let id = record.id.clone();
        let completion = RcBlock::new(move |extension: *mut AnyObject, error: *mut AnyObject| {
            finish_extension_parse(id.clone(), generation, extension, error);
        });
        WKWebExtension::parse_with_resource_base_url(&url, &completion);
        Ok(generation)
    })
}

pub(super) fn parse_and_load(record: ExtensionRecord, package_dir: PathBuf) -> Result<(), String> {
    let (sender, receiver) = mpsc::channel();
    let parse_record = record.clone();
    let parse_dir = package_dir;
    let generation =
        run_on_main(move || start_pending_load(parse_record, parse_dir, Some(sender), false))?;
    let result = finish_parse_and_load(&record.id, generation, receiver);
    if result.is_err() {
        // every post-start failure must reap the pending entry it armed: a
        // zombie entry would swallow the late parse completion into a load
        // that never finishes. The reap is generation-aware, so a newer
        // legitimate load for the same id is never disturbed.
        invalidate_pending_on_main(&record.id, generation);
    }
    result
}

fn finish_parse_and_load(
    id: &str,
    generation: u64,
    receiver: mpsc::Receiver<Result<(), String>>,
) -> Result<(), String> {
    receiver
        .recv_timeout(Duration::from_secs(20))
        .map_err(|_| "the extension package did not finish parsing".to_owned())??;
    let wait = run_on_main(move || {
        EXTENSION_RUNTIME.with(|slot| {
            Ok(slot.borrow().as_ref().map_or(Duration::ZERO, |runtime| {
                fresh_controller_wait(runtime.created)
            }))
        })
    })?;
    if !wait.is_zero() {
        std::thread::sleep(wait);
    }
    let finish_id = id.to_owned();
    run_on_main(move || finish_pending_load(&finish_id, generation))?;
    Ok(())
}

/// Reaps a pending entry left behind by a failed `parse_and_load`, strictly
/// through the generation-aware path: when the entry has already been
/// consumed, removed or legitimately replaced, nothing happens.
fn invalidate_pending_on_main(id: &str, generation: u64) {
    let id = id.to_owned();
    let _ = run_on_main(move || {
        EXTENSION_RUNTIME.with(|slot| {
            if let Some(runtime) = slot.borrow_mut().as_mut() {
                invalidate_pending_entry(&mut runtime.pending, &id, generation);
            }
            Ok(())
        })
    });
}
