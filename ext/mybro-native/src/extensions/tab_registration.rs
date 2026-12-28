use std::rc::Rc;

use objc2::{
    DefinedClass as _, MainThreadMarker,
    rc::{Retained, Weak},
    runtime::AnyObject,
};

use super::{
    EXTENSION_RUNTIME, ExtensionRuntime, MyBroExtensionTab, WKWebExtensionControllerAdapterExt as _,
};

/// Marks `tab` active because the browser shell said so. Activation is never
/// inferred from registration order: the native component receives mybro's
/// selection as a prop, and this is the only path that emits activation.
fn activate_tab(runtime: &ExtensionRuntime, tab: &Retained<MyBroExtensionTab>) {
    let previous = runtime.registry.active_tab();
    if previous
        .as_ref()
        .is_some_and(|previous| std::ptr::eq(&raw const **previous, &raw const **tab))
    {
        return;
    }
    *runtime.registry.active.borrow_mut() = Weak::from(tab);

    // WebKit's activation path itself reevaluates selection/highlighting
    // from the tab adapter; with mybro's single logical window a separate
    // select/deselect pair would only duplicate those events.
    runtime
        .controller
        .did_activate_tab(tab, previous.as_deref());
}

/// Registers a normal-browser webview as one extension tab. Incognito views
/// intentionally never register, even in later milestone iterations.
pub(crate) fn register_tab(
    web: &AnyObject,
    incognito: bool,
    order_key: f64,
    browser_active: bool,
) -> Option<Retained<MyBroExtensionTab>> {
    if incognito {
        return None;
    }
    let mtm = MainThreadMarker::new()?;
    EXTENSION_RUNTIME.with(|slot| {
        let runtime = slot.borrow();
        let runtime = runtime.as_ref()?;
        let tab = MyBroExtensionTab::new(
            mtm,
            web,
            &runtime.window,
            Rc::clone(&runtime.registry),
            &runtime.controller,
            order_key,
            browser_active,
        );
        runtime.registry.register(&tab);
        // The webview exists and its configuration already carries this
        // controller; registering a nil/unassociated view would poison
        // extension messaging state.
        runtime.controller.did_open_tab(&tab);
        if browser_active {
            activate_tab(runtime, &tab);
        }
        Some(tab)
    })
}

/// Unregisters a live tab adapter during component teardown.
pub(crate) fn unregister_tab(tab: &Retained<MyBroExtensionTab>) {
    if MainThreadMarker::new().is_none() {
        return;
    }
    EXTENSION_RUNTIME.with(|slot| {
        let borrowed = slot.borrow();
        let Some(runtime) = borrowed.as_ref() else {
            return;
        };
        runtime.registry.unregister(tab);
        // The window itself remains open while this component closes. The
        // adapter's owning controller is used so a future second controller
        // cannot cross-close another profile's tab.
        tab.ivars().controller.did_close_tab(tab, false);
    });
}

/// Applies the browser shell's active-tab signal to one registered adapter.
/// Activation is transition-based: a false edge never clears the old tab by
/// itself, because per-component delivery can otherwise invent a no-active-tab
/// state in the middle of one selection change. The old activation ends when
/// another true edge activates its replacement or when close unregisters it.
pub(crate) fn set_tab_active(tab: &Retained<MyBroExtensionTab>, active: bool) {
    if MainThreadMarker::new().is_none() {
        return;
    }
    EXTENSION_RUNTIME.with(|slot| {
        let borrowed = slot.borrow();
        let Some(runtime) = borrowed.as_ref() else {
            return;
        };
        tab.ivars().browser_active.set(active);
        if active {
            activate_tab(runtime, tab);
        }
    });
}

/// Applies the browser shell's ordering key and emits the documented move
/// lifecycle message when it changes the live extension-visible position.
pub(crate) fn set_tab_order(tab: &Retained<MyBroExtensionTab>, order_key: f64) {
    if MainThreadMarker::new().is_none() {
        return;
    }
    EXTENSION_RUNTIME.with(|slot| {
        let borrowed = slot.borrow();
        let Some(runtime) = borrowed.as_ref() else {
            return;
        };
        let old_position = runtime.registry.position(tab);
        tab.ivars().order_key.set(order_key);
        let new_position = runtime.registry.position(tab);
        if old_position == usize::MAX || new_position == usize::MAX || old_position == new_position
        {
            return;
        }
        // The tab remains in the same one logical window; `old_position` is
        // the API's expected pre-move index.
        runtime
            .controller
            .did_move_tab(tab, old_position, &runtime.window);
    });
}

/// Reports deduplicated URL/title/loading transitions for a webview's tab.
pub(crate) fn note_navigation_state(web: &AnyObject, properties: usize) {
    if MainThreadMarker::new().is_none() {
        return;
    }
    EXTENSION_RUNTIME.with(|slot| {
        let borrowed = slot.borrow();
        let Some(runtime) = borrowed.as_ref() else {
            return;
        };
        if properties == 0 {
            return;
        }
        let Some(tab) = runtime.registry.live_tabs().into_iter().find(|tab| {
            tab.ivars()
                .web
                .load()
                .is_some_and(|candidate| std::ptr::eq(&raw const *candidate, web))
        }) else {
            return;
        };
        // These bits are the public Loading, Title and URL values from
        // WKWebExtensionTab.h.
        runtime
            .controller
            .did_change_tab_properties(properties, &tab);
    });
}
