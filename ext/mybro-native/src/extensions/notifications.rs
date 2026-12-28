//! `chrome.notifications` backing: creation, state and press routing. WebKit
//! knows the permission but no namespace (probe-measured absence, annex M0),
//! so the browser owns the surface. Posting talks to `UNUserNotificationCenter`
//! directly — not through NSH's `show_notification`, whose ambient pipeline
//! only runs inside the engine's entered runtime, which WebKit delegate
//! callbacks never are — and the notifications are deliberately unmarked, so
//! the platform treats them as foreign: presses come back through
//! `nsh_platform_apple`'s foreign-notification handler, the extension point
//! the platform documents for exactly this (its delegate stays single and
//! owned by the platform). Buttons are the honest degradation the annex
//! records: the platform forwards a foreign notification's plain press only,
//! never its category actions, so `buttons` are accepted and dropped.
//!
//! State is browser-owned because the center is not queried for it: every
//! create/clear passes through this registry, so it is authoritative for
//! getAll, matching how Chrome answers from its own records.

use std::cell::RefCell;
use std::collections::HashMap;

use block2::RcBlock;
use objc2::runtime::{AnyClass, AnyObject};
use objc2::{msg_send, rc::Retained};
use objc2_foundation::{NSArray, NSError, NSString};
use serde_json::json;

/// `UNAuthorizationOptionBadge | Sound | Alert` — the same ask the platform
/// makes for its own notifications.
const AUTHORIZATION: usize = 1 | 2 | 4;

/// Extension notification identifiers in the center are prefixed so the
/// foreign-handler intake never mistakes another sender's notification for
/// one. The rest is `<extensionId>/<notificationId>`; neither side carries
/// a `/` (extension ids are URL authority parts, notification ids come from
/// the extension or this module's minting), so the split is unambiguous.
const ID_PREFIX: &str = "ext/";

/// One live notification as the registry tracks it: the fields getAll must
/// hand back in Chrome's shape.
struct PostedNotification {
    title: String,
    message: String,
    type_: String,
    context_message: String,
}

thread_local! {
    /// keyed by the full center identifier (`ext/<extensionId>/<id>`).
    static POSTED: RefCell<HashMap<String, PostedNotification>> = RefCell::new(HashMap::new());
    /// The authorization ask happens once per run: macOS answers it once
    /// and later asks are no-ops, so there is nothing to repeat.
    static ASKED_PERMISSION: RefCell<bool> = const { RefCell::new(false) };
}

/// `UserNotifications` is not linked — the classes only exist once the
/// framework is loaded, which the platform backend does for its own posting
/// but nothing guarantees for ours. Loading is idempotent and the handle is
/// never closed, matching the platform's own shape.
fn framework() -> bool {
    use std::sync::OnceLock;
    static LOADED: OnceLock<bool> = OnceLock::new();
    *LOADED.get_or_init(|| {
        // SAFETY: loads a system framework; the handle is never closed.
        !unsafe {
            libc::dlopen(
                c"/System/Library/Frameworks/UserNotifications.framework/UserNotifications"
                    .as_ptr(),
                libc::RTLD_LAZY,
            )
        }
        .is_null()
    })
}

fn center() -> Option<Retained<AnyObject>> {
    if !framework() || NSBundle::mainBundle().bundleIdentifier().is_none() {
        return None;
    }
    let class = AnyClass::get(c"UNUserNotificationCenter")?;
    // SAFETY: the documented way to the process's notification center.
    Some(unsafe { msg_send![class, currentNotificationCenter] })
}

use objc2_foundation::NSBundle;

/// The first create asks macOS for authorization, as Lilo's measured shape
/// does: the system prompt appears on first use and the answer never waits
/// for it — Chrome's callback contract does not include the system's answer.
fn ask_permission_once() {
    ASKED_PERMISSION.with(|asked| {
        if *asked.borrow() {
            return;
        }
        *asked.borrow_mut() = true;
    });
    let Some(center) = center() else { return };
    let done = RcBlock::new(move |_granted: objc2::runtime::Bool, _error: *mut NSError| {});
    // SAFETY: a documented method and its block's signature.
    let () = unsafe {
        msg_send![&*center, requestAuthorizationWithOptions: AUTHORIZATION, completionHandler: &*done]
    };
}

/// Posts one notification to the center. Mirrored on the platform backend's
/// own posting, minus the `nsh` marker: its absence is exactly what makes
/// the press come back as foreign.
fn post_to_center(center_id: &str, title: &str, message: &str) {
    let Some(center) = center() else { return };
    let (Some(content_class), Some(request_class)) = (
        AnyClass::get(c"UNMutableNotificationContent"),
        AnyClass::get(c"UNNotificationRequest"),
    ) else {
        return;
    };
    // SAFETY: documented classes, properties and factory methods of the
    // UserNotifications framework; a nil trigger shows it now.
    let content: Retained<AnyObject> = unsafe { msg_send![content_class, new] };
    // SAFETY: as above.
    let () = unsafe { msg_send![&*content, setTitle: &*NSString::from_str(title)] };
    // SAFETY: as above.
    let () = unsafe { msg_send![&*content, setBody: &*NSString::from_str(message)] };
    // Extension notifications play no sound: Chrome notifications are
    // silent by default and the probe surface has no sound asset.
    // SAFETY: as above.
    let request: Retained<AnyObject> = unsafe {
        msg_send![
            request_class,
            requestWithIdentifier: &*NSString::from_str(center_id),
            content: &*content,
            trigger: None::<&AnyObject>
        ]
    };
    let done = RcBlock::new(move |error: *mut NSError| {
        // SAFETY: an error of the call or nil.
        if let Some(error) = unsafe { error.as_ref() } {
            log::warn!(
                "mybro/extensions: notification not shown: {}",
                error.localizedDescription()
            );
        }
    });
    // SAFETY: as above.
    let () = unsafe {
        msg_send![
            &*center,
            addNotificationRequest: &*request,
            withCompletionHandler: &*done
        ]
    };
}

/// Removes one notification, pending and delivered — Chrome's clear covers
/// both, and the common case is delivered.
fn remove_from_center(center_id: &str) {
    let Some(center) = center() else { return };
    let ids = NSArray::from_retained_slice(&[NSString::from_str(center_id)]);
    // SAFETY: documented methods taking an array of identifiers.
    let () =
        unsafe { msg_send![&*center, removePendingNotificationRequestsWithIdentifiers: &*ids] };
    // SAFETY: as above.
    let () = unsafe { msg_send![&*center, removeDeliveredNotificationsWithIdentifiers: &*ids] };
}

fn post(extension_id: &str, notification_id: &str, options: &serde_json::Value) {
    let title = options
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_owned();
    let message = options
        .get("message")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_owned();
    let center_id = format!("{ID_PREFIX}{extension_id}/{notification_id}");
    POSTED.with(|slot| {
        slot.borrow_mut().insert(
            center_id.clone(),
            PostedNotification {
                title: title.clone(),
                message: message.clone(),
                type_: options
                    .get("type")
                    .and_then(|v| v.as_str())
                    .unwrap_or("basic")
                    .to_owned(),
                context_message: options
                    .get("contextMessage")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_owned(),
            },
        );
    });
    ask_permission_once();
    post_to_center(&center_id, &title, &message);
}

fn create(extension_id: &str, params: &serde_json::Value) -> serde_json::Value {
    let requested = params
        .get("notificationId")
        .or_else(|| params.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    // Chrome treats an empty id like a missing one: each such create is new.
    // The mint only has to be unique within the process's lifetime — the
    // registry and the center both drop their records with it.
    let notification_id = if requested.is_empty() {
        static SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        format!(
            "mybro-{}",
            SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1
        )
    } else {
        requested.to_owned()
    };
    let options = params
        .get("options")
        .cloned()
        .unwrap_or_else(|| params.clone());
    post(extension_id, &notification_id, &options);
    json!({ "notificationId": notification_id })
}

fn clear(extension_id: &str, params: &serde_json::Value) -> serde_json::Value {
    let notification_id = params
        .get("notificationId")
        .or_else(|| params.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let center_id = format!("{ID_PREFIX}{extension_id}/{notification_id}");
    let existed = POSTED.with(|slot| slot.borrow_mut().remove(&center_id).is_some());
    remove_from_center(&center_id);
    json!({ "wasCleared": existed })
}

fn get_all(extension_id: &str) -> serde_json::Value {
    let prefix = format!("{ID_PREFIX}{extension_id}/");
    let mut all = serde_json::Map::new();
    POSTED.with(|slot| {
        for (center_id, posted) in slot.borrow().iter() {
            let Some(notification_id) = center_id.strip_prefix(&prefix) else {
                continue;
            };
            all.insert(
                notification_id.to_owned(),
                json!({
                    "title": posted.title,
                    "message": posted.message,
                    "type": posted.type_,
                    "contextMessage": posted.context_message,
                }),
            );
        }
    });
    serde_json::Value::Object(all)
}

/// The press intake the foreign-notification handler calls: the id splits
/// back into extension and notification, and the click goes to the worker
/// through the event-wake path — the worker is near-certainly dead by the
/// time a user presses, and Chrome wakes for it. Answers whether the press
/// named a live registry entry, so the handler can tell its own from noise.
pub(super) fn press(notification: &nsh_platform_apple::notifications::ForeignNotification) -> bool {
    press_id(&notification.id)
}

/// The intake's routing logic on the bare center identifier, shared by the
/// handler entry and the harness's press injection — one path, so what the
/// harness measures is what a real press runs.
fn press_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix(ID_PREFIX) else {
        return false;
    };
    let Some((extension_id, notification_id)) = rest.split_once('/') else {
        return false;
    };
    if !POSTED.with(|slot| slot.borrow().contains_key(id)) {
        return false;
    }
    super::trace(&format!(
        "notifications: press ext={extension_id} id={notification_id}"
    ));
    super::local_ports::push_worker_event(
        extension_id,
        "notifications.onClicked",
        &json!([notification_id]),
    )
}

/// The one foreign-notification handler: set at extension-subsystem init so
/// a press that started the app still finds it. Presentation stays the
/// default — banners in front, as Chrome's do.
pub(super) struct ExtensionNotificationHandler;

impl nsh_platform_apple::notifications::ForeignNotificationHandler
    for ExtensionNotificationHandler
{
    fn pressed(&self, notification: &nsh_platform_apple::notifications::ForeignNotification) {
        press(notification);
    }
}

/// Registers the foreign handler once per process. Must run on the main
/// thread (the platform's handler registry is thread-local there).
pub(super) fn install_press_handler() {
    use std::sync::Once;
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        nsh_platform_apple::notifications::set_foreign_handler(ExtensionNotificationHandler);
    });
}

/// Extension unload/reload drops its notifications, Chrome's shape: nothing
/// outlives the extension that posted it.
pub(super) fn clear_for_extension(extension_id: &str) {
    let prefix = format!("{ID_PREFIX}{extension_id}/");
    let keys: Vec<String> = POSTED.with(|slot| {
        let mut posted = slot.borrow_mut();
        let keys: Vec<String> = posted
            .keys()
            .filter(|key| key.starts_with(&prefix))
            .cloned()
            .collect();
        for key in &keys {
            posted.remove(key);
        }
        keys
    });
    for key in keys {
        remove_from_center(&key);
    }
}

/// The harness press injection: builds the foreign-notification shape the
/// platform's handler passes and runs the same intake. Every leg of the
/// routing is the real one — the only step skipped is the center's own
/// delivery, which the platform's delegate owns.
pub(super) fn inject_test_press(center_id: &str) -> bool {
    press_id(center_id)
}

/// The center's delivered identifiers, straight from the framework — the
/// system-level ground truth a post-landing measurement needs. Answers
/// through a oneshot because the framework's query is a completion-handler
/// API; the module method awaits it off the main thread's way.
pub(super) async fn delivered_ids() -> Result<String, String> {
    use std::sync::mpsc;
    let (tx, rx) = mpsc::channel::<Vec<String>>();
    let done = RcBlock::new(move |notifications: *mut NSArray<AnyObject>| {
        let mut ids = Vec::new();
        // SAFETY: the array the framework passes, or nil.
        if let Some(notifications) = unsafe { notifications.as_ref() } {
            for notification in notifications {
                // SAFETY: documented properties of a delivered notification's
                // request.
                let request: Retained<AnyObject> = unsafe { msg_send![&*notification, request] };
                // SAFETY: as above.
                let id: Retained<NSString> = unsafe { msg_send![&*request, identifier] };
                ids.push(id.to_string());
            }
        }
        let _ = tx.send(ids);
    });
    let queried = center().map(|center| {
        // SAFETY: a documented method and its block's signature.
        unsafe {
            let () = msg_send![
                &*center,
                getDeliveredNotificationsWithCompletionHandler: &*done
            ];
        }
    });
    if queried.is_none() {
        return Ok(json!({ "ids": [], "center": false }).to_string());
    }
    match rx.recv_timeout(std::time::Duration::from_secs(5)) {
        Ok(ids) => Ok(json!({ "ids": ids, "center": true }).to_string()),
        Err(error) => Err(format!("the center did not answer: {error}")),
    }
}

/// The dispatcher's notifications branch. Every method answers synchronously:
/// Chrome's callbacks never wait for the system — the post landing is not
/// part of the contract the extension can observe.
pub(super) fn dispatch(
    extension_id: &str,
    method: &str,
    params: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    // Chrome exposes the namespace only with the `notifications` permission
    // declared; WebKit never records it, so the browser enforces the
    // manifest itself — the same shape the offscreen clipboard gate uses.
    if !super::manifest_declares_permission(extension_id, "notifications") {
        return Err("notifications requires the notifications permission".to_owned());
    }
    match method {
        "create" => Ok(create(extension_id, params)),
        // Chrome's update answers whether the notification existed; the
        // post itself is the same replacement create does.
        "update" => {
            let notification_id = params
                .get("notificationId")
                .or_else(|| params.get("id"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let center_id = format!("{ID_PREFIX}{extension_id}/{notification_id}");
            let existed = POSTED.with(|slot| slot.borrow().contains_key(&center_id));
            if existed {
                let options = params
                    .get("options")
                    .cloned()
                    .unwrap_or_else(|| params.clone());
                post(extension_id, notification_id, &options);
            }
            Ok(json!({ "updated": existed }))
        }
        "clear" => Ok(clear(extension_id, params)),
        "getAll" => Ok(get_all(extension_id)),
        // Not asked yet is granted, as in Chrome and Lilo's measured shape:
        // the first post asks macOS, and the extension cannot observe the
        // system's answer through this API.
        "getPermissionLevel" => Ok(json!({ "level": "granted" })),
        _ => Err(format!("notifications.{method} is not implemented")),
    }
}
