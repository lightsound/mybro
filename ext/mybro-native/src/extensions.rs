//! Process-wide `WKWebExtension` wiring for mybro: the persistent production
//! controller, the user-consented local package lifecycle (inspect, install,
//! update, enable, disable, uninstall) and the adapter that maps mybro's real
//! tab model onto WebKit's extension tab/window protocols.
//!
//! The fixture environment (`MYBRO_WEBEXTENSION_TEST_FIXTURE`) keeps its M1
//! isolation: a fixed test controller UUID, a separate extension-store root
//! and the autoloaded fixture package. Without it this module is real product
//! surface with a persistent random controller UUID and native-owned records.

use std::{
    cell::RefCell,
    collections::HashMap,
    path::{Path, PathBuf},
    rc::Rc,
    sync::{Mutex, mpsc},
    time::Instant,
};

mod action_popup;
mod adapters;
mod context_lifecycle;
mod context_tab_state;
mod controller_configuration;
mod data_deletion;
mod data_dir;
mod diagnostics;
mod fixture;
mod grants;
mod idle;
mod inspect;
mod inspection_parse;
mod install;
mod load_pipeline;
mod local_ports;
mod mutation_denial;
mod native_channel;
mod notifications;
mod objc_collections;
mod offscreen;
mod open_new_tab;
mod pending_load;
mod random_uuid;
mod runtime_bootstrap;
mod runtime_survey;
mod services;
mod set_enabled;
mod signatures;
mod tab_registration;
mod uninstall;
mod unsupported_apis;
mod update;
mod webkit_types;

pub(crate) use adapters::{
    MyBroExtensionControllerDelegate, MyBroExtensionTab, MyBroExtensionWindow, TAB_CHANGED_LOADING,
    TAB_CHANGED_TITLE, TAB_CHANGED_URL,
};
use adapters::{TabRegistry, WKWebExtensionContextAdapterExt, WKWebExtensionControllerAdapterExt};
use context_lifecycle::unload_extension_on_main;
use context_tab_state::{close_context_tab_state, sync_context_tab_state};
pub(crate) use controller_configuration::{
    attach_to_configuration, configuration_matches_controller,
};
use diagnostics::{store_diagnostics, tab_diagnostics};
use fixture::start_fixture_load;
use inspect::{discard_inspection_impl, inspect_crx_impl, inspect_impl};
use install::install_impl;
use load_pipeline::{parse_and_load, start_pending_load};
pub(crate) use native_channel::trace;
pub(crate) use open_new_tab::{
    OpenNewTabRequest, complete_registration as complete_open_new_tab_registration,
};
use runtime_bootstrap::ensure_runtime;
use services::{list_records, lock_services, services_result, services_result_mut, set_load_error};
use set_enabled::set_enabled_impl;
use signatures::signature_report;
pub(crate) use tab_registration::{
    note_navigation_state, register_tab, set_tab_active, set_tab_order, unregister_tab,
};
use uninstall::uninstall_impl;
use unsupported_apis::unsupported_apis_for_context;
use update::update_impl;
use webkit_types::{
    WKWebExtension, WKWebExtensionContext, WKWebExtensionController,
    WKWebExtensionControllerConfiguration, WKWebExtensionControllerConfigurationExt as _,
};

use block2::RcBlock;
use dispatch2::DispatchQueue;
use nsh_core::prelude::*;
use objc2::{
    ClassType as _, DefinedClass as _, MainThreadMarker, msg_send, rc::Retained,
    runtime::AnyObject, runtime::AnyProtocol, sel,
};
use objc2_foundation::NSString;
use serde_json::json;

use crate::extension_store::{self, ExtensionRecord, InspectedExtension, Inspection};
use crate::webview::{class, webkit};

const TEST_FIXTURE_ENV: &str = "MYBRO_WEBEXTENSION_TEST_FIXTURE";
const TEST_CONTROLLER_IDENTIFIER: &str = "76B6C24E-5F5E-4D64-9E4F-3357511221DB";
const GRANTED_EXPLICITLY: isize = 3;
const FRESH_CONTROLLER_SECONDS: f64 = 5.25;
const TEST_STATE_DIR_ENV: &str = "MYBRO_WEBEXTENSION_TEST_STATE_DIR";
const RESTART_PHASE_ENV: &str = "MYBRO_WEBEXTENSION_RESTART_PHASE";
const RESTART_SENTINEL_ENV: &str = "MYBRO_WEBEXTENSION_RESTART_SENTINEL";
const TEST_UNSUPPORTED_APIS_ENV: &str = "MYBRO_WEBEXTENSION_TEST_UNSUPPORTED_APIS";
// Only entries empirically observed to become undefined on this WebKit are
// production-masked. `browser.runtime.openOptionsPage` and the unprefixed or
// incorrectly cased variants were measured as silently ignored, so they are
// deliberately absent rather than pretend masking.
const PRODUCTION_UNSUPPORTED_APIS: [&str; 2] = ["browser.action", "browser.commands"];

fn web_extension_available() -> bool {
    webkit()
        && [
            c"WKWebExtension",
            c"WKWebExtensionContext",
            c"WKWebExtensionController",
            c"WKWebExtensionControllerConfiguration",
        ]
        .iter()
        .all(|name| class(name).is_some())
}

struct FixtureState {
    path: String,
    phase: &'static str,
    detail: String,
    permissions: Vec<String>,
    match_patterns: Vec<String>,
    injected_content: bool,
    errors: Vec<String>,
    extension: Option<Retained<WKWebExtension>>,
    context: Option<Retained<WKWebExtensionContext>>,
}

impl FixtureState {
    const fn loading(path: String) -> Self {
        Self {
            path,
            phase: "loading",
            detail: String::new(),
            permissions: Vec::new(),
            match_patterns: Vec::new(),
            injected_content: false,
            errors: Vec::new(),
            extension: None,
            context: None,
        }
    }

    const fn missing() -> Self {
        Self::loading(String::new())
    }
}

thread_local! {
    /// Per-extension background-load state, Lilo's loadStartedAt guard:
    /// unloading or killing a background mid-evaluation segfaults the worker
    /// process, so nothing may touch it while a load is genuinely in flight.
    /// The completion timestamp is the wedge signal — a zombie's load
    /// completion returns inside milliseconds because the call was a no-op,
    /// while a real boot holds it open.
    static BACKGROUND_LOADS: RefCell<HashMap<String, BackgroundLoad>> =
        RefCell::new(HashMap::new());
}

/// One load's lifecycle: when it started, and when WebKit's completion
/// answered (if it ever did — a hung worker's never does, Lilo-measured).
pub(super) struct BackgroundLoad {
    pub(super) started: Instant,
    pub(super) completed: bool,
}

/// Whether a load is genuinely in flight — begun and neither completed nor
/// older than Lilo's measured 10 s abandonment bound.
/// Completes the load entry when the worker it started actually handshakes.
/// The completion block is measured unreliable exactly in the reload case —
/// the fixed8 run's reload produced its generation seventy milliseconds
/// later without the completion ever firing, and the phantom in-flight entry
/// then blocked every zombie kill behind the boot-protection guard. The
/// handshake is the real boot-progress signal the guard exists for.
pub(super) fn note_worker_handshake(extension_id: &str) {
    BACKGROUND_LOADS.with(|slot| {
        if let Some(load) = slot.borrow_mut().get_mut(extension_id) {
            load.completed = true;
        }
    });
}

pub(super) fn background_load_in_flight(extension_id: &str) -> bool {
    BACKGROUND_LOADS.with(|slot| {
        slot.borrow().get(extension_id).is_some_and(|load| {
            !load.completed && load.started.elapsed() < std::time::Duration::from_secs(10)
        })
    })
}

/// Wakes one extension's worker through WebKit's `loadBackgroundContent`,
/// the documented explicit-start API Lilo's `BackgroundSupervisor` is built
/// on. Returns whether the wake was even attempted — a missing context or a
/// WebKit without the selector degrades to no-wake, and the caller answers
/// as though no receiver existed rather than pretending.
pub(super) fn load_background_content(extension_id: &str) -> bool {
    BACKGROUND_LOADS.with(|slot| {
        slot.borrow_mut().insert(
            extension_id.to_owned(),
            BackgroundLoad {
                started: Instant::now(),
                completed: false,
            },
        );
    });
    let completion_extension = extension_id.to_owned();
    EXTENSION_RUNTIME.with(|slot| {
        let borrowed = slot.borrow();
        let runtime = borrowed.as_ref()?;
        let loaded = runtime.loaded.get(extension_id)?;
        {
            // SAFETY: the context is a live WKWebExtensionContext owned by the
            // runtime; loadBackgroundContent is its documented explicitly-start
            // the background worker method, completion-handler nullable per the
            // header contract. respondsToSelector guards the private surface —
            // a WebKit without it degrades rather than crashing.
            let responds: bool = unsafe { msg_send![&*loaded.context, respondsToSelector: sel!(loadBackgroundContentWithCompletionHandler:)] };
            if !responds {
                // Try the shorter documented selector shape before giving up.
                // SAFETY: as above.
                let responds_short: bool = unsafe { msg_send![&*loaded.context, respondsToSelector: sel!(loadBackgroundContent:)] };
                if !responds_short {
                    return Some(false);
                }
            }
        }
        let completion = RcBlock::new(move |error: *mut AnyObject| {
            // The completion answers the question the whole wake design
            // stands on, so it is measured rather than assumed: a nil error
            // is WebKit accepting the start, anything else is the exact
            // refusal shape — including the frozen-but-undead window the
            // idle-close protocol creates. The completion flag doubles as
            // the boot-progress signal the kill verification consults.
            // SAFETY: an error of the call or nil, live for the callback.
            let description = unsafe { error.as_ref() }.map(|error| {
                // SAFETY: localizedDescription is NSError's documented
                // property.
                let text: Retained<NSString> = unsafe { msg_send![error, localizedDescription] };
                text.to_string()
            });
            BACKGROUND_LOADS.with(|slot| {
                if let Some(load) = slot.borrow_mut().get_mut(&completion_extension) {
                    load.completed = true;
                }
            });
            trace(&format!("load_background_content completion error={description:?}"));
        });
        // SAFETY: as above; the block matches the documented (NSError *)
        // completion signature.
        unsafe {
            let _: () = msg_send![&*loaded.context, loadBackgroundContentWithCompletionHandler: &*completion];
        }
        Some(true)
    })
    .unwrap_or(false)
}

/// Whether the loaded extension declares background content, answered by
/// WebKit's own extension object. The broker's connect wake predicate needs
/// it: a worker that never ran has reported no listeners, and treating the
/// missing report as authoritative would refuse every first-run connect —
/// Lilo's measured answer is the same shape (an unreported worker hears
/// every port) but only when background content exists to hear it.
pub(super) fn has_background_content(extension_id: &str) -> bool {
    EXTENSION_RUNTIME
        .with(|slot| {
            let borrowed = slot.borrow();
            let runtime = borrowed.as_ref()?;
            let loaded = runtime.loaded.get(extension_id)?;
            // SAFETY: the extension is a live WKWebExtension owned by the
            // runtime; hasBackgroundContent is its documented readonly property.
            let has: bool = unsafe { msg_send![&*loaded.extension, hasBackgroundContent] };
            Some(has)
        })
        .unwrap_or(false)
}

/// The hidden webview WebKit keeps for the extension's background content,
/// through Lilo's measured private selector. Present exactly while the
/// background process lives — a truly dead worker has neither — so it is
/// also the zombie test: no view means no nudge target and nothing to kill.
pub(super) fn background_webview(extension_id: &str) -> Option<Retained<AnyObject>> {
    EXTENSION_RUNTIME.with(|slot| {
        let borrowed = slot.borrow();
        let runtime = borrowed.as_ref()?;
        let loaded = runtime.loaded.get(extension_id)?;
        // SAFETY: the context is live; _backgroundWebView is Lilo's
        // production-measured private accessor, responds-guarded here.
        // Unlike the copy-rule webViewConfiguration this is a plain
        // accessor — the webview arrives +0, so it is retained first and
        // only then wrapped, keeping the Retained drop balanced.
        let responds: bool =
            unsafe { msg_send![&*loaded.context, respondsToSelector: sel!(_backgroundWebView)] };
        if !responds {
            return None;
        }
        // SAFETY: as above.
        let raw: *mut AnyObject = unsafe { msg_send![&*loaded.context, _backgroundWebView] };
        // SAFETY: the pointer is the live autoreleased webview or null;
        // retain_autoreleased balances exactly the ownership the
        // accessor declines to hand over.
        unsafe { Retained::retain_autoreleased(raw) }
    })
}

/// The revive nudge, Lilo's measured shape: a same-origin broadcast the
/// zombie worker's still-alive process receives, causing the shim's
/// reconnect listener to reopen the channel — the wake that preserves the
/// worker's memory. A no-op without the background view, which is correct:
/// a truly dead worker cannot hear anything and the load behind this starts
/// it fresh instead. The mode tells the two intents apart because the
/// broadcast reaches whatever worker hears it, not the one the broker had
/// in mind: "revive" follows a zombie declaration and replaces the suspect
/// channel, while "wake" only fires when the broker sees no channel at all,
/// where replacing a healthy one measurably tore just-delivered ports down
/// (the chrome-fixed7 run — a wake posted ahead of startup landed right
/// after the fresh handshake and the drop killed the connects it carried).
pub(super) fn nudge_worker(extension_id: &str, mode: &str) {
    let Some(view) = background_webview(extension_id) else {
        return;
    };
    let source = NSString::from_str(&format!(
        "new BroadcastChannel('mybro-reconnect').postMessage(\"{mode}\")"
    ));
    unsafe {
        // SAFETY: evaluateJavaScript is documented WKWebView API; a nil
        // completion is permitted. The view is the background's own, so the
        // script runs on the extension origin the worker shares.
        let _: () = msg_send![&*view, evaluateJavaScript: &*source, completionHandler: std::ptr::null::<AnyObject>()];
    }
    trace(&format!("nudge_worker {extension_id}"));
}

/// The in-place restart, Lilo's measured primitive: kill the background
/// webview's content process — the one signal that makes WebKit drop the
/// zombie — so the load behind it starts a fresh worker in the SAME
/// context, session storage surviving. False without the view or the SPI,
/// which degrades to relying on the plain load alone.
pub(super) fn kill_background_process(extension_id: &str) -> bool {
    let Some(view) = background_webview(extension_id) else {
        return false;
    };
    {
        // SAFETY: _killWebContentProcessAndResetState is Lilo's
        // production-measured WKWebView SPI for exactly this recovery,
        // responds-guarded here.
        let responds: bool = unsafe {
            msg_send![&*view, respondsToSelector: sel!(_killWebContentProcessAndResetState)]
        };
        if !responds {
            return false;
        }
        // SAFETY: as above.
        let _: () = unsafe { msg_send![&*view, _killWebContentProcessAndResetState] };
    }
    trace(&format!("kill_background_process {extension_id}"));
    true
}

/// Whether the loaded extension's own manifest declares the permission —
/// the browser-owned namespaces (notifications, idle) enforce what WebKit
/// cannot record, because WebKit drops permissions it does not know from its
/// grant record at parse time while the manifest representation keeps them.
/// Fail-closed on any missing piece: an extension whose object cannot be
/// reached does not hold anything.
pub(super) fn manifest_declares_permission(extension_id: &str, permission: &str) -> bool {
    EXTENSION_RUNTIME
        .with(|slot| {
            let borrowed = slot.borrow();
            let runtime = borrowed.as_ref()?;
            let loaded = runtime.loaded.get(extension_id)?;
            Some(offscreen::manifest_has_permission(
                &loaded.extension,
                permission,
            ))
        })
        .unwrap_or(false)
}

struct LoadedExtension {
    /// The record this context was loaded for; kept so diagnostics can tell
    /// which package generation a live context belongs to.
    record: ExtensionRecord,
    /// The package directory the context was loaded from.
    package_dir: PathBuf,
    /// Retained for the context's lifetime: WebKit does not document whether
    /// a context strongly retains its extension object, and unloading must
    /// never leave a context whose extension was freed underneath it.
    extension: Retained<WKWebExtension>,
    context: Retained<WKWebExtensionContext>,
}

struct PendingExtensionLoad {
    record: ExtensionRecord,
    package_dir: PathBuf,
    generation: u64,
    extension: Option<Retained<WKWebExtension>>,
    reply: Option<mpsc::Sender<Result<(), String>>>,
    auto_finish: bool,
}

struct ExtensionRuntime {
    configuration: Retained<WKWebExtensionControllerConfiguration>,
    controller: Retained<WKWebExtensionController>,
    controller_identifier: String,
    window: Retained<MyBroExtensionWindow>,
    delegate: Retained<MyBroExtensionControllerDelegate>,
    registry: Rc<TabRegistry>,
    fixture: FixtureState,
    created: Instant,
    next_generation: u64,
    loaded: HashMap<String, LoadedExtension>,
    pending: HashMap<String, PendingExtensionLoad>,
}

static LIFECYCLE_LOCK: Mutex<()> = Mutex::new(());

fn nsh_json() -> Option<serde_json::Value> {
    include_str!("../../../nsh.json")
        .parse::<serde_json::Value>()
        .ok()
}

thread_local! {
    static EXTENSION_RUNTIME: RefCell<Option<ExtensionRuntime>> = const { RefCell::new(None) };
}

fn run_on_main<T, F>(work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: Send + FnOnce() -> Result<T, String> + 'static,
{
    if MainThreadMarker::new().is_some() {
        return work();
    }
    let (sender, receiver) = mpsc::channel();
    DispatchQueue::main().exec_async(move || {
        let _ = sender.send(work());
    });
    receiver
        .recv()
        .map_err(|error| format!("main-thread extension action did not complete: {error}"))?
}

fn fixture_env_value(name: &str) -> Option<String> {
    if !test_fixture_configured() {
        return None;
    }
    std::env::var(name).ok().filter(|value| !value.is_empty())
}

fn unsupported_apis_override_configured() -> bool {
    test_fixture_configured() && std::env::var(TEST_UNSUPPORTED_APIS_ENV).is_ok()
}

// --- Production package lifecycle -------------------------------------------

fn load_enabled_at_startup() -> Result<(), String> {
    ensure_runtime()?;
    let records = list_records()?;
    for record in records.into_iter().filter(|record| record.enabled) {
        let package_dir = services_result(|services| services.store.active_path(&record))?;
        if !package_dir.join("manifest.json").is_file() {
            set_load_error(
                &record.id,
                Some("the active extension package is missing".to_owned()),
            );
            continue;
        }
        if let Err(error) = start_pending_load(record.clone(), package_dir, None, true) {
            set_load_error(&record.id, Some(error));
        }
    }
    Ok(())
}

fn remove_package_install_quietly(path: &Path) {
    if let Err(error) = crate::ext_package::remove_tree(path) {
        log::error!(
            "mybro/extensions: could not remove inactive package tree {}: {error}",
            path.display()
        );
    }
}

fn consume_inspection(token: &str) -> Result<Inspection, String> {
    if !extension_store::valid_token(token) {
        return Err("invalid inspection token".to_owned());
    }
    services_result_mut(|services| services.store.consume_inspection(token))
}

fn restore_record_after_failed_update(record: &ExtensionRecord) -> Option<String> {
    if !record.enabled {
        return None;
    }
    let package_dir = services_result(|services| services.store.active_path(record)).ok()?;
    parse_and_load(record.clone(), package_dir).err()
}

pub(crate) fn test_fixture_configured() -> bool {
    std::env::var(TEST_FIXTURE_ENV).is_ok_and(|path| !path.trim().is_empty())
}

/// Initializes extension persistence, the production controller and startup
/// loads before the webview prewarm chain creates its first configuration.
/// The fixture environment keeps its M1 isolated controller/store exactly;
/// without it this is real product surface rather than a test hook.
pub(crate) fn initialize_from_environment() {
    // The foreign-notification handler goes in before anything can post:
    // it is what a press of an extension notification ever reaches, and a
    // press that started the app only finds a handler registered this early.
    notifications::install_press_handler();
    // Force service initialization here, not at first use: the persistent
    // controller identifier must exist before any webview configuration is
    // created because WKWebViewConfiguration.webExtensionController is fixed
    // at webview initialization.
    let service_error = match &*lock_services() {
        Ok(_) => None,
        Err(error) => Some(error.clone()),
    };
    if let Some(error) = service_error {
        log::error!("mybro/extensions: store initialization failed: {error}");
        return;
    }
    let _ = services_result_mut(|services| {
        services.store.sweep_orphans();
        Ok(())
    });
    // Installed extensions use the same startup path in fixture mode as in
    // production: a fresh process must reload persisted enabled records
    // without any lifecycle call. The fixture autoload below is additional
    // test surface, not a replacement for that path.
    if let Err(error) = run_on_main(load_enabled_at_startup) {
        log::error!("mybro/extensions: startup extension loading failed: {error}");
    }
    if test_fixture_configured() {
        let Ok(path) = std::env::var(TEST_FIXTURE_ENV) else {
            return;
        };
        if let Err(error) = run_on_main(move || start_fixture_load(path)) {
            log::error!("mybro/extensions: fixture initialization failed: {error}");
        }
    }
}

/// The chrome-probe beacon log as raw lines, fixture mode only: the harness
/// cannot read /tmp through the capability-granted fs, and the test runner's
/// network layer refuses unregistered fetches, so the loopback evidence
/// crosses through native status exactly like the channel log does.
fn probe_beacon_lines() -> serde_json::Value {
    if !test_fixture_configured() {
        return serde_json::Value::Null;
    }
    let Ok(path) = std::env::var("MYBRO_CHROME_PROBE_BEACON_LOG") else {
        return serde_json::Value::Null;
    };
    if path.trim().is_empty() {
        return serde_json::Value::Null;
    }
    let Ok(text) = std::fs::read_to_string(path) else {
        return serde_json::Value::Null;
    };
    serde_json::Value::Array(
        text.lines()
            .filter(|line| !line.trim().is_empty())
            .map(|line| serde_json::Value::String(line.to_owned()))
            .collect(),
    )
}

/// Per-extension error census, the primary M9 observability: WebKit
/// collects every background-eval failure and API misuse on the context's
/// documented `errors` array, and a real extension's first death is almost
/// always written there rather than anywhere the channel log can see.
fn loaded_error_census() -> serde_json::Value {
    EXTENSION_RUNTIME.with(|slot| {
        let borrowed = slot.borrow();
        let mut out = serde_json::Map::new();
        if let Some(runtime) = borrowed.as_ref() {
            for (id, loaded) in &runtime.loaded {
                // SAFETY: the context is live; errors is its documented
                // readonly NSArray property. The census reads the array's
                // own description rather than messaging each element:
                // description exists on every NSObject (a verified send
                // that cannot trap on an unexpected element class), and
                // the string carries each element's own description —
                // everything a diagnostic needs in two sends total.
                let errors: Option<Retained<AnyObject>> =
                    unsafe { msg_send![&*loaded.context, errors] };
                let mut entry = serde_json::Map::new();
                if let Some(errors) = errors {
                    // SAFETY: as above.
                    let count: usize = unsafe { msg_send![&*errors, count] };
                    entry.insert("count".to_owned(), serde_json::Value::from(count));
                    if count > 0 {
                        // SAFETY: `errors` is the live array read above; description exists on
                        // every NSObject.
                        let description: Option<Retained<NSString>> =
                            unsafe { msg_send![&*errors, description] };
                        if let Some(description) = description {
                            let text = description.to_string();
                            entry.insert(
                                "descriptions".to_owned(),
                                serde_json::Value::String(text.chars().take(2000).collect()),
                            );
                        }
                    }
                }
                out.insert(id.clone(), serde_json::Value::Object(entry));
            }
        }
        serde_json::Value::Object(out)
    })
}

fn status_json() -> String {
    let available = web_extension_available();
    EXTENSION_RUNTIME.with(|slot| {
        let runtime = slot.borrow();
        let Some(runtime) = runtime.as_ref() else {
            return json!({
                "available": available,
                "phase": if available { "uninitialized" } else { "unavailable" },
                "controllerDelegateProtocolPresent": AnyProtocol::get(c"WKWebExtensionControllerDelegate").is_some(),
                "restartPhase": fixture_env_value(RESTART_PHASE_ENV),
                "restartExpectedSentinel": fixture_env_value(RESTART_SENTINEL_ENV),
                "chromeProbeCrx": fixture_env_value("MYBRO_CHROME_PROBE_CRX"),
                "chromeProbeBeaconLog": fixture_env_value("MYBRO_CHROME_PROBE_BEACON_LOG"),
                "unsupportedAPIs": unsupported_apis_for_context(),
                "unsupportedAPIsOverride": unsupported_apis_override_configured(),
                "store": store_diagnostics(),
                "channelLog": native_channel::channel_log_json(),
            "probeBeacons": probe_beacon_lines(),
            })
            .to_string();
        };
        let persistent = runtime.configuration.is_persistent();
        let active_tab = runtime.registry.active_tab();
        let active_tab_index = active_tab
            .as_ref()
            .map(|tab| runtime.registry.position(tab));
        json!({
            "available": available,
            "phase": runtime.fixture.phase,
            "detail": runtime.fixture.detail,
            "path": runtime.fixture.path,
            "controllerPersistent": persistent,
            "controllerIdentifier": runtime.controller_identifier.as_str(),
            "deferredLaunchPrepare": runtime_bootstrap::deferred_launch_prepare_state(),
            "controllerAgeSeconds": runtime.created.elapsed().as_secs_f64(),
            "restartPhase": fixture_env_value(RESTART_PHASE_ENV),
            "restartExpectedSentinel": fixture_env_value(RESTART_SENTINEL_ENV),
            "chromeProbeCrx": fixture_env_value("MYBRO_CHROME_PROBE_CRX"),
            "chromeProbeBeaconLog": fixture_env_value("MYBRO_CHROME_PROBE_BEACON_LOG"),
            "unsupportedAPIs": unsupported_apis_for_context(),
            "unsupportedAPIsOverride": unsupported_apis_override_configured(),
            "contextLoaded": runtime.fixture.context.is_some(),
            "extensionLoaded": runtime.fixture.extension.is_some(),
            "permissions": runtime.fixture.permissions,
            "matchPatterns": runtime.fixture.match_patterns,
            "injectedContentForLoopback": runtime.fixture.injected_content,
            "contextErrors": runtime.fixture.errors,
            "tabCount": runtime.registry.live_tabs().len(),
            "activeTabCount": usize::from(active_tab.is_some()),
            "activeTabIndex": active_tab_index,
            "tabs": tab_diagnostics(&runtime.registry),
            "windowPresent": true,
            "delegateWindowAlive": runtime.delegate.ivars().window.load().is_some(),
            "tabProtocolConforms": AnyProtocol::get(c"WKWebExtensionTab")
                .is_some_and(|protocol| MyBroExtensionTab::class().conforms_to(protocol)),
            "windowProtocolConforms": AnyProtocol::get(c"WKWebExtensionWindow")
                .is_some_and(|protocol| MyBroExtensionWindow::class().conforms_to(protocol)),
            "controllerDelegateProtocolPresent": AnyProtocol::get(c"WKWebExtensionControllerDelegate").is_some(),
            "signatures": signature_report(),
            "loadedIds": runtime.loaded.keys().collect::<Vec<_>>(),
            "pendingIds": runtime.pending.keys().collect::<Vec<_>>(),
            "store": store_diagnostics(),
            "channelLogLen": native_channel::channel_log_len(),
            "statusThread": format!("{:?}", std::thread::current().id()),
            "channelLog": native_channel::channel_log_json(),
            "probeBeacons": probe_beacon_lines(),
            // The machine's real idle clock, so the harness compares
            // queryState's answer against ground truth rather than guessing
            // at the machine's input history — a deterministic real
            // measurement regardless of what the user did before the run.
            "idleSeconds": idle::machine_idle_seconds(),
            "screenLocked": idle::machine_screen_locked(),
            "contextErrorCensus": loaded_error_census(),
        })
        .to_string()
    })
}

/// A fresh webview configuration for hosting an extension page of a loaded
/// extension, when `url` names one. `WKWebExtensionContext.webViewConfiguration`
/// returns a new copy per call carrying the enforcement state WebKit checks
/// (`_requiredWebExtensionBaseURL`, the CSP mode, the strong controller
/// binding of the Tab purpose), so the copy is the component's own to
/// configure further — no per-component addition reaches the popup or other
/// pages of the extension. Documented contract (WKWebExtensionContext.h):
/// navigations to the extension's base URL cancel in any webview not created
/// with this configuration, so creation-time selection is the only correct
/// hosting shape; it returns nil until the context is loaded.
pub(crate) fn page_configuration_for_url(url: &str) -> Option<Retained<AnyObject>> {
    use objc2::msg_send;
    MainThreadMarker::new()?;
    let scheme_end = url.find("://")?;
    let scheme = &url[..scheme_end];
    if scheme != "chrome-extension" && scheme != "webkit-extension" {
        return None;
    }
    let rest = &url[scheme_end + 3..];
    let host_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let host = rest[..host_end].to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }
    EXTENSION_RUNTIME.with(|slot| {
        let borrowed = slot.borrow();
        let runtime = borrowed.as_ref()?;
        let loaded = runtime.loaded.get(&host)?;
        let context: &AnyObject = loaded.context.as_ref();
        // SAFETY: `context` is a live loaded WKWebExtensionContext and
        // webViewConfiguration is its documented Tab-purpose configuration
        // factory, returning a fresh copy the caller owns.
        let configuration: Option<Retained<AnyObject>> =
            unsafe { msg_send![context, webViewConfiguration] };
        configuration
    })
}

/// Performs the default (non-tab-specific) action of a loaded chrome-route
/// extension. The anchor is stored before the perform so the asynchronous
/// popup presentation can consume it; performing with a nil tab is the
/// documented default-action shape, and tab-specific overrides are M5+ work.
fn perform_action_on_main(id: &str, x: f64, y: f64, width: f64, height: f64) -> Result<(), String> {
    use objc2::msg_send;
    EXTENSION_RUNTIME.with(|slot| {
        let borrowed = slot.borrow();
        let runtime = borrowed
            .as_ref()
            .ok_or_else(|| "the extension controller is not initialized".to_owned())?;
        let loaded = runtime
            .loaded
            .get(id)
            .ok_or_else(|| format!("extension {id} is not loaded"))?;
        action_popup::set_popup_anchor(
            id,
            action_popup::PopupAnchor {
                x,
                y,
                width,
                height,
            },
        );
        let context: &AnyObject = loaded.context.as_ref();
        // SAFETY: the context is a live loaded WKWebExtensionContext and
        // performActionForTab: with a nil tab is the documented default-action
        // trigger. If the action presents a popup, the delegate method fires
        // asynchronously once the popover is ready.
        let _: () =
            unsafe { msg_send![context, performActionForTab: std::ptr::null::<AnyObject>()] };
        Ok(())
    })
}

/// The fixture hook's main-thread half: activate the app and order the
/// first real window key and front, exactly as a focused browser would have
/// it. Reports what it found so a harness failure stays diagnostic.
fn order_window_front_on_main() -> Result<(), String> {
    use objc2_app_kit::NSApplication;
    let Some(mtm) = MainThreadMarker::new() else {
        return Err("not on the main thread".to_owned());
    };
    let application = NSApplication::sharedApplication(mtm);
    let Some(window) = application
        .keyWindow()
        .or_else(|| application.mainWindow())
        .or_else(|| application.windows().firstObject())
    else {
        return Err("no application window exists to order front".to_owned());
    };
    application.activate();
    window.makeKeyAndOrderFront(None);
    Ok(())
}

/// Reads every loaded extension's action state fresh from the live objects.
/// An extension whose action object is missing is reported absent rather
/// than guessed.
fn action_states_on_main() -> Result<String, String> {
    use objc2::msg_send;
    EXTENSION_RUNTIME.with(|slot| {
        let borrowed = slot.borrow();
        let runtime = borrowed
            .as_ref()
            .ok_or_else(|| "the extension controller is not initialized".to_owned())?;
        let mut states = serde_json::Map::new();
        for (id, loaded) in &runtime.loaded {
            let context: &AnyObject = loaded.context.as_ref();
            // SAFETY: actionForTab: with nil is the documented default-action
            // accessor on a live loaded context.
            let action: Option<Retained<AnyObject>> =
                unsafe { msg_send![context, actionForTab: std::ptr::null::<AnyObject>()] };
            let state = action.map_or_else(
                || serde_json::json!({"actionMissing": true}),
                |action| action_popup::action_state_json(&action),
            );
            states.insert(id.clone(), state);
        }
        Ok(serde_json::Value::Object(states).to_string())
    })
}

/// Local extension package management and lifecycle operations.
#[module]
pub(crate) struct Extensions;

#[module]
impl Extensions {
    /// Lets the user choose one unpacked extension folder or zip archive.
    /// The picker is NSH's official Rust-only file-dialog service; validation
    /// happens after selection because one macOS dialog may legitimately
    /// return either a folder or a zip.
    pub(crate) async fn pick_package() -> Result<Option<String>, String> {
        let dialog = nsh_core::file_dialog::OpenDialog::files_and_folders()
            .title("Choose Extension")
            .button_label("Choose");
        let picked = pick_paths(dialog).await?;
        let Some(path) = picked.and_then(|mut paths| {
            if paths.is_empty() {
                None
            } else {
                Some(paths.remove(0))
            }
        }) else {
            return Ok(None);
        };
        path.to_str()
            .map(str::to_owned)
            .ok_or_else(|| "the selected path is not valid UTF-8".to_owned())
            .map(Some)
    }

    /// Validates and privately stages a chosen package, returning the exact
    /// metadata any consent UI may show. Nothing is installed or loaded here.
    pub(crate) async fn inspect(path: String) -> Result<InspectedExtension, String> {
        blocking(move || inspect_impl(path))
            .await
            .unwrap_or_else(|error| Err(error.to_string()))
    }

    /// Validates, signature-verifies and privately stages a chosen `.crx`
    /// package for the Chrome-compat route. Nothing is installed or loaded.
    pub(crate) async fn inspect_crx(path: String) -> Result<InspectedExtension, String> {
        blocking(move || inspect_crx_impl(path))
            .await
            .unwrap_or_else(|error| Err(error.to_string()))
    }

    /// Discards a private staged inspection after cancelled consent.
    pub(crate) async fn discard_inspection(token: String) -> Result<(), String> {
        blocking(move || discard_inspection_impl(token))
            .await
            .unwrap_or_else(|error| Err(error.to_string()))
    }

    /// Installs an already inspected package after explicit user consent.
    pub(crate) async fn install(token: String) -> Result<Vec<ExtensionRecord>, String> {
        blocking(move || install_impl(token))
            .await
            .unwrap_or_else(|error| Err(error.to_string()))
    }

    /// Replaces an installed package with an already inspected update after explicit user consent.
    pub(crate) async fn update(id: String, token: String) -> Result<Vec<ExtensionRecord>, String> {
        blocking(move || update_impl(id, token))
            .await
            .unwrap_or_else(|error| Err(error.to_string()))
    }

    /// Lists installed extensions and honest load errors.
    pub(crate) async fn list() -> Result<Vec<ExtensionRecord>, String> {
        blocking(list_records)
            .await
            .unwrap_or_else(|error| Err(error.to_string()))
    }

    /// Enables or disables an extension. Disabled extensions are unloaded and produce no new injection or events.
    pub(crate) async fn set_enabled(
        id: String,
        enabled: bool,
    ) -> Result<Vec<ExtensionRecord>, String> {
        blocking(move || set_enabled_impl(id, enabled))
            .await
            .unwrap_or_else(|error| Err(error.to_string()))
    }

    /// Unloads an extension, deletes its WebKit data records, then removes its package and metadata.
    pub(crate) async fn uninstall(id: String) -> Result<Vec<ExtensionRecord>, String> {
        blocking(move || uninstall_impl(id))
            .await
            .unwrap_or_else(|error| Err(error.to_string()))
    }

    /// Registers the browser shell's listener for extension-requested tab
    /// creation (`chrome.tabs.create`). Each request carries a one-time
    /// correlation token the shell threads into the created webview's
    /// `browserCreationToken` prop; WebKit's parked completion resolves only
    /// when exactly that webview registers as an extension tab, or fails
    /// closed after a bounded timeout. Registration replaces any previous
    /// listener.
    pub(crate) fn on_open_new_tab_request(
        #[args(request)] listener: Callback<OpenNewTabRequest>,
        cx: CallCx<'_>,
    ) {
        open_new_tab::register_listener(listener, &cx);
    }

    /// Performs the extension's action as though the toolbar button was
    /// clicked, carrying the button's measured window rect (CSS pixels,
    /// top-left origin) so the popup can anchor to it.
    pub(crate) async fn perform_action(
        id: String,
        x: f64,
        y: f64,
        width: f64,
        height: f64,
    ) -> Result<(), String> {
        run_on_main(move || perform_action_on_main(&id, x, y, width, height))
    }

    /// A JSON survey of every loaded extension's action state: label, badge,
    /// enabled, whether it presents a popup. Read fresh from the live action
    /// objects, so browser chrome can rerender on every query.
    pub(crate) async fn action_states() -> Result<String, String> {
        run_on_main(action_states_on_main)
    }

    /// Fixture-only harness hook: orders the first application window key and
    /// front. A browser window is always visible when the user clicks an
    /// action in production, and `NSPopover` cannot present in an invisible
    /// window — measured in the round-2 harness, whose host never orders its
    /// windows in — so the harness reproduces the production condition
    /// through this hook instead of weakening the presentation evidence.
    pub(crate) async fn test_order_window_front() -> Result<(), String> {
        if !test_fixture_configured() {
            return Err("test_order_window_front requires the test fixture".to_owned());
        }
        run_on_main(order_window_front_on_main)
    }

    /// A JSON snapshot of controller, fixture, adapter protocol and signature state.
    pub(crate) async fn test_status() -> Result<String, String> {
        if !test_fixture_configured() {
            return Ok(
                json!({"testOnly": true, "available": web_extension_available()}).to_string(),
            );
        }
        run_on_main(|| Ok(status_json()))
    }

    /// Fixture-only harness hook: injects a press exactly as the foreign
    /// notification handler receives one, so the harness measures the whole
    /// routing leg (registry lookup, worker wake, onClicked dispatch) without
    /// physically clicking a banner — the one leg it does not measure is the
    /// center's own delivery to the delegate, which the platform owns.
    pub(crate) async fn test_notification_press(center_id: String) -> Result<bool, String> {
        if !test_fixture_configured() {
            return Err("test_notification_press requires the test fixture".to_owned());
        }
        run_on_main(move || Ok(notifications::inject_test_press(&center_id)))
    }

    /// Fixture-only harness hook: emits an idle state change through the
    /// exact path a real transition takes (`push_worker_event`, wake, queue,
    /// flush). Synthetic only in its trigger — the state machine's own
    /// transition logic is unit-tested and the machine's real readings are
    /// measured through queryState against idleSeconds — so every leg of the
    /// security-critical path carries real evidence.
    pub(crate) async fn test_idle_emit(
        extension_id: String,
        state: String,
    ) -> Result<bool, String> {
        if !test_fixture_configured() {
            return Err("test_idle_emit requires the test fixture".to_owned());
        }
        run_on_main(move || Ok(idle::emit_test_transition(&extension_id, &state)))
    }

    /// Fixture-only harness hook: asks the probe worker to wedge its event
    /// loop through the same ordered worker-event transport production events
    /// use. The wedge itself lives in the probe package; this hook only
    /// delivers the browser-owned control event, so production extensions
    /// have no such listener and no such behavior.
    pub(crate) async fn test_wedge_worker(extension_id: String) -> Result<bool, String> {
        if !test_fixture_configured() {
            return Err("test_wedge_worker requires the test fixture".to_owned());
        }
        run_on_main(move || {
            Ok(local_ports::push_worker_event_for_fixture(
                &extension_id,
                "mybro.testWedge",
                json!([]),
            ))
        })
    }

    /// Fixture-only harness hook: the identifiers the notification center
    /// actually holds delivered right now — the ground truth of whether a
    /// post landed in the system, independent of the browser's own registry.
    pub(crate) async fn test_delivered_notifications() -> Result<String, String> {
        if !test_fixture_configured() {
            return Err("test_delivered_notifications requires the test fixture".to_owned());
        }
        notifications::delivered_ids().await
    }
}
