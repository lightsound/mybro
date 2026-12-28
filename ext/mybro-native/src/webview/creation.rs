//! Construction of one component's WebKit configuration and web view,
//! including adoption of the process-wide prewarmed spare.

use objc2::{
    DefinedClass as _, msg_send,
    rc::{Allocated, Retained, Weak},
    runtime::AnyObject,
};
use objc2_foundation::{NSRect, NSString};

use super::{
    class,
    handler::MyBroWebHandler,
    observer::{MyBroWebObserver, set_web_observation},
    prewarm, set_draws_background_transparent,
    webkit_types::{
        WKPreferencesExt as _, WKWebViewConfiguration, WKWebViewConfigurationExt,
        WKWebsiteDataStore, WKWebsiteDataStoreExt as _,
    },
};
use crate::extensions;

/// Copies the vended extension configuration's preferences object when the
/// runtime supports it. `WKWebViewConfiguration` copies can share one
/// preferences object with every sibling copy (measured by Lilo), so writes
/// the component pipeline applies later — element fullscreen, the automatic
/// window.open posture, per-page javaScriptEnabled — would otherwise reach
/// the extension's popup and every other page of it. `WKPreferences` copying
/// is not documented API; the guard keeps the hosting correct-but-shared on
/// a WebKit that drops it, which degrades isolation rather than safety.
fn copy_preferences_for_extension_page(config: &AnyObject) {
    // SAFETY: `config` is a live WKWebViewConfiguration copy vended by the
    // context. `preferences` and `setPreferences:` are documented properties;
    // `copy` is NSCopying-shaped and guarded by respondsToSelector before use.
    let preferences: Option<Retained<AnyObject>> = unsafe { msg_send![config, preferences] };
    let Some(preferences) = preferences else {
        return;
    };
    let copy_sel = objc2::sel!(copy);
    // SAFETY: as above.
    let responds: bool = unsafe { msg_send![&*preferences, respondsToSelector: copy_sel] };
    if !responds {
        log::warn!(
            "mybro/webview: extension configuration preferences are not copyable; per-component writes will be shared"
        );
        return;
    }
    // SAFETY: `preferences` is the live object read above; copy is the
    // documented NSCopying method.
    let copied: Option<Retained<AnyObject>> = unsafe { msg_send![&*preferences, copy] };
    if let Some(copied) = copied {
        // SAFETY: setPreferences: is the documented setter of the live
        // configuration, given the live copy.
        let _: () = unsafe { msg_send![config, setPreferences: &*copied] };
    }
}

/// Makes the configuration and web view of one component; `None` when a
/// WebKit class or object is missing. A prewarmed spare is reused when one is
/// available: user scripts and the script-message handler are per-component
/// state added through the shared user-content controller after creation,
/// while the spare's fixed configuration choices are the component's typical
/// ones.
pub(super) fn make_web(
    handler: &MyBroWebHandler,
    observer: &MyBroWebObserver,
    incognito: bool,
    initial_src: Option<&str>,
) -> Option<(Retained<WKWebViewConfiguration>, Retained<AnyObject>)> {
    (|| {
        // An extension page can only commit in a webview created from the
        // context's own configuration (WebKit cancels the navigation
        // otherwise — the documented hosting contract). Selection must
        // happen here because the configuration is immutable afterwards;
        // incognito never qualifies because extension contexts have no
        // private-data access. The copy WebKit vends is this component's
        // own, but its preferences object can be shared across copies, so
        // per-component writes below need a copied preferences object —
        // the same contamination Lilo measured and copies away.
        extensions::trace(&format!(
            "make_web initial_src={} incognito={incognito}",
            initial_src.unwrap_or("<none>")
        ));
        let extension_config = if incognito {
            None
        } else {
            initial_src.and_then(extensions::page_configuration_for_url)
        };
        extensions::trace(&format!(
            "make_web extension_config={}",
            extension_config.is_some()
        ));
        // The process-wide spare is tied to the default persistent data
        // store. Incognito components fail closed into a fresh configuration
        // instead of reusing it; the data store is fixed at WKWebView creation.
        let spare = if incognito || extension_config.is_some() {
            None
        } else {
            prewarm::take_spare()
                .filter(|(config, _)| extensions::configuration_matches_controller(config))
        };
        let prewarm_adopted = spare.is_some();
        let (config, web) = if let Some(spare) = spare {
            spare
        } else if let Some(extension_config) = extension_config {
            copy_preferences_for_extension_page(&extension_config);
            // SAFETY: WebKit's documented API, sent dynamically after WebKit is loaded.
            let alloc: Allocated<AnyObject> = unsafe { msg_send![class(c"WKWebView")?, alloc] };
            // SAFETY: WKWebView's documented initializer, consuming the allocation
            // above with the live configuration.
            let web: Retained<AnyObject> = unsafe {
                msg_send![
                    alloc,
                    initWithFrame: NSRect::ZERO,
                    configuration: &*extension_config
                ]
            };
            // SAFETY: the object is contractually a WKWebViewConfiguration —
            // webViewConfiguration is documented to vend exactly that — so
            // the downcast cannot fail in a correct WebKit, and the typed
            // half answers the same documented messages the creation
            // pipeline reads back.
            let typed: Retained<WKWebViewConfiguration> =
                unsafe { Retained::cast_unchecked(extension_config) };
            (typed, web)
        } else {
            let config = WKWebViewConfiguration::new_configuration()?;
            prewarm::share_process_pool(&config);
            let preferences = WKWebViewConfigurationExt::preferences(&*config);
            preferences.set_element_fullscreen_enabled(true);
            // Standard browser popup posture: WebKit's macOS default YES
            // lets any page window.open() without user interaction. With
            // NO, WebKit requires transient user activation itself, ahead
            // of mybro's own burst budget and close protection.
            preferences.set_java_script_can_open_windows_automatically(false);
            if incognito {
                // WKWebsiteDataStore.h documents +nonPersistentDataStore:
                // "no data will be written to the file system" and it is
                // the documented store for implementing private browsing.
                // If it is unavailable, creation must fail rather than
                // silently become persistent.
                let store = WKWebsiteDataStore::non_persistent_store()?;
                config.set_website_data_store(&store);
            } else {
                extensions::attach_to_configuration(&config);
                // Made on first use; the WKWebView would otherwise. This is
                // the default persistent store, left implicit as before.
                let _ = config.website_data_store();
            }
            let _ = config.process_pool_object();
            // SAFETY: the receiver is the WKWebView class.
            let alloc: Allocated<AnyObject> = unsafe { msg_send![class(c"WKWebView")?, alloc] };
            // SAFETY: as above.
            let web: Retained<AnyObject> = unsafe {
                msg_send![
                    alloc,
                    initWithFrame: NSRect::ZERO,
                    configuration: &*config
                ]
            };
            (config, web)
        };
        handler.ivars().prewarm_adopted.set(prewarm_adopted);
        let content = config.user_content_controller();
        // SAFETY: `content` is the live user content controller and `handler` the
        // live handler; the method is documented.
        let _: () = unsafe {
            msg_send![
                &content,
                addScriptMessageHandler: &**handler,
                name: &*NSString::from_str("nsh")
            ]
        };
        *handler.ivars().web.borrow_mut() = Some(Weak::from(&web));
        // SAFETY: `web` is the view just created and `handler` is live; the
        // documented setter holds it weakly.
        let _: () = unsafe { msg_send![&web, setNavigationDelegate: &**handler] };
        // SAFETY: as for the navigation delegate.
        let _: () = unsafe { msg_send![&web, setUIDelegate: &**handler] };
        set_web_observation(&web, observer, true);
        // Transparent by default: a page without a background shows the
        // view behind it, the way the node's background expects. This is
        // the deliberate drawsBackground KVC exception documented at the
        // helper; its private-implementation guard skips the write if a
        // future WebKit removes the key.
        set_draws_background_transparent(&web);
        Some((config, web))
    })()
}
