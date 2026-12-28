use objc2::rc::Retained;
use objc2_foundation::{NSString, NSURL};

use super::{
    EXTENSION_RUNTIME, ExtensionRuntime, GRANTED_EXPLICITLY, MyBroExtensionWindow, TabRegistry,
    close_context_tab_state,
    objc_collections::{match_pattern_string, object_description, set_objects},
    run_on_main, sync_context_tab_state,
    unsupported_apis::apply_unsupported_apis,
    webkit_types::{
        WKWebExtension, WKWebExtensionContext, WKWebExtensionContextExt as _,
        WKWebExtensionController, WKWebExtensionControllerExt as _, WKWebExtensionExt as _,
        WKWebExtensionMatchPattern, WKWebExtensionMatchPatternExt as _,
    },
};
use crate::extension_store::ExtensionRecord;

/// Grants exactly the persisted install-time consent on a fresh context. The
/// granted and denied dictionaries are emptied first, so neither WebKit state
/// nor a stale package can widen what the user accepted; optional permissions
/// and host patterns are never granted.
///
/// Called on the main thread with mybro's adapter state. The context's
/// unloaded-phase configuration is type-proven by the
/// `UnloadedWebExtensionContext` wrapper.
pub(super) fn prepare_and_load_context(
    controller: &WKWebExtensionController,
    window: &Retained<MyBroExtensionWindow>,
    registry: &TabRegistry,
    record: &ExtensionRecord,
    extension_object: &WKWebExtension,
) -> Result<Retained<WKWebExtensionContext>, String> {
    let context = WKWebExtensionContext::for_extension(extension_object)
        .ok_or_else(|| "WKWebExtensionContext missing".to_owned())?;
    let identifier = record.id.to_ascii_lowercase();
    context.set_unique_identifier(&NSString::from_str(&identifier));
    // The chrome route runs on the chrome-extension origin: extensions
    // hardcode chrome-extension:// comparisons (measured in Bitwarden's
    // background.js), baseURL is a documented pre-load setter, and the scheme
    // never reaches the OS because navigation policy cancels every uncredited
    // initiation shape. The scoped route keeps WebKit's native scheme: it is
    // the deliberately-not-Chrome surface, and its consent copy says so.
    let scheme = if record.route == "chrome" {
        "chrome-extension"
    } else {
        "webkit-extension"
    };
    let origin = format!("{scheme}://{identifier}/");
    if let Some(base_url) = NSURL::URLWithString(&NSString::from_str(&origin)) {
        context.set_base_url(&base_url);
    } else {
        return Err("the extension origin could not be constructed".to_owned());
    }
    context.set_has_access_to_private_data(false);
    apply_unsupported_apis(&context, record.route.as_str());
    context.clear_permission_and_match_pattern_dictionaries();

    let requested = extension_object.requested_permissions();
    if let Some(requested) = requested {
        for permission in set_objects(&requested) {
            let name = object_description(&permission);
            if record
                .required_permissions
                .iter()
                .any(|allowed| allowed == &name)
                && let Some(permission) = permission.downcast_ref::<NSString>()
            {
                context.set_permission_status(GRANTED_EXPLICITLY, permission);
            }
        }
    }

    // The magic channel's internal grant. WebKit exposes connectNative only
    // to contexts holding nativeMessaging, and the shim's transport is that
    // one port; every use stays browser-mediated because mybro answers the
    // reserved host itself and refuses the rest (see native_channel.rs).
    // Scoped-route contexts keep the exact consent shape and never receive it.
    if record.route == "chrome" {
        context.set_permission_status(GRANTED_EXPLICITLY, &NSString::from_str("nativeMessaging"));
    }

    let requested_patterns = extension_object.all_requested_match_patterns();
    if let Some(requested_patterns) = requested_patterns {
        for pattern in set_objects(&requested_patterns) {
            let name = match_pattern_string(&pattern);
            if record
                .required_host_patterns
                .iter()
                .any(|allowed| allowed == &name)
                && let Some(pattern) = WKWebExtensionMatchPattern::cast(&pattern)
            {
                context.set_match_pattern_status(GRANTED_EXPLICITLY, pattern);
            }
        }
    }

    let context = context.into_context();
    controller.load_context(&context)?;
    sync_context_tab_state(&context, window, registry);
    Ok(context)
}

fn cancel_pending_in_runtime(runtime: &mut ExtensionRuntime, id: &str) {
    runtime.next_generation = runtime.next_generation.wrapping_add(1).max(1);
    runtime.pending.remove(id);
}

/// Cancels pending work and unloads the live context for `id`. A missing
/// context is success: disable/uninstall are state transitions, not dependent
/// on a startup load having succeeded.
fn unload_extension_in_runtime(runtime: &mut ExtensionRuntime, id: &str) -> Result<(), String> {
    cancel_pending_in_runtime(runtime, id);
    let Some(loaded) = runtime.loaded.get(id) else {
        return Ok(());
    };
    let context = loaded.context.clone();
    close_context_tab_state(&context, &runtime.registry);
    super::offscreen::close_for_extension(id);
    super::notifications::clear_for_extension(id);
    super::idle::clear_for_extension(id);
    if let Err(error) = runtime.controller.unload_context(&context) {
        sync_context_tab_state(&context, &runtime.window, &runtime.registry);
        return Err(error);
    }
    runtime.loaded.remove(id);
    Ok(())
}

pub(super) fn unload_extension_on_main(id: &str) -> Result<(), String> {
    let id = id.to_owned();
    run_on_main(move || {
        EXTENSION_RUNTIME.with(|slot| {
            let mut borrowed = slot.borrow_mut();
            let Some(runtime) = borrowed.as_mut() else {
                return Err("the extension controller is not initialized".to_owned());
            };
            unload_extension_in_runtime(runtime, &id)
        })
    })
}

/// Reloads the same live context object after the in-place worker restart
/// has provably failed. This mirrors WebKit's own unload-then-load reload
/// shape and Bosk's production escape for the macOS-27.2 wrong-process worker
/// race. It is deliberately not the first recovery step: unloading the
/// context closes every extension client and drops WebKit session state, so
/// it is justified only when a surviving client would otherwise make WebKit
/// evaluate every replacement worker in a process without extension bindings.
/// The caller holds the lifecycle lock; generation checks are not involved
/// because no new package parse begins, while the lock keeps disable, update
/// and uninstall from interleaving with the unload/load pair.
pub(super) fn reload_extension_for_recovery(id: &str) -> Result<(), String> {
    let id = id.to_owned();
    run_on_main(move || {
        EXTENSION_RUNTIME.with(|slot| {
            let mut borrowed = slot.borrow_mut();
            let Some(runtime) = borrowed.as_mut() else {
                return Err("the extension controller is not initialized".to_owned());
            };
            let Some(loaded) = runtime.loaded.get(&id) else {
                return Err("the extension context is not loaded".to_owned());
            };
            let record = loaded.record.clone();
            let package_dir = loaded.package_dir.clone();
            let extension = loaded.extension.clone();
            let context = loaded.context.clone();
            unload_extension_in_runtime(runtime, &id)?;
            if let Err(error) = runtime.controller.load_context(&context) {
                super::services::set_load_error(&id, Some(error.clone()));
                return Err(error);
            }
            runtime.loaded.insert(
                id.clone(),
                super::LoadedExtension {
                    record,
                    package_dir,
                    extension,
                    context: context.clone(),
                },
            );
            super::services::set_load_error(&id, None);
            sync_context_tab_state(&context, &runtime.window, &runtime.registry);
            Ok(())
        })
    })
}
