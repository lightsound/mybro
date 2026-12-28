use std::{
    collections::HashMap,
    rc::Rc,
    sync::atomic::{AtomicU8, Ordering},
    time::Instant,
};

use objc2::{MainThreadMarker, msg_send, rc::Retained, runtime::AnyObject, sel};
use objc2_foundation::{NSString, NSUUID};

use super::{
    EXTENSION_RUNTIME, ExtensionRuntime, FixtureState, MyBroExtensionControllerDelegate,
    MyBroExtensionWindow, TEST_CONTROLLER_IDENTIFIER, TabRegistry,
    WKWebExtensionControllerAdapterExt as _,
    random_uuid::random_uuid,
    services::services_result,
    signatures::adopt_webextension_protocols,
    test_fixture_configured, web_extension_available,
    webkit_types::{
        WKWebExtensionController, WKWebExtensionControllerConfiguration,
        WKWebExtensionControllerConfigurationExt as _, WKWebExtensionControllerExt as _,
    },
};
use crate::extension_store;

const DEFERRED_LAUNCH_PREPARE_UNKNOWN: u8 = 0;
const DEFERRED_LAUNCH_PREPARE_NO_CONFIGURATION: u8 = 1;
const DEFERRED_LAUNCH_PREPARE_SELECTOR_ABSENT: u8 = 2;
const DEFERRED_LAUNCH_PREPARE_APPLIED: u8 = 3;
static DEFERRED_LAUNCH_PREPARE: AtomicU8 = AtomicU8::new(DEFERRED_LAUNCH_PREPARE_UNKNOWN);

pub(super) fn deferred_launch_prepare_state() -> &'static str {
    match DEFERRED_LAUNCH_PREPARE.load(Ordering::SeqCst) {
        DEFERRED_LAUNCH_PREPARE_NO_CONFIGURATION => "no-webview-configuration",
        DEFERRED_LAUNCH_PREPARE_SELECTOR_ABSENT => "selector-absent",
        DEFERRED_LAUNCH_PREPARE_APPLIED => "applied",
        _ => "unknown",
    }
}

fn controller_identifier_for_runtime() -> Result<String, String> {
    let root = services_result(|services| services.root.clone())?;
    // Fixture mode uses the same controller.json persistence mechanism as
    // production, seeded with the fixed test UUID so the autoloaded fixture's
    // WebKit data does not multiply across harness runs. Production generates
    // a random identity once and then keeps reading it back.
    let generated = if test_fixture_configured() {
        TEST_CONTROLLER_IDENTIFIER.to_ascii_lowercase()
    } else {
        random_uuid()?
    };
    extension_store::controller_identifier(&root, || generated)
}

/// Applies the controller-wide webview configuration before the controller
/// snapshots it. WebKit otherwise creates a background webview whose process
/// launch is deferred: the keep-awake activity is taken on the placeholder
/// process, lost when the real process starts, and the service worker then
/// suspends while WebKit still reports loaded — the zombie shape this
/// runtime otherwise has to recover from demand. Lilo ships the same private
/// flip in production; it remains respondsToSelector-guarded because it is
/// private SPI rather than a documented contract.
fn prepare_controller_webview_configuration(configuration: &WKWebExtensionControllerConfiguration) {
    // SAFETY: `configuration` is a checked live controller configuration
    // on the main thread. `webViewConfiguration` is documented; the
    // deferred-launch setter is private and therefore both probed for
    // presence and invoked only on the object the documented getter
    // vended, before the controller copies the configuration.
    let webview_configuration: Option<Retained<AnyObject>> =
        unsafe { msg_send![configuration, webViewConfiguration] };
    let Some(webview_configuration) = webview_configuration else {
        DEFERRED_LAUNCH_PREPARE.store(DEFERRED_LAUNCH_PREPARE_NO_CONFIGURATION, Ordering::SeqCst);
        return;
    };
    let setter = sel!(_setDelaysWebProcessLaunchUntilFirstLoad:);
    // SAFETY: `webview_configuration` is the live object the documented
    // getter vended; respondsToSelector: is NSObject's.
    let responds: bool = unsafe { msg_send![&*webview_configuration, respondsToSelector: setter] };
    if responds {
        // SAFETY: guarded by the respondsToSelector: check just above, and sent
        // only to the object the documented getter vended.
        let _: () = unsafe {
            msg_send![
                &*webview_configuration,
                _setDelaysWebProcessLaunchUntilFirstLoad: false
            ]
        };
        DEFERRED_LAUNCH_PREPARE.store(DEFERRED_LAUNCH_PREPARE_APPLIED, Ordering::SeqCst);
    } else {
        DEFERRED_LAUNCH_PREPARE.store(DEFERRED_LAUNCH_PREPARE_SELECTOR_ABSENT, Ordering::SeqCst);
    }
}

pub(super) fn ensure_runtime() -> Result<(), String> {
    if EXTENSION_RUNTIME.with(|slot| slot.borrow().is_some()) {
        return Ok(());
    }
    let Some(mtm) = MainThreadMarker::new() else {
        return Err("WKWebExtension setup must run on the main thread".into());
    };
    if !web_extension_available() {
        return Err("WKWebExtension is unavailable on this macOS version".into());
    }
    // chrome-extension must be a registered custom scheme before any
    // controller exists: setBaseURL: asserts the scheme is in the registered
    // set (measured as a crash in the round-2 harness), and Bitwarden
    // hardcodes chrome-extension:// comparisons, so the chrome route cannot
    // run on WebKit's default scheme. Registering is additive and
    // idempotent; the scoped route simply never uses the scheme.
    let Some(match_pattern_class) = crate::webview::class(c"WKWebExtensionMatchPattern") else {
        return Err("WKWebExtensionMatchPattern is unavailable".into());
    };
    // SAFETY: registerCustomURLScheme: is documented public API on the live
    // class, invoked before the first controller exists as required.
    let _: () = unsafe {
        msg_send![match_pattern_class, registerCustomURLScheme: &*NSString::from_str("chrome-extension")]
    };
    let (tab_protocol, window_protocol) = adopt_webextension_protocols();
    if !tab_protocol || !window_protocol {
        return Err("WKWebExtension tab/window runtime protocols are unavailable".into());
    }

    let identifier = controller_identifier_for_runtime()?;
    let uuid = NSUUID::from_string(&NSString::from_str(&identifier))
        .ok_or_else(|| "the extension controller identifier is not a valid UUID".to_owned())?;
    let Some(configuration) = WKWebExtensionControllerConfiguration::with_identifier(&uuid) else {
        return Err("WKWebExtensionControllerConfiguration could not be created".into());
    };
    prepare_controller_webview_configuration(&configuration);
    let Some(controller) = WKWebExtensionController::with_configuration(&configuration) else {
        return Err("WKWebExtensionController could not be created".into());
    };

    let registry = Rc::new(TabRegistry::new());
    let window = MyBroExtensionWindow::new(mtm, Rc::clone(&registry));
    let delegate = MyBroExtensionControllerDelegate::new(mtm, &window);
    controller.set_extension_delegate(&delegate);
    controller.did_open_window(&window);
    controller.did_focus_window(&window);

    EXTENSION_RUNTIME.with(|slot| {
        *slot.borrow_mut() = Some(ExtensionRuntime {
            configuration,
            controller,
            controller_identifier: identifier,
            window,
            delegate,
            registry,
            fixture: FixtureState::missing(),
            created: Instant::now(),
            next_generation: 0,
            loaded: HashMap::new(),
            pending: HashMap::new(),
        });
    });
    Ok(())
}
