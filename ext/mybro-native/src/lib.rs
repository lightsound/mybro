//! The app's Rust, an nshm of its own (`nsh.json` `"dependencies"`): what
//! `App.tsx` imports from `mybro-native`. Their TypeScript declarations are
//! generated from these types into `.nsh/types/mybro-native.d.ts`.

use nsh_core::prelude::*;

#[cfg(target_os = "macos")]
mod crx;
#[cfg(target_os = "macos")]
mod ext_package;
mod ext_prepare;
#[cfg(target_os = "macos")]
mod extension_store;
#[cfg(target_os = "macos")]
mod extensions;

/// Harness tooling re-exports: the chrome-route evidence harness packs probe
/// fixtures into real signed CRX3 files (examples/crx-pack.rs).
#[cfg(target_os = "macos")]
pub use crx::pack_crx;
#[cfg(target_os = "macos")]
pub use ext_package::validate_tree_chrome as validate_tree_chrome_for_harness;
#[cfg(target_os = "macos")]
pub use ext_package::zip_folder as zip_folder_for_harness;
#[cfg(target_os = "macos")]
pub use ext_package::zip_folder_capped as zip_folder_capped_for_harness;
/// What `validate_tree_chrome_for_harness` returns, so a caller can name it.
#[cfg(target_os = "macos")]
pub use ext_package::{ChromeManifestPolicy, ManifestPolicy, WarEntry};
#[cfg(target_os = "macos")]
mod thumbnails;
#[cfg(target_os = "macos")]
mod vault;
#[cfg(target_os = "macos")]
mod webview;

/// Milliseconds since the Unix epoch: 0 when the clock is set before it, and
/// saturating should it ever outgrow 64 bits.
#[cfg(target_os = "macos")]
pub(crate) fn unix_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| {
            u64::try_from(since.as_millis()).unwrap_or(u64::MAX)
        })
}

/// The native components this crate registers on macOS.
#[native_components(macos)]
fn components(components: &nsh_platform_macos::Components) {
    extensions::initialize_from_environment();
    webview::prewarm_later();
    // The marker is captured by a factory that cannot leave this thread, so
    // every web view is built where the marker was taken.
    let Some(mtm) = objc2::MainThreadMarker::new() else {
        log::error!("mybro-native: components were registered off the main thread; no web view");
        return;
    };
    components.register(
        "mybro/webview",
        std::rc::Rc::new(move |cx| Box::new(webview::MyBroWebView::new(cx, mtm))),
    );
}

/// What the nshm exports to TSX, imported from `mybro-native`.
#[native_module("mybro-native")]
fn native(registry: &mut Registry) {
    #[cfg(target_os = "macos")]
    {
        registry.module::<webview::content_blocking::ContentBlocking>();
        registry.module::<extensions::Extensions>();
        registry.module::<thumbnails::Thumbnails>();
        registry.module::<webview::interaction_state::InteractionStates>();
    }
}
