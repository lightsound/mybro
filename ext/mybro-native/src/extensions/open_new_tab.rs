//! Extension-requested tab creation (`chrome.tabs.create`): the WebKit
//! new-tab delegate, the one-time token correlation that ties the exact
//! created webview back to its request, and the engine pump that forwards
//! requests to the browser shell's registered listener.
//!
//! The scope is deliberately narrow, per the round-4 design review: only
//! `url` and `shouldBeActive` are honored. Index, parent tab, pinned,
//! muted, selection and reader mode are disregarded rather than pretended.
//! Every request is answered exactly once — by the token-matching tab's
//! registration, by the bounded timeout, or immediately when no shell
//! listener exists — because WebKit never sees a hung completion.

use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::task::{Poll, Waker};

use block2::{Block, RcBlock};
use dispatch2::{DispatchQueue, DispatchTime};
use nsh_core::prelude::{CallCx, Callback, JsObject};
use objc2::msg_send;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Bool};
use objc2_foundation::{NSError, NSString, NSURL};

use super::adapters::MyBroExtensionTab;
use super::random_uuid::random_uuid;

/// How long a parked completion waits for its token-matching tab to
/// register before the request fails closed. Normal creation resolves
/// within a few main-thread turns; this bound exists only so a shell-side
/// failure can never hang WebKit's completion forever.
const COMPLETION_TIMEOUT_SECONDS: i64 = 10;

/// One tab-creation request as the shell listener sees it. `token` is the
/// one-time correlation secret the shell threads into the created webview's
/// `browserCreationToken` prop; only the webview carrying it completes the
/// parked WebKit completion.
#[derive(Clone, Debug, JsObject)]
pub struct OpenNewTabRequest {
    pub token: String,
    pub url: Option<String>,
    pub active: bool,
}

/// The cross-thread request queue: the delegate produces on the main
/// thread, the engine pump consumes. Mirrors nsh's own sink/channel pattern
/// (`VecDeque` plus one waker behind a mutex), because `Callback` must only
/// be driven from the engine side.
#[derive(Default)]
struct Channel {
    requests: VecDeque<OpenNewTabRequest>,
    waker: Option<Waker>,
}

static CHANNEL: Mutex<Channel> = Mutex::new(Channel {
    requests: VecDeque::new(),
    waker: None,
});

fn channel() -> std::sync::MutexGuard<'static, Channel> {
    CHANNEL.lock().unwrap_or_else(|e| e.into_inner())
}

/// Whether the shell has registered its listener. Read on the main thread
/// in the delegate; written on the engine thread at registration. Before
/// the shell is up (or after VM teardown), requests decline immediately
/// instead of parking completions that can never resolve.
static LISTENER_PRESENT: AtomicBool = AtomicBool::new(false);

/// A parked WebKit completion keyed by its one-time token. Everything in
/// the table below is main-thread confined: the delegate parks, registration
/// or the timeout consumes, and the block never crosses a thread boundary.
struct Parked {
    completion: RcBlock<dyn Fn(*mut AnyObject, *mut AnyObject)>,
}

thread_local! {
    static PARKED: RefCell<HashMap<String, Parked>> = RefCell::new(HashMap::new());
}

// The engine-thread listener slot. `Callback` is `Rc` inside and therefore
// confined to the engine thread, exactly like nsh's own listener tables;
// the pump and the registration method both run there.
thread_local! {
    static LISTENER: RefCell<Option<Callback<OpenNewTabRequest>>> = const { RefCell::new(None) };
    static PUMP_STARTED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// The delegate entry point: an extension context asked for a new tab.
/// Runs on the main thread; never touches the engine side directly beyond
/// the sendable request queue.
pub(super) fn open_new_tab(
    configuration: &AnyObject,
    context: &AnyObject,
    completion: &Block<dyn Fn(*mut AnyObject, *mut AnyObject)>,
) {
    let url: Option<Retained<NSURL>> = unsafe {
        // SAFETY: `configuration` is a live WKWebExtensionTabConfiguration
        // vended by WebKit for the delegate call; `url` is its documented
        // nullable NSURL property.
        msg_send![configuration, url]
    };
    let url = url.and_then(|url| {
        let absolute: Option<Retained<NSString>> = unsafe {
            // SAFETY: `url` is a live NSURL and `absoluteString` its
            // documented non-null NSString property.
            msg_send![&*url, absoluteString]
        };
        absolute.map(|s| s.to_string())
    });
    let active: Bool = unsafe {
        // SAFETY: `shouldBeActive` is the documented BOOL property of the
        // same live configuration object.
        msg_send![configuration, shouldBeActive]
    };
    let extension_id: Option<Retained<NSString>> = unsafe {
        // SAFETY: `context` is a live WKWebExtensionContext and
        // uniqueIdentifier its documented NSString property.
        msg_send![context, uniqueIdentifier]
    };
    let extension_id = extension_id
        .map(|id| id.to_string())
        .unwrap_or_else(|| "unknown".to_owned());

    if !LISTENER_PRESENT.load(Ordering::Acquire) {
        // No shell listener can ever answer this request (startup race or
        // VM teardown): decline immediately with the documented nil shape
        // rather than parking a completion only the timeout would close.
        completion.call((std::ptr::null_mut(), std::ptr::null_mut()));
        return;
    }

    let token = match random_uuid() {
        Ok(token) => token,
        Err(_) => {
            let error = open_new_tab_error();
            completion.call((
                std::ptr::null_mut(),
                &*error as *const NSError as *mut AnyObject,
            ));
            return;
        }
    };

    let parked = completion.copy();
    PARKED.with(|slot| {
        slot.borrow_mut()
            .insert(token.clone(), Parked { completion: parked });
    });

    let request = OpenNewTabRequest {
        token: token.clone(),
        url,
        active: active.as_bool(),
    };
    super::native_channel::trace(&format!(
        "open_new_tab parked token={token} extension={extension_id}"
    ));
    super::native_channel::log_measurement(serde_json::json!({
        "kind": "open-new-tab",
        "phase": "parked",
        "extensionId": extension_id,
        "active": request.active,
        "url": request.url,
    }));
    let waker = {
        let mut channel = channel();
        channel.requests.push_back(request);
        channel.waker.take()
    };
    if let Some(waker) = waker {
        waker.wake();
    }
    arm_timeout(token);
}

/// The timeout backstop: if the token is still parked when the deadline
/// fires, the shell never produced the webview (no window, an incognito
/// placement WebKit can never see, a shell error) and the request fails
/// closed with an error rather than hanging WebKit's completion.
fn arm_timeout(token: String) {
    let when = DispatchTime::NOW.time(COMPLETION_TIMEOUT_SECONDS * 1_000_000_000);
    let _ = DispatchQueue::main().after(when, move || {
        let parked = PARKED.with(|slot| slot.borrow_mut().remove(&token));
        let Some(parked) = parked else { return };
        super::native_channel::trace(&format!("open_new_tab timeout token={token}"));
        super::native_channel::log_measurement(serde_json::json!({
            "kind": "open-new-tab",
            "phase": "timeout",
        }));
        let error = open_new_tab_error();
        parked.completion.call((
            std::ptr::null_mut(),
            &*error as *const NSError as *mut AnyObject,
        ));
    });
}

/// The registration-time completion: `register_tab` produced the adapter
/// for a webview carrying `token`. Consumes the token exactly once; a
/// second registration with the same token (or a user-created tab carrying
/// no token) cannot complete anything. Runs on the main thread.
pub(crate) fn complete_registration(token: &str, tab: &Retained<MyBroExtensionTab>) {
    let parked = PARKED.with(|slot| slot.borrow_mut().remove(token));
    let Some(parked) = parked else { return };
    super::native_channel::trace(&format!("open_new_tab completed token={token}"));
    super::native_channel::log_measurement(serde_json::json!({
        "kind": "open-new-tab",
        "phase": "completed",
    }));
    let tab_ptr = Retained::as_ptr(tab) as *mut AnyObject;
    parked.completion.call((tab_ptr, std::ptr::null_mut()));
}

fn open_new_tab_error() -> Retained<NSError> {
    // SAFETY: documented public NSError construction; the domain is a static
    // string and NSError copies it.
    NSError::new(1, &NSString::from_str("MyBroWebExtensionOpenNewTabFailed"))
}

/// The engine-side pump: waits for queued requests and posts each to the
/// registered shell listener. The listener is fire-and-forget by design —
/// the completion it leads to is the token-matching tab registration, not
/// the listener's return, so a shell that fails silently still fails closed
/// through the timeout.
async fn pump() {
    loop {
        let request = std::future::poll_fn(|cx| {
            let mut channel = channel();
            if let Some(request) = channel.requests.pop_front() {
                return Poll::Ready(request);
            }
            channel.waker = Some(cx.waker().clone());
            Poll::Pending
        })
        .await;
        LISTENER.with(|slot| {
            if let Some(listener) = &*slot.borrow() {
                listener.post(request);
            }
        });
    }
}

/// Registers the shell's tab-creation listener, replacing any previous one,
/// and starts the request pump once per engine. Called from the module
/// method; runs on the engine thread.
pub(crate) fn register_listener(listener: Callback<OpenNewTabRequest>, cx: &CallCx<'_>) {
    LISTENER.with(|slot| {
        *slot.borrow_mut() = Some(listener);
    });
    LISTENER_PRESENT.store(true, Ordering::Release);
    PUMP_STARTED.with(|started| {
        if started.replace(true) {
            return;
        }
        cx.start(pump());
    });
}
