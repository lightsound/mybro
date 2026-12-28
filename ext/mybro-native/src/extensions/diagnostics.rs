use objc2::{DefinedClass as _, msg_send, rc::Retained};
use objc2_foundation::NSURL;
use serde_json::json;

use super::{TabRegistry, controller_configuration::current_controller, services::services_result};

pub(super) fn tab_diagnostics(registry: &TabRegistry) -> Vec<serde_json::Value> {
    let active = registry.active_tab();
    registry
        .ordered_tabs()
        .iter()
        .enumerate()
        .map(|(index, tab)| {
            let order_key = tab.ivars().order_key.get();
            let web = tab.ivars().web.load();
            // Browser-truth mutation evidence: the URL and zoom factor are
            // read straight off the real WKWebView through documented getters
            // so fixture assertions do not have to trust the extension-facing
            // tabs.query mirror of the same state.
            let url: Option<Retained<NSURL>> = web.as_ref().and_then(|web| {
                // SAFETY: WKWebView's documented URL getter.
                unsafe { msg_send![&**web, URL] }
            });
            let zoom: Option<f64> = web.as_ref().map(|web| {
                // SAFETY: WKWebView's documented pageZoom getter.
                unsafe { msg_send![&**web, pageZoom] }
            });
            // webNavigation event generation is keyed on the webview
            // configuration's webExtensionController association (WebKit
            // creates the reporting webprocess proxy only for pages whose
            // creation parameters carry it), so the association is direct
            // evidence of why navigation events can or cannot fire.
            let controller = current_controller();
            let controller_attached: Option<bool> = web.as_ref().map(|web| {
                    // SAFETY: WKWebView.configuration and
                    // WKWebViewConfiguration.webExtensionController are documented
                    // getters; identity comparison against the live controller.
                    let config: Retained<objc2::runtime::AnyObject> = unsafe { msg_send![&**web, configuration] };
                    // SAFETY: as above.
                    let attached: Option<Retained<objc2::runtime::AnyObject>> =
                        unsafe { msg_send![&config, webExtensionController] };
                    match (&attached, &controller) {
                        (Some(attached), Some(controller)) => {
                            Retained::as_ptr(attached)
                                == Retained::as_ptr(controller).cast::<objc2::runtime::AnyObject>()
                        }
                        (None, _) => false,
                        (Some(_), None) => true,
                    }
            });
            json!({
                "index": index,
                "orderKey": order_key.is_finite().then_some(order_key),
                "registrationSequence": tab.ivars().registration_sequence.get(),
                "browserActive": tab.ivars().browser_active.get(),
                "active": active
                    .as_ref()
                    .is_some_and(|active| std::ptr::eq(&raw const **active, &raw const **tab)),
                "webAlive": web.is_some(),
                "url": url.map(|url| url.absoluteString().map_or_else(String::new, |text| text.to_string())),
                "pageZoom": zoom,
                "webExtensionControllerAttached": controller_attached,
            })
        })
        .collect()
}

pub(super) fn store_diagnostics() -> serde_json::Value {
    services_result(|services| {
        let mut installs: Vec<serde_json::Value> = Vec::new();
        if let Ok(entries) = std::fs::read_dir(services.root.join("packages")) {
            for entry in entries.flatten() {
                let mut slots: Vec<String> =
                    std::fs::read_dir(entry.path()).map_or_default(|slots| {
                        slots
                            .flatten()
                            .map(|slot| slot.file_name().to_string_lossy().into_owned())
                            .collect()
                    });
                slots.sort();
                installs.push(json!({
                    "id": entry.file_name().to_string_lossy(),
                    "slots": slots,
                }));
            }
        }
        installs.sort_by(|left, right| left["id"].as_str().cmp(&right["id"].as_str()));
        let staging_entries = std::fs::read_dir(services.root.join("staging"))
            .map_or(0, |entries| entries.flatten().count());
        json!({
            "root": services.root.to_string_lossy(),
            "installs": installs,
            "stagingEntries": staging_entries,
            "lastDataDeletion": services.last_data_deletion,
        })
    })
    .unwrap_or_else(|error| json!({ "error": error }))
}
