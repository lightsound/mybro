use block2::RcBlock;
use objc2::{rc::Retained, runtime::AnyObject};
use objc2_foundation::{NSString, NSURL};

use super::{
    EXTENSION_RUNTIME, ExtensionRuntime, FixtureState, close_context_tab_state, ensure_runtime,
    grants::{grant_requested_match_patterns, grant_requested_permissions},
    objc_collections::{array_objects, object_description},
    pending_load::validate_fixture_path,
    sync_context_tab_state,
    unsupported_apis::apply_unsupported_apis,
    webkit_types::{
        WKWebExtension, WKWebExtensionContext, WKWebExtensionContextExt, WKWebExtensionController,
        WKWebExtensionControllerExt as _, WKWebExtensionExt as _,
    },
};

const TEST_EXTENSION_IDENTIFIER: &str = "B81D9F22-F1B8-4CC6-9C79-A1AE9F3B2410";
const TEST_EXTENSION_ORIGIN: &str = "webkit-extension://b81d9f22-f1b8-4cc6-9c79-a1ae9f3b2410/";

type LoadedFixtureContext = (
    Retained<WKWebExtensionContext>,
    Vec<String>,
    Vec<String>,
    bool,
    Vec<String>,
);

/// Creates, grants and loads the fixture context.
///
/// Called on the main thread. The context's unloaded-phase configuration is
/// type-proven by the `UnloadedWebExtensionContext` wrapper.
fn load_fixture_context(
    controller: &WKWebExtensionController,
    extension_object: &WKWebExtension,
) -> Result<LoadedFixtureContext, String> {
    let context = WKWebExtensionContext::for_extension(extension_object)
        .ok_or_else(|| "WKWebExtensionContext missing".to_owned())?;
    context.set_unique_identifier(&NSString::from_str(TEST_EXTENSION_IDENTIFIER));
    if let Some(base_url) = NSURL::URLWithString(&NSString::from_str(TEST_EXTENSION_ORIGIN)) {
        context.set_base_url(&base_url);
    }
    apply_unsupported_apis(&context, "scoped");
    let permissions = grant_requested_permissions(extension_object, &context);
    let match_patterns = grant_requested_match_patterns(extension_object, &context);

    let context = context.into_context();
    controller.load_context(&context)?;

    let probe_url = NSURL::URLWithString(&NSString::from_str("http://127.0.0.1/probe"));
    let injected_content = probe_url.is_some_and(|url| context.has_injected_content_for_url(&url));
    let errors = WKWebExtensionContextExt::errors(&*context)
        .as_deref()
        .map_or_else(Vec::new, |errors| {
            array_objects(errors)
                .iter()
                .map(|error| object_description(error))
                .collect()
        });
    Ok((
        context,
        permissions,
        match_patterns,
        injected_content,
        errors,
    ))
}

/// Unloads the currently loaded fixture context, first notifying it of the
/// registered tabs it is losing. If WebKit refuses the unload, the same state
/// is replayed so failure does not leave a half-empty context.
fn unload_fixture_context(runtime: &mut ExtensionRuntime) -> Result<(), String> {
    let Some(context) = runtime.fixture.context.clone() else {
        return Ok(());
    };
    close_context_tab_state(&context, &runtime.registry);
    if let Err(error) = runtime.controller.unload_context(&context) {
        sync_context_tab_state(&context, &runtime.window, &runtime.registry);
        return Err(error);
    }
    runtime.fixture.context = None;
    runtime.fixture.extension = None;
    runtime.fixture.phase = "unloaded";
    runtime.fixture.detail = String::new();
    Ok(())
}

fn finish_fixture_load(extension_ptr: *mut AnyObject, error_ptr: *mut AnyObject) {
    let (extension, error) = {
        // SAFETY: WebKit's completion contract passes either a live autoreleased
        // extension object or null, and either a live autoreleased error or null,
        // on the main thread. Retaining the extension makes it safe to store.
        (
            unsafe { Retained::retain(extension_ptr) }.and_then(WKWebExtension::downcast),
            unsafe { error_ptr.as_ref() }.map(object_description),
        )
    };
    EXTENSION_RUNTIME.with(|slot| {
        let mut slot = slot.borrow_mut();
        let Some(runtime) = slot.as_mut() else {
            return;
        };
        if let Some(error) = error {
            runtime.fixture.phase = "error";
            runtime.fixture.detail = error;
            return;
        }
        let Some(extension) = extension else {
            runtime.fixture.phase = "error";
            runtime.fixture.detail = "WKWebExtension loading returned no extension".into();
            return;
        };
        match load_fixture_context(&runtime.controller, &extension) {
            Ok((context, permissions, match_patterns, injected_content, errors)) => {
                sync_context_tab_state(&context, &runtime.window, &runtime.registry);
                runtime.fixture.phase = "loaded";
                runtime.fixture.detail = String::new();
                runtime.fixture.permissions = permissions;
                runtime.fixture.match_patterns = match_patterns;
                runtime.fixture.injected_content = injected_content;
                runtime.fixture.errors = errors;
                runtime.fixture.context = Some(context);
                runtime.fixture.extension = Some(extension);
            }
            Err(error) => {
                runtime.fixture.phase = "error";
                runtime.fixture.detail = error;
                runtime.fixture.extension = Some(extension);
            }
        }
    });
}

pub(super) fn start_fixture_load(path: &str) -> Result<(), String> {
    validate_fixture_path(path)?;
    ensure_runtime()?;
    EXTENSION_RUNTIME.with(|slot| {
        let mut slot = slot.borrow_mut();
        let Some(runtime) = slot.as_mut() else {
            return Err("the extension runtime is not initialized".to_owned());
        };
        if matches!(runtime.fixture.phase, "loading" | "loaded") && runtime.fixture.path == path {
            return Ok::<(), String>(());
        }
        unload_fixture_context(runtime)?;
        runtime.fixture = FixtureState::loading(path.to_owned());
        Ok::<(), String>(())
    })?;

    let url = NSURL::fileURLWithPath(&NSString::from_str(path));
    let completion = RcBlock::new(move |extension: *mut AnyObject, error: *mut AnyObject| {
        finish_fixture_load(extension, error);
    });
    WKWebExtension::parse_with_resource_base_url(&url, &completion);
    Ok(())
}
