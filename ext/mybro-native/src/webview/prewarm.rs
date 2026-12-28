//! Process-wide WebKit warming for `mybro/webview`: a shared process pool
//! plus one spare web view made before the first component needs it. The spare
//! has no page, delegate, script handler or user script; those are attached
//! when a component adopts it, then another spare is queued.

use std::cell::{Cell, RefCell};

use dispatch2::DispatchQueue;
use objc2::{
    MainThreadMarker, msg_send,
    rc::{Allocated, Retained},
    runtime::{AnyObject, Bool},
};
use objc2_foundation::{NSRect, NSString};

use super::{
    class, content_blocking, set_draws_background_transparent, webkit,
    webkit_types::{
        WKPreferencesExt as _, WKWebViewConfiguration, WKWebViewConfigurationExt,
        WKWebsiteDataStore, WKWebsiteDataStoreExt as _,
    },
};
use crate::extensions;

thread_local! {
    /// The process pool warm-up reached. Holding it keeps WebKit's shared
    /// process-pool state alive for configurations made later. The object
    /// deliberately stays untyped: `objc2-web-kit` deprecates even the
    /// `WKProcessPool` type itself, while mybro deliberately still shares the
    /// pool and its zero-warning lane permits no new suppression.
    static WEB_POOL: RefCell<Option<Retained<AnyObject>>> = const { RefCell::new(None) };
    /// One unused web view and the typed configuration it was made with.
    static WEB_SPARE: RefCell<Option<(Retained<WKWebViewConfiguration>, Retained<AnyObject>)>> = const { RefCell::new(None) };
    /// A warm chain is on the main queue; at most one runs.
    static WEB_SPARE_SCHEDULED: Cell<bool> = const { Cell::new(false) };
}

/// Queues warm-up on the main queue. Registration normally already runs on
/// the main thread; when it does not, only the scheduling hop happens here and
/// every WebKit object is still made with a main-thread guarantee.
pub(crate) fn prewarm_later() {
    if MainThreadMarker::new().is_none() {
        DispatchQueue::main().exec_async(prewarm_later);
        return;
    }
    // WebKit's store implementation asserts main-runloop use and answers
    // completion blocks there; prepare only after the main-thread hop above.
    content_blocking::prepare();
    if WEB_SPARE_SCHEDULED.replace(true) {
        return;
    }
    DispatchQueue::main().exec_async(|| warm_step(0));
}

/// Takes the spare for a component, if warm-up finished one, and queues its
/// replacement. The tuple is `(configuration, webview)`.
pub(crate) fn take_spare() -> Option<(Retained<WKWebViewConfiguration>, Retained<AnyObject>)> {
    MainThreadMarker::new()?;
    let spare = WEB_SPARE.with(|spare| spare.borrow_mut().take());
    if spare.is_some() {
        prewarm_later();
    }
    spare
}

/// Gives `config` the warmed process pool when one exists.
pub(crate) fn share_process_pool(config: &WKWebViewConfiguration) {
    if let Some(pool) = WEB_POOL.with(|pool| pool.borrow().clone()) {
        config.set_process_pool_object(&pool);
    }
}

fn warm_step(step: u8) {
    if MainThreadMarker::new().is_none() || WEB_SPARE.with(|spare| spare.borrow().is_some()) {
        WEB_SPARE_SCHEDULED.set(false);
        return;
    }
    if !webkit() {
        WEB_SPARE_SCHEDULED.set(false);
        return;
    }
    // SAFETY: WebKit's documented API, sent dynamically after WebKit is
    // loaded. Each step is one main-queue turn so warm-up does not become a
    // single long startup stall.
    let more = unsafe {
        match step {
            0 => class(c"WKWebView").is_some_and(|cls| {
                let _: Bool = msg_send![cls, handlesURLScheme: &*NSString::from_str("https")];
                true
            }),
            1 => WKWebsiteDataStore::default_store().is_some(),
            2 => {
                let Some(config) = make_configuration() else {
                    WEB_SPARE_SCHEDULED.set(false);
                    return;
                };
                let pool = config.process_pool_object();
                let warmed = pool.is_some();
                WEB_POOL.with(|slot| *slot.borrow_mut() = pool);
                warmed
            }
            3 => make_configuration().is_some(),
            _ => {
                make_spare_web();
                false
            }
        }
    };
    if more {
        DispatchQueue::main().exec_async(move || warm_step(step + 1));
    } else {
        WEB_SPARE_SCHEDULED.set(false);
    }
}

fn make_configuration() -> Option<Retained<WKWebViewConfiguration>> {
    // Touching these properties here moves their one-time initialization out
    // of the first component's creation.
    let config = WKWebViewConfiguration::new_configuration()?;
    share_process_pool(&config);
    extensions::attach_to_configuration(&config);
    let preferences = WKWebViewConfigurationExt::preferences(&*config);
    preferences.set_element_fullscreen_enabled(true);
    // Same popup posture as component creation (see creation.rs): a prewarmed
    // spare must behave identically to a fresh configuration once adopted.
    preferences.set_java_script_can_open_windows_automatically(false);
    let _ = config.website_data_store();
    let _ = config.process_pool_object();
    let _ = config.user_content_controller();
    let _ = config.default_webpage_preferences();
    Some(config)
}

fn make_spare_web() {
    if WEB_SPARE.with(|spare| spare.borrow().is_some()) {
        return;
    }
    let spare = {
        (|| {
            let config = make_configuration()?;
            // SAFETY: WebKit's documented WKWebView initializer. Nothing is loaded;
            // the point is to pay framework/configuration/view creation before the
            // first real component asks for one.
            let alloc: Allocated<AnyObject> = unsafe { msg_send![class(c"WKWebView")?, alloc] };
            // SAFETY: as above.
            let web: Retained<AnyObject> = unsafe {
                msg_send![
                    alloc,
                    initWithFrame: NSRect::ZERO,
                    configuration: &*config
                ]
            };
            // Same deliberate drawsBackground KVC exception as component
            // creation, shared so warmed and unwarmed webviews behave alike
            // and so both use the private-implementation availability guard.
            set_draws_background_transparent(&web);
            Some((config, web))
        })()
    };
    WEB_SPARE.with(|slot| *slot.borrow_mut() = spare);
}
