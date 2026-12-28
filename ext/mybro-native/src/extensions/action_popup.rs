//! Extension action popups: the chrome-route toolbar surface. WebKit vends a
//! preloaded, correctly configured popover per action; mybro's work is the
//! trigger (`performActionForTab:`), the anchor conversion from browser
//! chrome's CSS coordinates, and the lifecycle discipline the popover
//! contract requires — including the gap-90 write-after-free workaround
//! measured in Lilo's WEBKIT-GAPS: after the delegate completion, WebKit's
//! color-scheme check writes into the action without holding it, so the
//! action must stay retained until a script evaluated after it answers.

use std::cell::RefCell;
use std::collections::HashMap;

use block2::{Block, RcBlock};
use objc2::msg_send;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2_app_kit::{NSApplication, NSPopover, NSView};
use objc2_foundation::{MainThreadMarker, NSObject, NSPoint, NSRect, NSRectEdge, NSSize, NSString};

/// The browser-chrome anchor in window CSS coordinates (top-left origin):
/// the toolbar button's frame, measured through NSH's `measure()` and passed
/// into `perform_action`. Converted to AppKit's bottom-left origin at
/// presentation time, exactly like Lilo's bridge rect.
#[derive(Clone, Copy)]
pub(super) struct PopupAnchor {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

struct PopupPresentation {
    action: Retained<AnyObject>,
    extension_id: String,
}

thread_local! {
    static ANCHORS: RefCell<HashMap<String, PopupAnchor>> = RefCell::new(HashMap::new());
    static PRESENTATIONS: RefCell<HashMap<usize, PopupPresentation>> = RefCell::new(HashMap::new());
}

fn presents_popup(action: &AnyObject) -> bool {
    // SAFETY: `action` is a live WKWebExtensionAction vended by WebKit;
    // presentsPopup is its documented Bool property.
    let present: objc2::runtime::Bool = unsafe { msg_send![action, presentsPopup] };
    present.as_bool()
}

fn popup_popover(action: &AnyObject) -> Option<Retained<NSPopover>> {
    // SAFETY: `action` is a live WKWebExtensionAction; popupPopover is its
    // documented nullable NSPopover property, so the downcast target matches
    // the documented class exactly.
    let popover: Option<Retained<AnyObject>> = unsafe { msg_send![action, popupPopover] };
    let object = popover?;
    object.downcast::<NSPopover>().ok()
}

fn popup_web_view(action: &AnyObject) -> Option<Retained<AnyObject>> {
    // SAFETY: `action` is a live WKWebExtensionAction; popupWebView is its
    // documented nullable WKWebView property.
    unsafe { msg_send![action, popupWebView] }
}

fn extension_id_of(context: &AnyObject) -> String {
    // SAFETY: `context` is a live WKWebExtensionContext; uniqueIdentifier is
    // its documented NSString property.
    let identifier: Option<Retained<NSString>> = unsafe { msg_send![context, uniqueIdentifier] };
    identifier.map_or_default(|id| id.to_string())
}

fn content_view() -> Option<Retained<NSView>> {
    let mtm = MainThreadMarker::new()?;
    let application = NSApplication::sharedApplication(mtm);
    // The key or main window is the right anchor in a focused app. A harness
    // or background app can have neither while its one window is on screen,
    // so fall back to the first real window rather than failing the popup.
    let key = application.keyWindow();
    let main = application.mainWindow();
    let window = key
        .clone()
        .or_else(|| main.clone())
        .or_else(|| application.windows().firstObject());
    if let Some(window) = &window {
        let (visible, miniaturized, on_space): (bool, bool, bool) = {
            // SAFETY: `window` is a live NSWindow; every property read here is
            // documented AppKit state, read on the main thread.
            let v: objc2::runtime::Bool = unsafe { msg_send![&**window, isVisible] };
            // SAFETY: as above.
            let z: objc2::runtime::Bool = unsafe { msg_send![&**window, isMiniaturized] };
            // SAFETY: as above.
            let s: objc2::runtime::Bool = unsafe { msg_send![&**window, isOnActiveSpace] };
            (v.as_bool(), z.as_bool(), s.as_bool())
        };
        super::native_channel::trace(&format!(
            "popup anchor window visible={visible} miniaturized={miniaturized} onActiveSpace={on_space} key={} main={}",
            key.is_some(),
            main.is_some()
        ));
    } else {
        super::native_channel::trace("popup anchor window missing entirely");
    }
    let window = window?;
    window.contentView()
}

fn present_popover(
    popover: &NSPopover,
    delegate: &NSObject,
    anchor: Option<PopupAnchor>,
    content_view: &NSView,
) {
    // Delegate first: a close racing the presentation must still reach us.
    // The delegate is the long-lived controller-delegate adapter, assigned
    // duck-typed because popover delegates are weak and protocol adoption is
    // a respondsToSelector check in practice.
    // SAFETY: both objects are live main-thread objects and setDelegate: is
    // the documented property setter.
    let _: () = unsafe { msg_send![popover, setDelegate: delegate] };

    let bounds = content_view.bounds();
    let flipped = content_view.isFlipped();
    let rect = match anchor {
        Some(anchor) => {
            // Browser chrome measures in CSS pixels with a top-left origin.
            // In a non-flipped AppKit view the y axis grows upward, so the
            // rect mirrors around the content height; a flipped view takes
            // the measurement unchanged.
            let y = if flipped {
                anchor.y
            } else {
                bounds.size.height - anchor.y - anchor.height
            };
            NSRect::new(
                NSPoint::new(anchor.x, y),
                NSSize::new(anchor.width.max(1.0), anchor.height.max(1.0)),
            )
        }
        None => {
            // Without a measured button the popover still points where Chrome
            // users expect it: under the window's trailing toolbar edge.
            NSRect::new(
                NSPoint::new(
                    0.0,
                    if flipped {
                        8.0
                    } else {
                        bounds.size.height - 40.0
                    },
                ),
                NSSize::new(32.0, 32.0),
            )
        }
    };
    // Below the button, as Chrome shows it. Which edge that is depends on
    // the coordinate flavor: maxY is visually lower only when flipped.
    let edge = if flipped {
        NSRectEdge::MaxY
    } else {
        NSRectEdge::MinY
    };
    popover.showRelativeToRect_ofView_preferredEdge(rect, content_view, edge);
    // SAFETY: isShown is the documented BOOL property of the live popover.
    let shown: objc2::runtime::Bool = unsafe { msg_send![popover, isShown] };
    super::native_channel::trace(&format!(
        "popover showRelativeToRect returned, isShown={} rect=({},{} {}x{}) flipped={flipped}",
        shown.as_bool(),
        rect.origin.x,
        rect.origin.y,
        rect.size.width,
        rect.size.height
    ));
}

/// The delegate entry point, already on the main thread. The exact contract
/// measured in Lilo and documented in the header: completion(nil) accepts,
/// the popover comes preloaded, dismissal closes the popup, and the action
/// must outlive WebKit's color-scheme check.
pub(super) fn present_popup(
    delegate: &NSObject,
    action: &AnyObject,
    context: &AnyObject,
    completion: &Block<dyn Fn(*mut AnyObject)>,
) {
    super::native_channel::trace("delegate presentPopupForAction entered");
    if !presents_popup(action) {
        // A click-only action by design; resolve silently exactly like Lilo.
        completion.call((std::ptr::null_mut(),));
        return;
    }
    let Some(popover) = popup_popover(action) else {
        log::error!("mybro/extensions: action presents a popup but WebKit built no popover");
        completion.call((std::ptr::null_mut(),));
        return;
    };
    let Some(content_view) = content_view() else {
        log::error!("mybro/extensions: no anchor view available for the extension popup");
        completion.call((std::ptr::null_mut(),));
        return;
    };

    let extension_id = extension_id_of(context);
    let anchor = ANCHORS.with(|slot| slot.borrow_mut().remove(&extension_id));
    present_popover(&popover, delegate, anchor, &content_view);

    let key = Retained::as_ptr(&popover) as usize;
    let retained_action = unsafe {
        // SAFETY: `action` is a live object vended for the delegate call;
        // retaining it keeps it valid past the autorelease pool.
        Retained::retain(std::ptr::from_ref::<AnyObject>(action).cast_mut())
    };
    let Some(retained_action) = retained_action else {
        completion.call((std::ptr::null_mut(),));
        return;
    };
    PRESENTATIONS.with(|slot| {
        slot.borrow_mut().insert(
            key,
            PopupPresentation {
                action: retained_action.clone(),
                extension_id: extension_id.clone(),
            },
        );
    });

    completion.call((std::ptr::null_mut(),));
    super::native_channel::trace("delegate presentPopupForAction completion returned");

    // Gap 90: WebKit's color-scheme check writes into the action after the
    // completion without holding it. Evaluating a script of our own and
    // holding the action until it answers covers the window, because the
    // check's answer lands before ours.
    if let Some(web_view) = popup_web_view(action) {
        let script = NSString::from_str("0");
        let held = retained_action;
        let done = RcBlock::new(move |_result: *mut AnyObject, _error: *mut AnyObject| {
            drop(held.clone());
        });
        // SAFETY: `web_view` is a live WKWebView vended by the action, the
        // script is a constant expression, and WebKit copies the completion
        // block and calls it on the main thread.
        let _: () = unsafe {
            msg_send![&*web_view, evaluateJavaScript: &*script, completionHandler: &*done]
        };
    }
}

/// The popover-delegate entry point: dismissal closes the popup so WebKit
/// unloads the webview, exactly as the header's lifecycle contract requires.
pub(super) fn popover_did_close(notification: &AnyObject) {
    // SAFETY: the notification object is the closing NSPopover by the
    // documented notification contract.
    let object: Option<Retained<AnyObject>> = unsafe { msg_send![notification, object] };
    let Some(object) = object else {
        return;
    };
    let key = Retained::as_ptr(&object) as usize;
    let presentation = PRESENTATIONS.with(|slot| slot.borrow_mut().remove(&key));
    if let Some(presentation) = presentation {
        // SAFETY: the action is retained by the presentation; closePopup is
        // its documented dismissal method.
        let _: () = unsafe { msg_send![&*presentation.action, closePopup] };
        super::native_channel::trace("extension popup closed");
    }
}

/// Live popup document URLs of one extension, for the getContexts survey:
/// every presentation still on screen contributes its popup webview's
/// current URL, exactly like Lilo's extensionViews — the live URL stays
/// correct even when the popup navigated internally after opening.
pub(super) fn open_popup_urls(extension_id: &str) -> Vec<String> {
    PRESENTATIONS.with(|slot| {
        slot.borrow()
            .values()
            .filter(|presentation| presentation.extension_id == extension_id)
            .filter_map(|presentation| {
                let web_view = popup_web_view(&presentation.action)?;
                // SAFETY: the web view is a live WKWebView owned by the
                // action; URL is its documented nullable property.
                let url: Option<Retained<AnyObject>> = unsafe { msg_send![&*web_view, URL] };
                let url = url?;
                // SAFETY: absoluteString is NSURL's documented nullable
                // property.
                let absolute: Option<Retained<NSString>> =
                    unsafe { msg_send![&*url, absoluteString] };
                absolute.map(|value| value.to_string())
            })
            .collect()
    })
}

/// Stores the browser-chrome anchor for the next presentation of this
/// extension's popup; the delegate consumes it when WebKit is ready.
pub(super) fn set_popup_anchor(extension_id: &str, anchor: PopupAnchor) {
    ANCHORS.with(|slot| {
        slot.borrow_mut().insert(extension_id.to_owned(), anchor);
    });
}

/// Action-state survey for browser chrome and harness evidence: what the
/// button should render and whether a click will open a popup. Read fresh
/// from the live action object every time.
pub(super) fn action_state_json(action: &AnyObject) -> serde_json::Value {
    // SAFETY: `action` is a live WKWebExtensionAction; every property read
    // here is documented on WKWebExtensionAction.
    let label: Option<Retained<NSString>> = unsafe { msg_send![action, label] };
    // SAFETY: as for label; badgeText is documented on WKWebExtensionAction.
    let badge: Option<Retained<NSString>> = unsafe { msg_send![action, badgeText] };
    // SAFETY: as for label; isEnabled is documented on WKWebExtensionAction.
    let enabled: objc2::runtime::Bool = unsafe { msg_send![action, isEnabled] };
    let popover = popup_popover(action);
    let shown = popover.as_ref().map(|popover| {
        // SAFETY: the popover is a live NSPopover owned by the action;
        // isShown is its documented BOOL property.
        let shown: objc2::runtime::Bool = unsafe { msg_send![&**popover, isShown] };
        shown.as_bool()
    });
    let content_size = popover.as_ref().map(|popover| {
        // SAFETY: contentSize is the documented NSSize property of the
        // popover; it is the auto-sizing measurement: what the popup content
        // negotiated.
        let size: NSSize = unsafe { msg_send![&**popover, contentSize] };
        (size.width, size.height)
    });
    serde_json::json!({
        "label": label.map_or_default(|value| value.to_string()),
        "badgeText": badge.map_or_default(|value| value.to_string()),
        "enabled": enabled.as_bool(),
        "presentsPopup": presents_popup(action),
        "popoverAvailable": popover.is_some(),
        "popoverShown": shown,
        "popoverContentSize": content_size,
    })
}
