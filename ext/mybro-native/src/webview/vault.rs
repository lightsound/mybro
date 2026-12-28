//! Per-webview password-vault capture, save/update/never-save and user-invoked
//! exact-origin fill flow.
//!
//! The trust boundary is deliberately narrow: a page may forge the whole JSON
//! body, so only the fact that a bounded username/password pair arrived is
//! page-controlled. WebKit's frameInfo/URL supplies the origin, the main-frame
//! bit is mandatory for capture, fill is invoked without page input, and all
//! secrets stop here apart from the final exact-origin fill payload. They are
//! never emitted as component events or forwarded to TypeScript.

use std::{
    borrow::Cow,
    cell::{Cell, RefCell},
    rc::Rc,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicPtr, Ordering},
    },
    time::{Duration, Instant},
};

use block2::RcBlock;
use dispatch2::{DispatchQueue, DispatchTime, MainThreadBound};
use nsh_core::JsonValue;
use nsh_platform_macos::ComponentContext;
use objc2::{
    MainThreadMarker, MainThreadOnly as _, Message as _, msg_send, rc::Retained, rc::Weak,
    runtime::AnyObject, runtime::Bool,
};
use objc2_app_kit::{
    NSAlert, NSAlertFirstButtonReturn, NSAlertSecondButtonReturn, NSModalResponse, NSPopUpButton,
};
use objc2_foundation::{NSError, NSPoint, NSRect, NSSize, NSString};
use objc2_local_authentication::{LAContext, LAPolicy};
use serde::{Deserialize, Serialize};
use serde_json::json;
use zeroize::Zeroizing;

use crate::vault::{
    self, KeychainError, RateLimiter, VaultOrigin, origin_from_security_origin, origin_from_url,
    pending_expired, valid_capture_fields,
};

use super::dialogs;
use super::webkit_types::{
    WKFrameInfoExt as _, WKScriptMessage, WKScriptMessageExt as _, WKSecurityOriginExt,
};

const MESSAGE_TYPE: &str = "mybro:vaultSubmit";
const VAULT_MESSAGE_PREFIX: &str = "mybro:vault";
const MAX_VAULT_MESSAGE_BYTES: usize = 10_000;
const MESSAGE_RATE_LIMIT: usize = 12;
const MESSAGE_RATE_WINDOW: Duration = Duration::from_secs(10);
const PROMPT_DELAY: Duration = Duration::from_millis(900);

#[derive(Clone, Copy, PartialEq, Eq)]
enum PendingStage {
    Lookup,
    Ready,
    Prompting,
}

struct PendingCapture {
    id: u64,
    origin: VaultOrigin,
    username: String,
    password: Zeroizing<String>,
    created: Instant,
    stage: PendingStage,
    update: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum FillStage {
    Lookup,
    Confirming,
    Authenticating,
    Retrieving,
}

/// One user-invoked fill flow. Usernames are metadata needed for the picker
/// and exact keychain identity; no password or password-derived value is part
/// of this state.
struct FillFlow {
    id: u64,
    origin: VaultOrigin,
    accounts: Vec<String>,
    selected: Option<usize>,
    stage: FillStage,
    owner_auth_context: Option<Retained<LAContext>>,
}

struct VaultInner {
    cx: ComponentContext,
    incognito: Cell<bool>,
    shutdown: Cell<bool>,
    web: RefCell<Option<Weak<AnyObject>>>,
    pending: RefCell<Option<PendingCapture>>,
    prompt_alert: RefCell<Option<Retained<NSAlert>>>,
    fill: RefCell<Option<FillFlow>>,
    fill_alert: RefCell<Option<Retained<NSAlert>>>,
    /// Public-delegate-tracked committed main-frame origin. `WKWebView`'s `URL`
    /// property alone includes provisional navigations, so fill never derives
    /// identity directly from that property outside a didCommit callback.
    committed_origin: RefCell<Option<VaultOrigin>>,
    sequence: Cell<u64>,
    messages: RefCell<RateLimiter>,
}

/// One component instance's vault service. The object itself is cheap to
/// clone for delegate callbacks; all state is component-local except the
/// process-wide non-secret never-save list and the keychain.
#[derive(Clone)]
pub(super) struct Vault {
    inner: Rc<VaultInner>,
}

impl Vault {
    pub(super) fn new(cx: ComponentContext) -> Self {
        Self {
            inner: Rc::new(VaultInner {
                cx,
                incognito: Cell::new(false),
                shutdown: Cell::new(false),
                web: RefCell::new(None),
                pending: RefCell::new(None),
                prompt_alert: RefCell::new(None),
                fill: RefCell::new(None),
                fill_alert: RefCell::new(None),
                committed_origin: RefCell::new(None),
                sequence: Cell::new(0),
                messages: RefCell::new(RateLimiter::new(MESSAGE_RATE_LIMIT, MESSAGE_RATE_WINDOW)),
            }),
        }
    }

    pub(super) fn set_incognito(&self, incognito: bool) {
        self.inner.incognito.set(incognito);
        if incognito {
            self.clear_pending();
            self.clear_fill();
        }
    }

    /// Handles a page bridge body. The return value is true for every vault
    /// namespaced message, including malformed ones: vault input is consumed
    /// at the native boundary and is never forwarded as a generic message.
    pub(super) fn handle_script_message(
        &self,
        web: &AnyObject,
        message: &WKScriptMessage,
        data: &str,
    ) -> bool {
        // Incognito is inert at the boundary. Namespace recognition still has
        // to decode JSON string escapes (for example, a page can encode the
        // colon in the type), so parse here too; the boundary is that the pair
        // is consumed/destroyed locally and can never become a prompt or a
        // generic TypeScript message.
        let (username, password) = match parse_vault_message(data) {
            VaultMessage::Foreign => return false,
            VaultMessage::Consumed => return true,
            VaultMessage::Capture { username, password } => (username, Zeroizing::new(password)),
        };
        if self.inner.shutdown.get() || self.inner.incognito.get() {
            // Returning drops the pair here, zeroizing the password.
            return true;
        }
        if !self.inner.messages.borrow_mut().admit_at(Instant::now()) {
            return true;
        }
        if password.is_empty() {
            return true;
        }
        if !valid_capture_fields(&username, &password) || !main_frame_message(message) {
            return true;
        }
        let Ok(origin) = message_security_origin(message) else {
            return true;
        };
        if never_save_contains(&origin) {
            return true;
        }

        *self.inner.web.borrow_mut() = Some(Weak::from(web));
        // A newer capture supersedes an older pending credential. Clearing
        // first also closes a visible prompt through its real Not Now button;
        // that completion finds no matching pending id and cannot save anything.
        self.clear_pending();
        let id = self.inner.sequence.get() + 1;
        self.inner.sequence.set(id);
        let capture = PendingCapture {
            id,
            origin: origin.clone(),
            username: username.clone(),
            password,
            created: Instant::now(),
            stage: PendingStage::Lookup,
            update: false,
        };
        *self.inner.pending.borrow_mut() = Some(capture);
        let lookup = LookupJob {
            id,
            origin,
            username,
        };
        lookup.start(&self.inner);
        true
    }

    /// Main-frame navigations away from the pending capture's exact origin
    /// destroy it. Downloads and cancelled/new-window actions never reach this
    /// hook because they did not navigate the document away.
    pub(super) fn note_navigation_target(&self, url: &str) {
        let target = origin_from_url(url);
        let away = {
            let pending = self.inner.pending.borrow();
            pending.as_ref().is_some_and(|pending| match &target {
                Ok(origin) => origin != &pending.origin,
                Err(_) => true,
            })
        };
        if away {
            self.clear_pending();
        }
        // A fill consent belongs to the exact origin shown in native chrome.
        // Navigation to any other identity invalidates the flow before the
        // owner prompt or keychain read can complete into the wrong document.
        let fill_away = {
            let fill = self.inner.fill.borrow();
            fill.as_ref().is_some_and(|fill| match &target {
                Ok(origin) => origin != &fill.origin,
                Err(_) => true,
            })
        };
        if fill_away {
            self.clear_fill();
        }
    }

    /// Records the exact origin only when WebKit's public navigation delegate
    /// reports a committed main-frame document. The callback still runs the
    /// navigation-away check because a redirect can commit a different origin
    /// than the action that started it.
    pub(super) fn note_committed_url(&self, url: &str) {
        *self.inner.committed_origin.borrow_mut() = origin_from_url(url).ok();
        self.note_navigation_target(url);
    }

    pub(super) fn process_terminated(&self) {
        *self.inner.committed_origin.borrow_mut() = None;
        self.clear_pending();
        self.clear_fill();
    }

    /// Browser-generated HTML (notably an error page) has no vault-capable
    /// committed web origin. Treat its load as navigation away even when
    /// WebKit gives that replacement document no ordinary web commit.
    pub(super) fn note_html_load(&self) {
        *self.inner.committed_origin.borrow_mut() = None;
        self.clear_pending();
        self.clear_fill();
    }

    pub(super) fn shutdown(&self) {
        self.inner.shutdown.set(true);
        self.clear_pending();
        self.clear_fill();
    }

    /// Answers a currently visible prompt through its real AppKit button. The
    /// command carries a choice and prompt id only, never a credential.
    pub(super) fn answer_save_response(&self, id: u64, choice: &str) -> bool {
        let index = match choice {
            "accept" => 0usize,
            "never" => 1,
            "notNow" => 2,
            _ => return false,
        };
        let valid =
            self.inner.pending.borrow().as_ref().is_some_and(|pending| {
                pending.id == id && pending.stage == PendingStage::Prompting
            });
        if !valid {
            return false;
        }
        let Some(alert) = self.inner.prompt_alert.borrow().clone() else {
            return false;
        };
        click_alert_button(&alert, index)
    }

    /// Starts user-invoked fill for the webview's tracked committed origin.
    /// The command carries no arguments at all: exact origin truth is native
    /// WebKit delegate state, never anything TypeScript or the page supplies.
    pub(super) fn fill(&self, web: &AnyObject) {
        if self.inner.shutdown.get() || self.inner.incognito.get() {
            return;
        }
        if self.inner.fill.borrow().is_some() {
            emit_fill_failed(&self.inner, None, "busy");
            return;
        }
        let Some(origin) = self.inner.committed_origin.borrow().clone() else {
            emit_fill_no_match(&self.inner, None, "unsupported-origin");
            return;
        };
        *self.inner.web.borrow_mut() = Some(Weak::from(web));
        let id = self.inner.sequence.get() + 1;
        self.inner.sequence.set(id);
        *self.inner.fill.borrow_mut() = Some(FillFlow {
            id,
            origin: origin.clone(),
            accounts: Vec::new(),
            selected: None,
            stage: FillStage::Lookup,
            owner_auth_context: None,
        });
        FillLookupJob { id, origin }.start(&self.inner);
    }

    /// Answers the native fill picker through its real AppKit buttons. Like
    /// the save-prompt answer command, this exists so the real-machine harness
    /// can drive browser-owned chrome; it carries no credential material.
    pub(super) fn answer_fill_response(&self, id: u64, choice: &str) -> bool {
        let index = match choice {
            "fill" => 0usize,
            "cancel" => 1,
            _ => return false,
        };
        let valid = self
            .inner
            .fill
            .borrow()
            .as_ref()
            .is_some_and(|fill| fill.id == id && fill.stage == FillStage::Confirming);
        if !valid {
            return false;
        }
        let Some(alert) = self.inner.fill_alert.borrow().clone() else {
            return false;
        };
        click_alert_button(&alert, index)
    }

    /// Emits an attributes-only exact-origin status event: counts, booleans
    /// and origin metadata only. The scan runs off the main thread.
    pub(super) fn status(&self, args: &JsonValue) {
        let Some(origin) = command_origin(args) else {
            emit_error(&self.inner.cx, "invalid-origin", None);
            return;
        };
        let never_save = never_save_contains(&origin);
        let pending = self
            .inner
            .pending
            .borrow()
            .as_ref()
            .is_some_and(|pending| pending.origin == origin);
        let event_origin = origin.canonical().to_owned();
        run_keychain_job(
            &self.inner,
            move || vault::keychain_count_for_origin(&origin),
            move |inner, result| match result {
                Ok(count) => inner.cx.emit(
                    "vaultState",
                    json!({
                        "action": "status",
                        "origin": event_origin,
                        "count": count,
                        "neverSave": never_save,
                        "pending": pending,
                    }),
                ),
                Err(error) => emit_error(&inner.cx, "keychain-status", Some(error)),
            },
        );
    }

    /// Resets one exact origin only: removes its non-secret never-save entry
    /// and deletes the vault items whose attributes exactly match that origin.
    /// There is intentionally no unscoped vault wipe command.
    pub(super) fn reset_origin(&self, args: &JsonValue) {
        let Some(origin) = command_origin(args) else {
            emit_error(&self.inner.cx, "invalid-origin", None);
            return;
        };
        if self
            .inner
            .pending
            .borrow()
            .as_ref()
            .is_some_and(|pending| pending.origin == origin)
        {
            self.clear_pending();
        }
        if let Err(error) = forget_never_save(&origin) {
            log::warn!("mybro/webview: never-save metadata removal failed: {error}");
            emit_error(&self.inner.cx, "never-save-store", None);
        }
        let event_origin = origin.canonical().to_owned();
        run_keychain_job(
            &self.inner,
            move || {
                let accounts = vault::keychain_accounts_for_origin(&origin)?;
                let mut deleted = 0usize;
                for account in accounts {
                    if vault::keychain_delete_password(&origin, &account)? {
                        deleted += 1;
                    }
                }
                Ok(deleted)
            },
            move |inner, result: Result<usize, KeychainError>| match result {
                Ok(count) => inner.cx.emit(
                    "vaultState",
                    json!({
                        "action": "reset",
                        "origin": event_origin,
                        "count": count,
                    }),
                ),
                Err(error) => emit_error(&inner.cx, "keychain-reset", Some(error)),
            },
        );
    }

    fn clear_pending(&self) {
        // Drop the secret first, then close any visible prompt through its
        // real Not Now button. Because the pending id is already gone, that
        // completion can never turn into a save/update/never decision.
        *self.inner.pending.borrow_mut() = None;
        self.dismiss_visible_prompt();
    }

    fn clear_fill(&self) {
        clear_fill_flow(&self.inner);
    }

    fn dismiss_visible_prompt(&self) {
        let alert = self.inner.prompt_alert.borrow().clone();
        if let Some(alert) = alert {
            let _ = click_alert_button(&alert, 2);
        }
    }
}

static OWNER_AUTH_BUSY: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Copy)]
enum OwnerAuthOutcome {
    Success,
    Failed(Option<i64>),
}

struct FillLookupJob {
    id: u64,
    origin: VaultOrigin,
}

struct FillLookupResult {
    id: u64,
    accounts: Result<Vec<String>, KeychainError>,
}

impl FillLookupJob {
    fn start(self, inner: &Rc<VaultInner>) {
        run_keychain_job(
            inner,
            move || {
                let accounts = vault::keychain_scan_metadata().map(|items| {
                    let mut accounts = Vec::new();
                    for item in items
                        .iter()
                        .filter(|item| item.matches_origin(&self.origin))
                    {
                        if !accounts.contains(&item.account) {
                            accounts.push(item.account.clone());
                        }
                    }
                    accounts
                });
                FillLookupResult {
                    id: self.id,
                    accounts,
                }
            },
            complete_fill_lookup,
        );
    }
}

struct FillRetrievalJob {
    id: u64,
    origin: VaultOrigin,
    username: String,
}

struct FillRetrievalResult {
    id: u64,
    secret: Result<Option<Zeroizing<Vec<u8>>>, KeychainError>,
}

impl FillRetrievalJob {
    fn start(self, inner: &Rc<VaultInner>) {
        run_keychain_job(
            inner,
            move || {
                let secret = vault::keychain_read_password(&self.origin, &self.username);
                FillRetrievalResult {
                    id: self.id,
                    secret,
                }
            },
            complete_fill_retrieval,
        );
    }
}

fn fill_flow_matches(inner: &Rc<VaultInner>, id: u64, stage: FillStage) -> bool {
    inner
        .fill
        .borrow()
        .as_ref()
        .is_some_and(|fill| fill.id == id && fill.stage == stage)
}

fn take_fill_flow(inner: &Rc<VaultInner>, id: u64, stage: FillStage) -> Option<FillFlow> {
    let mut slot = inner.fill.borrow_mut();
    match slot.as_ref() {
        Some(fill) if fill.id == id && fill.stage == stage => slot.take(),
        _ => None,
    }
}

fn fill_web(inner: &Rc<VaultInner>) -> Option<Retained<AnyObject>> {
    inner.web.borrow().as_ref().and_then(Weak::load)
}

fn committed_fill_origin(inner: &Rc<VaultInner>) -> Option<VaultOrigin> {
    inner.committed_origin.borrow().clone()
}

fn fill_origin_current(inner: &Rc<VaultInner>, origin: &VaultOrigin) -> bool {
    committed_fill_origin(inner).as_ref() == Some(origin)
}

fn clear_fill_flow(inner: &Rc<VaultInner>) {
    // Taking the flow first makes teardown/navigation cancellation inert: a
    // late sheet or owner-auth completion can never turn into a keychain read.
    let flow = inner.fill.borrow_mut().take();
    if let Some(context) = flow.and_then(|flow| flow.owner_auth_context) {
        // SAFETY: `context` is the live LAContext the flow owned until the
        // take above. Cancellation/navigation tears down browser-owned
        // authentication UI with the flow, and invalidating an already
        // finished context is a documented no-op.
        unsafe { context.invalidate() };
    }
    let alert = inner.fill_alert.borrow().clone();
    if let Some(alert) = alert {
        let _ = click_alert_button(&alert, 1);
    }
}

fn fill_display_username(username: &str) -> String {
    let display = display_username(username);
    if display.is_empty() {
        "(no username)".to_owned()
    } else {
        display
    }
}

fn emit_fill_no_match(inner: &Rc<VaultInner>, origin: Option<&VaultOrigin>, reason: &str) {
    inner.cx.emit(
        "vaultState",
        json!({
            "action": "fillNoMatch",
            "origin": origin.map_or_default(VaultOrigin::canonical),
            "reason": reason,
        }),
    );
}

fn emit_fill_failed(inner: &Rc<VaultInner>, origin: Option<&VaultOrigin>, reason: &str) {
    inner.cx.emit(
        "vaultState",
        json!({
            "action": "fillFailed",
            "origin": origin.map_or_default(VaultOrigin::canonical),
            "reason": reason,
        }),
    );
}

fn emit_fill_cancelled(inner: &Rc<VaultInner>, origin: Option<&VaultOrigin>, reason: &str) {
    inner.cx.emit(
        "vaultState",
        json!({
            "action": "fillCancelled",
            "origin": origin.map_or_default(VaultOrigin::canonical),
            "reason": reason,
        }),
    );
}

fn complete_fill_lookup(inner: &Rc<VaultInner>, result: FillLookupResult) {
    if inner.shutdown.get() || inner.incognito.get() {
        return;
    }
    if !fill_flow_matches(inner, result.id, FillStage::Lookup) {
        return;
    }
    let origin = {
        let fill = inner.fill.borrow();
        fill.as_ref().map(|fill| fill.origin.clone())
    };
    let Some(origin) = origin else {
        return;
    };
    if !fill_origin_current(inner, &origin) {
        clear_fill_flow(inner);
        emit_fill_failed(inner, Some(&origin), "origin-changed");
        return;
    }
    let accounts = match result.accounts {
        Ok(accounts) => accounts,
        Err(error) => {
            clear_fill_flow(inner);
            emit_error(&inner.cx, "keychain-scan", Some(error));
            return;
        }
    };
    if accounts.is_empty() {
        clear_fill_flow(inner);
        emit_fill_no_match(inner, Some(&origin), "no-credentials");
        return;
    }
    {
        let mut slot = inner.fill.borrow_mut();
        let Some(fill) = slot.as_mut() else {
            return;
        };
        if fill.id != result.id {
            return;
        }
        fill.accounts = accounts;
        fill.stage = FillStage::Confirming
    };
    present_fill_confirmation(inner, result.id);
}

fn present_fill_confirmation(inner: &Rc<VaultInner>, id: u64) {
    let (origin, accounts) = {
        let fill = inner.fill.borrow();
        let Some(fill) = fill.as_ref() else {
            return;
        };
        if fill.id != id || fill.stage != FillStage::Confirming {
            return;
        }
        (fill.origin.clone(), fill.accounts.clone())
    };
    if inner.shutdown.get() || inner.incognito.get() {
        return;
    }
    if !fill_origin_current(inner, &origin) {
        clear_fill_flow(inner);
        emit_fill_failed(inner, Some(&origin), "origin-changed");
        return;
    }
    let Some(web) = fill_web(inner) else {
        clear_fill_flow(inner);
        emit_fill_failed(inner, Some(&origin), "webview-unavailable");
        return;
    };
    let display_accounts = accounts
        .iter()
        .map(|username| fill_display_username(username))
        .collect::<Vec<_>>();
    let mtm = MainThreadMarker::new().expect("fill confirmation runs on the main thread");
    let alert = NSAlert::new(mtm);
    alert.setMessageText(&NSString::from_str("Fill password?"));
    let informative = if display_accounts.len() == 1 {
        format!(
            "Fill the password for “{}” on {}?",
            display_accounts[0],
            origin.canonical()
        )
    } else {
        let shown = display_accounts
            .iter()
            .take(5)
            .map(|username| format!("• {username}"))
            .collect::<Vec<_>>()
            .join("\n");
        let hidden = display_accounts.len().saturating_sub(5);
        let more = if hidden == 0 {
            String::new()
        } else {
            format!("\n• …and {hidden} more")
        };
        format!(
            "Choose which login to fill on exactly {}.\n\n{shown}{more}",
            origin.canonical()
        )
    };
    alert.setInformativeText(&NSString::from_str(&informative));
    alert.addButtonWithTitle(&NSString::from_str("Fill"));
    alert.addButtonWithTitle(&NSString::from_str("Cancel"));
    let popup = if display_accounts.len() > 1 {
        let popup = NSPopUpButton::initWithFrame_pullsDown(
            NSPopUpButton::alloc(mtm),
            NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(300.0, 26.0)),
            false,
        );
        for username in &display_accounts {
            popup.addItemWithTitle(&NSString::from_str(username));
        }
        alert.setAccessoryView(Some(&popup));
        Some(popup)
    } else {
        None
    };
    *inner.fill_alert.borrow_mut() = Some(alert.clone());
    inner.cx.emit(
        "vaultFillPrompt",
        json!({
            "id": id,
            "origin": origin.canonical(),
            "usernames": display_accounts,
        }),
    );
    let completion_inner = Rc::clone(inner);
    dialogs::present_without_test_dismissal(&alert, &web, move |response| {
        let selected = popup
            .as_ref()
            .and_then(|popup| usize::try_from(popup.indexOfSelectedItem()).ok());
        fill_prompt_answered(&completion_inner, id, response, selected);
    });
}

fn fill_prompt_answered(
    inner: &Rc<VaultInner>,
    id: u64,
    response: NSModalResponse,
    selected: Option<usize>,
) {
    *inner.fill_alert.borrow_mut() = None;
    if response != NSAlertFirstButtonReturn {
        if let Some(fill) = take_fill_flow(inner, id, FillStage::Confirming) {
            emit_fill_cancelled(inner, Some(&fill.origin), "picker");
        }
        return;
    }
    let selected_fill = {
        let mut slot = inner.fill.borrow_mut();
        let Some(fill) = slot.as_mut() else {
            return;
        };
        if fill.id != id || fill.stage != FillStage::Confirming {
            return;
        }
        let index = selected.unwrap_or(0);
        let Some(username) = fill.accounts.get(index).cloned() else {
            return;
        };
        fill.selected = Some(index);
        fill.stage = FillStage::Authenticating;
        (fill.origin.clone(), username)
    };
    let (origin, username) = selected_fill;
    if inner.shutdown.get() || inner.incognito.get() {
        return;
    }
    if !fill_origin_current(inner, &origin) {
        clear_fill_flow(inner);
        emit_fill_failed(inner, Some(&origin), "origin-changed");
        return;
    }
    start_owner_auth(inner, id, origin, username);
}

/// Test-only acceptance is deliberately narrow: it exists only in debug
/// builds, only when the harness wrapper explicitly exports this variable as
/// `1`, and only after the real public `LAContext.canEvaluatePolicy` preflight
/// has succeeded. Release builds always use `evaluatePolicy` itself.
#[cfg(debug_assertions)]
fn owner_auth_test_accept() -> bool {
    std::env::var("MYBRO_VAULT_TEST_OWNER_AUTH_ACCEPT")
        .ok()
        .as_deref()
        == Some("1")
}

#[cfg(not(debug_assertions))]
fn owner_auth_test_accept() -> bool {
    false
}

fn start_owner_auth(inner: &Rc<VaultInner>, id: u64, origin: VaultOrigin, username: String) {
    // SAFETY: allocates and initializes a fresh LAContext.
    let context = unsafe { LAContext::new() };
    // SAFETY: `context` is live and the policy is a documented LAPolicy.
    if unsafe { context.canEvaluatePolicy_error(LAPolicy::DeviceOwnerAuthentication) }.is_err() {
        clear_fill_flow(inner);
        emit_fill_failed(inner, Some(&origin), "owner-auth-unavailable");
        return;
    }
    let test_accept = owner_auth_test_accept();
    if OWNER_AUTH_BUSY
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        clear_fill_flow(inner);
        emit_fill_failed(inner, Some(&origin), "owner-auth-busy");
        return;
    }
    inner.cx.emit(
        "vaultState",
        json!({
            "action": "fillAuthStart",
            "origin": origin.canonical(),
            "testDouble": test_accept,
        }),
    );
    if test_accept {
        let mtm = MainThreadMarker::new().expect("test owner-auth scheduling runs on main");
        let completion_inner = MainThreadBound::new(Rc::clone(inner), mtm);
        let when = DispatchTime::NOW.time(60_000_000);
        let error_origin = origin.clone();
        if let Err(error) = DispatchQueue::main().after(when, move || {
            OWNER_AUTH_BUSY.store(false, Ordering::SeqCst);
            let mtm = MainThreadMarker::new().expect("main queue");
            let completion_inner = completion_inner.into_inner(mtm);
            owner_auth_finished(
                &completion_inner,
                id,
                OwnerAuthOutcome::Success,
                origin,
                username,
            );
        }) {
            OWNER_AUTH_BUSY.store(false, Ordering::SeqCst);
            clear_fill_flow(inner);
            emit_fill_failed(inner, Some(&error_origin), "owner-auth-unavailable");
            log::warn!(
                "mybro/webview: owner-auth test completion could not be scheduled: {error:?}"
            );
        }
        return;
    }
    evaluate_real_owner_auth(inner, id, &origin, username, &context);
}

/// Owns the single raw strong `LAContext` reference an asynchronous
/// evaluatePolicy reply requires: `LocalAuthentication` needs the context
/// strongly referenced for the whole evaluation. The owner gives the reply
/// block exactly one reclamation even if a malformed host invoked it twice.
struct OwnerAuthKeepAlive {
    context: AtomicPtr<LAContext>,
}

impl OwnerAuthKeepAlive {
    fn new(context: Retained<LAContext>) -> Self {
        Self {
            context: AtomicPtr::new(Retained::into_raw(context)),
        }
    }

    /// Reclaims the owned strong reference at most once; a second or
    /// malformed duplicate reply sees the null left by the first swap.
    fn finish(&self) {
        let context = self.context.swap(std::ptr::null_mut(), Ordering::SeqCst);
        if !context.is_null()
            // SAFETY: the pointer came from one Retained::into_raw above, the
            // atomic swap leaves only this call as reclaimer, and null means
            // the reference was already reclaimed.
            && let Some(context) = unsafe { Retained::from_raw(context) }
        {
            drop(context);
        }
    }
}

fn evaluate_real_owner_auth(
    inner: &Rc<VaultInner>,
    id: u64,
    origin: &VaultOrigin,
    username: String,
    context: &LAContext,
) {
    {
        let mut slot = inner.fill.borrow_mut();
        let valid = slot
            .as_ref()
            .is_some_and(|fill| fill.id == id && fill.stage == FillStage::Authenticating);
        if !valid {
            OWNER_AUTH_BUSY.store(false, Ordering::SeqCst);
            return;
        }
        if let Some(fill) = slot.as_mut() {
            fill.owner_auth_context = Some(context.retain());
        }
    }
    let keep_alive = OwnerAuthKeepAlive::new(context.retain());
    let mtm = MainThreadMarker::new().expect("owner authentication starts on the main thread");
    let inner_bound = Arc::new(MainThreadBound::new(Rc::clone(inner), mtm));
    let reply_origin = origin.clone();
    let reply_username = username;
    let reply = RcBlock::new(move |success: Bool, error: *mut NSError| {
        let outcome = if success.as_bool() {
            OwnerAuthOutcome::Success
        } else {
            // SAFETY: LocalAuthentication lends the error object for this
            // callback. Only its numeric error code crosses to the main queue.
            let code = unsafe { error.as_ref() }.map(|error| error.code() as i64);
            OwnerAuthOutcome::Failed(code)
        };
        OWNER_AUTH_BUSY.store(false, Ordering::SeqCst);
        // The framework requires the context to stay strongly referenced for
        // the whole evaluation. The keep-alive reclaims that one strong
        // reference even if a malformed host ever invoked the reply twice.
        keep_alive.finish();
        let inner_bound = Arc::clone(&inner_bound);
        let outcome_origin = reply_origin.clone();
        let outcome_username = reply_username.clone();
        DispatchQueue::main().exec_async(move || {
            let mtm = MainThreadMarker::new().expect("main queue");
            let inner = Rc::clone(inner_bound.get(mtm));
            owner_auth_finished(&inner, id, outcome, outcome_origin, outcome_username);
        });
    });
    let reason = NSString::from_str(&format!("fill a password for {}", origin.canonical()));
    // SAFETY: the keep-alive owns the strong context reference required for
    // the whole evaluation, the reason is non-empty, and every capture in the
    // reply is Send (the component state is behind MainThreadBound).
    unsafe {
        context.evaluatePolicy_localizedReason_reply(
            LAPolicy::DeviceOwnerAuthentication,
            &reason,
            &reply,
        );
    }
}

fn owner_auth_finished(
    inner: &Rc<VaultInner>,
    id: u64,
    outcome: OwnerAuthOutcome,
    origin: VaultOrigin,
    username: String,
) {
    if inner.shutdown.get() || inner.incognito.get() {
        return;
    }
    if !fill_flow_matches(inner, id, FillStage::Authenticating) {
        return;
    }
    if !fill_origin_current(inner, &origin) {
        clear_fill_flow(inner);
        emit_fill_failed(inner, Some(&origin), "origin-changed");
        return;
    }
    match outcome {
        OwnerAuthOutcome::Success => {
            {
                let mut slot = inner.fill.borrow_mut();
                let Some(fill) = slot.as_mut() else {
                    return;
                };
                if fill.id != id || fill.stage != FillStage::Authenticating {
                    return;
                }
                fill.stage = FillStage::Retrieving;
                fill.owner_auth_context = None
            };
            FillRetrievalJob {
                id,
                origin,
                username,
            }
            .start(inner);
        }
        OwnerAuthOutcome::Failed(code) => {
            clear_fill_flow(inner);
            if code == Some(-2) {
                emit_fill_cancelled(inner, Some(&origin), "owner-auth");
            } else {
                emit_fill_failed(inner, Some(&origin), "owner-auth-failed");
            }
        }
    }
}

fn complete_fill_retrieval(inner: &Rc<VaultInner>, result: FillRetrievalResult) {
    if inner.shutdown.get() || inner.incognito.get() {
        return;
    }
    if !fill_flow_matches(inner, result.id, FillStage::Retrieving) {
        return;
    }
    let Some(fill) = take_fill_flow(inner, result.id, FillStage::Retrieving) else {
        return;
    };
    if !fill_origin_current(inner, &fill.origin) {
        emit_fill_failed(inner, Some(&fill.origin), "origin-changed");
        return;
    }
    let Some(web) = fill_web(inner) else {
        emit_fill_failed(inner, Some(&fill.origin), "webview-unavailable");
        return;
    };
    let secret = match result.secret {
        Ok(Some(secret)) => secret,
        Ok(None) => {
            emit_fill_no_match(inner, Some(&fill.origin), "credential-missing");
            return;
        }
        Err(error) => {
            emit_error(&inner.cx, "keychain-read", Some(error));
            return;
        }
    };
    let Some(script) = build_fill_script(&fill.origin, fill_username(&fill), &secret) else {
        emit_fill_failed(inner, Some(&fill.origin), "invalid-credential-encoding");
        return;
    };
    // The keychain byte copy has been copied into the single page payload.
    // Zeroize it before dispatching that payload to WebKit.
    drop(secret);
    let weak_inner = Rc::downgrade(inner);
    let outcome_origin = fill.origin;
    evaluate_fill_script(&web, &script, move |outcome| {
        if let Some(inner) = weak_inner.upgrade() {
            fill_script_finished(&inner, &outcome_origin, outcome.as_deref());
        }
    });
    // WebKit has accepted the script through the synchronous dispatch call.
    // It may copy or retain the immutable NSString outside Rust's control;
    // zeroize the Rust payload copy here, as soon as native ownership ends.
    drop(script);
}

fn fill_username(fill: &FillFlow) -> &str {
    fill.selected
        .and_then(|selected| fill.accounts.get(selected))
        .map_or("", String::as_str)
}

#[derive(Serialize)]
struct FillPayload<'a> {
    origin: &'a str,
    username: &'a str,
    password: &'a str,
}

fn build_fill_script(
    origin: &VaultOrigin,
    username: &str,
    password: &[u8],
) -> Option<Zeroizing<String>> {
    let password = std::str::from_utf8(password).ok()?;
    let payload = Zeroizing::new(
        serde_json::to_string(&FillPayload {
            origin: origin.canonical(),
            username,
            password,
        })
        .ok()?,
    );
    Some(Zeroizing::new(format!(
        "(() => {{ try {{ const fill = window.__mybroVaultFill; if (typeof fill !== 'function') return 'missing-shim'; return String(fill({payload})); }} catch (_) {{ return 'fill-error'; }} }})()",
        payload = payload.as_str()
    )))
}

fn evaluate_fill_script(
    web: &AnyObject,
    script: &str,
    completion: impl Fn(Option<String>) + 'static,
) {
    let done = RcBlock::new(move |result: *mut AnyObject, error: *mut AnyObject| {
        if !error.is_null() {
            completion(None);
            return;
        }
        // SAFETY: WebKit lends its result object for the duration of this
        // main-thread completion callback.
        let text = unsafe { result.as_ref() }
            .and_then(|value| value.downcast_ref::<NSString>())
            .map(ToString::to_string);
        completion(text);
    });
    // SAFETY: documented WKWebView evaluateJavaScript:completionHandler:. The
    // script copy is owned by WebKit after dispatch and the completion block is
    // copied by WebKit. The result is a small outcome string, never a secret.
    unsafe {
        let _: () = msg_send![
            web,
            evaluateJavaScript: &*NSString::from_str(script),
            completionHandler: &*done
        ];
    }
}

fn fill_script_finished(inner: &Rc<VaultInner>, origin: &VaultOrigin, outcome: Option<&str>) {
    if inner.shutdown.get() || inner.incognito.get() {
        return;
    }
    match outcome {
        Some("filled") => {
            inner.cx.emit(
                "vaultState",
                json!({
                    "action": "filled",
                    "origin": origin.canonical(),
                }),
            );
        }
        Some("origin-mismatch") => emit_fill_failed(inner, Some(origin), "origin-mismatch"),
        Some("no-fields") => emit_fill_failed(inner, Some(origin), "no-login-fields"),
        Some("missing-shim") => emit_fill_failed(inner, Some(origin), "fill-shim-missing"),
        _ => emit_fill_failed(inner, Some(origin), "fill-error"),
    }
}

struct LookupJob {
    id: u64,
    origin: VaultOrigin,
    username: String,
}

struct LookupResult {
    id: u64,
    existing: Result<Option<Zeroizing<Vec<u8>>>, KeychainError>,
}

impl LookupJob {
    fn start(self, inner: &Rc<VaultInner>) {
        run_keychain_job(
            inner,
            move || {
                let existing = vault::keychain_read_password(&self.origin, &self.username);
                LookupResult {
                    id: self.id,
                    existing,
                }
            },
            complete_lookup,
        );
    }
}

fn complete_lookup(inner: &Rc<VaultInner>, result: LookupResult) {
    if inner.shutdown.get() || inner.incognito.get() {
        return;
    }
    let current = {
        let pending = inner.pending.borrow();
        pending.as_ref().is_some_and(|pending| {
            pending.id == result.id
                && pending.stage == PendingStage::Lookup
                && !pending_expired(pending.created, Instant::now())
        })
    };
    if !current {
        return;
    }
    let existing = match result.existing {
        Ok(existing) => existing,
        Err(error) => {
            *inner.pending.borrow_mut() = None;
            emit_error(&inner.cx, "keychain-read", Some(error));
            return;
        }
    };
    let same = {
        let pending = inner.pending.borrow();
        pending.as_ref().is_some_and(|pending| {
            pending.id == result.id
                && existing
                    .as_ref()
                    .is_some_and(|password| password.as_slice() == pending.password.as_bytes())
        })
    };
    if same {
        *inner.pending.borrow_mut() = None;
        return;
    }
    let update = existing.is_some();
    {
        let mut pending = inner.pending.borrow_mut();
        let Some(pending) = pending.as_mut() else {
            return;
        };
        if pending.id != result.id {
            return;
        }
        pending.update = update;
        pending.stage = PendingStage::Ready
    };
    schedule_prompt(inner, result.id);
}

fn schedule_prompt(inner: &Rc<VaultInner>, id: u64) {
    let weak = Rc::downgrade(inner);
    let when = DispatchTime::NOW.time(i64::try_from(PROMPT_DELAY.as_nanos()).unwrap_or(i64::MAX));
    let mtm = MainThreadMarker::new().expect("vault prompt scheduling runs on the main thread");
    let weak = MainThreadBound::new(weak, mtm);
    if let Err(error) = DispatchQueue::main().after(when, move || {
        let mtm = MainThreadMarker::new().expect("main queue");
        let weak = weak.into_inner(mtm);
        let Some(inner) = weak.upgrade() else {
            return;
        };
        present_prompt(&inner, id);
    }) {
        log::warn!("mybro/webview: vault prompt could not be scheduled: {error:?}");
    }
}

fn present_prompt(inner: &Rc<VaultInner>, id: u64) {
    if inner.shutdown.get() || inner.incognito.get() {
        return;
    }
    let (origin, username, update) = {
        let mut pending = inner.pending.borrow_mut();
        let Some(pending) = pending.as_mut() else {
            return;
        };
        if pending.id != id
            || pending.stage != PendingStage::Ready
            || pending_expired(pending.created, Instant::now())
        {
            return;
        }
        pending.stage = PendingStage::Prompting;
        (
            pending.origin.clone(),
            pending.username.clone(),
            pending.update,
        )
    };
    let Some(web) = inner.web.borrow().as_ref().and_then(Weak::load) else {
        *inner.pending.borrow_mut() = None;
        return;
    };
    let mtm = MainThreadMarker::new().expect("vault prompt runs on the main thread");
    let alert = NSAlert::new(mtm);
    alert.setMessageText(&NSString::from_str(if update {
        "Update password?"
    } else {
        "Save password?"
    }));
    let username = display_username(&username);
    let informative = if username.is_empty() {
        format!(
            "{} this password on {}?",
            if update { "Update" } else { "Save" },
            origin.canonical()
        )
    } else {
        format!(
            "{} the password for “{}” on {}?",
            if update { "Update" } else { "Save" },
            username,
            origin.canonical()
        )
    };
    alert.setInformativeText(&NSString::from_str(&informative));
    alert.addButtonWithTitle(&NSString::from_str(if update { "Update" } else { "Save" }));
    alert.addButtonWithTitle(&NSString::from_str("Never for This Site"));
    alert.addButtonWithTitle(&NSString::from_str("Not Now"));
    *inner.prompt_alert.borrow_mut() = Some(alert.clone());
    inner.cx.emit(
        "vaultSavePrompt",
        json!({
            "id": id,
            "origin": origin.canonical(),
            "username": username,
            "update": update,
        }),
    );
    let completion_inner = Rc::clone(inner);
    dialogs::present_without_test_dismissal(&alert, &web, move |response| {
        prompt_answered(&completion_inner, id, response);
    });
}

fn prompt_answered(inner: &Rc<VaultInner>, id: u64, response: NSModalResponse) {
    let pending = {
        let mut slot = inner.pending.borrow_mut();
        match slot.as_ref() {
            Some(pending) if pending.id == id => slot.take(),
            _ => None,
        }
    };
    *inner.prompt_alert.borrow_mut() = None;
    let Some(pending) = pending else {
        return;
    };
    if pending_expired(pending.created, Instant::now())
        || inner.shutdown.get()
        || inner.incognito.get()
    {
        return;
    }
    if response == NSAlertFirstButtonReturn {
        save_pending(inner, pending);
    } else if response == NSAlertSecondButtonReturn {
        never_pending(inner, &pending);
    } else {
        inner.cx.emit(
            "vaultState",
            json!({
                "action": "notNow",
                "origin": pending.origin.canonical(),
            }),
        );
    }
}

fn save_pending(inner: &Rc<VaultInner>, pending: PendingCapture) {
    let event_origin = pending.origin.canonical().to_owned();
    let update = pending.update;
    run_keychain_job(
        inner,
        move || {
            vault::keychain_write_password(
                &pending.origin,
                &pending.username,
                pending.password.as_bytes(),
            )
        },
        move |inner, result| match result {
            Ok(()) => inner.cx.emit(
                "vaultState",
                json!({
                    "action": if update { "updated" } else { "saved" },
                    "origin": event_origin,
                    "update": update,
                }),
            ),
            Err(error) => emit_error(&inner.cx, "keychain-write", Some(error)),
        },
    );
}

fn never_pending(inner: &Rc<VaultInner>, pending: &PendingCapture) {
    let insert = {
        let mut store = shared_store();
        store.insert(&pending.origin)
    };
    if let Err(error) = insert {
        log::warn!("mybro/webview: never-save metadata write failed: {error}");
        emit_error(&inner.cx, "never-save-store", None);
    }
    inner.cx.emit(
        "vaultState",
        json!({
            "action": "neverSave",
            "origin": pending.origin.canonical(),
        }),
    );
}

fn run_keychain_job<T, Work, Done>(inner: &Rc<VaultInner>, work: Work, done: Done)
where
    T: Send + 'static,
    Work: Send + FnOnce() -> T + 'static,
    Done: Send + FnOnce(&Rc<VaultInner>, T) + 'static,
{
    let mtm = MainThreadMarker::new().expect("vault keychain jobs start on the main thread");
    let inner_bound = MainThreadBound::new(Rc::clone(inner), mtm);
    let queue = DispatchQueue::global_queue(dispatch2::GlobalQueueIdentifier::QualityOfService(
        dispatch2::DispatchQoS::Default,
    ));
    queue.exec_async(move || {
        let result = work();
        DispatchQueue::main().exec_async(move || {
            let mtm = MainThreadMarker::new().expect("main queue");
            let inner = inner_bound.into_inner(mtm);
            if !inner.shutdown.get() {
                done(&inner, result);
            }
        });
    });
}

#[derive(Deserialize)]
struct VaultWireMessage<'a> {
    #[serde(rename = "type")]
    kind: Cow<'a, str>,
    username: Option<Cow<'a, str>>,
    password: Option<Cow<'a, str>>,
}

/// What a bridge body is to the vault.
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
enum VaultMessage {
    /// Outside the vault namespace: the generic bridge handles it.
    Foreign,
    /// In the vault namespace, or possibly so, without a usable capture:
    /// consumed here and never passed on.
    Consumed,
    /// A submitted credential pair.
    Capture { username: String, password: String },
}

fn parse_vault_message(data: &str) -> VaultMessage {
    // Namespace recognition must be fail-closed even when a malicious body
    // hides every ASCII byte of the type behind JSON unicode escapes. Such a
    // body cannot be identified by substring search. Oversized or malformed
    // object-shaped bodies are therefore consumed as potentially vault-shaped;
    // object-shaped malformed JSON has no useful generic-TS semantics anyway.
    let unreadable = if data.trim_start().starts_with('{') {
        VaultMessage::Consumed
    } else {
        VaultMessage::Foreign
    };
    if data.len() > MAX_VAULT_MESSAGE_BYTES {
        return unreadable;
    }
    let Ok(value) = serde_json::from_str::<VaultWireMessage<'_>>(data) else {
        return unreadable;
    };
    if !value.kind.starts_with(VAULT_MESSAGE_PREFIX) {
        return VaultMessage::Foreign;
    }
    if value.kind != MESSAGE_TYPE {
        return VaultMessage::Consumed;
    }
    match (value.username, value.password) {
        (Some(username), Some(password)) => {
            // Cow::into_owned moves an already-owned string instead of copying
            // it. Borrowed strings point at the zeroized bridge body rather
            // than a second serde_json::Value allocation.
            VaultMessage::Capture {
                username: username.into_owned(),
                password: password.into_owned(),
            }
        }
        _ => VaultMessage::Consumed,
    }
}

fn main_frame_message(message: &WKScriptMessage) -> bool {
    let Some(frame) = message.frame_info() else {
        return false;
    };
    frame.is_main_frame()
}

fn message_security_origin(message: &WKScriptMessage) -> Result<VaultOrigin, vault::OriginError> {
    // These WebKit-owned fields are the only origin input; message JSON
    // fields are deliberately ignored.
    let Some(frame) = message.frame_info() else {
        return Err(vault::OriginError::Invalid);
    };
    let Some(origin) = frame.security_origin() else {
        return Err(vault::OriginError::Invalid);
    };
    let Some(protocol) = WKSecurityOriginExt::protocol(&*origin) else {
        return Err(vault::OriginError::Invalid);
    };
    let Some(host) = WKSecurityOriginExt::host(&*origin) else {
        return Err(vault::OriginError::Invalid);
    };
    origin_from_security_origin(
        &protocol.to_string(),
        &host.to_string(),
        WKSecurityOriginExt::port(&*origin),
    )
}

fn command_origin(args: &JsonValue) -> Option<VaultOrigin> {
    let origin = args.get("origin").and_then(|origin| origin.as_str())?;
    origin_from_url(origin).ok()
}

fn never_save_contains(origin: &VaultOrigin) -> bool {
    shared_store().contains(origin)
}

fn forget_never_save(origin: &VaultOrigin) -> Result<bool, String> {
    shared_store().remove(origin)
}

fn shared_store() -> std::sync::MutexGuard<'static, vault::NeverSaveStore> {
    vault::shared_never_save()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn display_username(username: &str) -> String {
    let mut out = String::new();
    for c in username.chars().take(160) {
        // ASCII/Unicode control characters are not the only prompt-spoofing
        // risk: bidi overrides and invisible format characters can reorder or
        // hide identity text in native UI. Replace them all; the stored/login
        // username itself is unaffected.
        let unsafe_format = c.is_control()
            || matches!(
                c,
                '\u{200b}'..='\u{200f}'
                    | '\u{202a}'..='\u{202e}'
                    | '\u{2060}'..='\u{206f}'
                    | '\u{feff}'
            );
        out.push(if unsafe_format { '\u{fffd}' } else { c });
    }
    if username.chars().count() > 160 {
        out.push('…');
    }
    out
}

fn click_alert_button(alert: &Retained<NSAlert>, index: usize) -> bool {
    {
        // SAFETY: NSAlert's documented buttons array, NSArray objectAtIndex:, and
        // NSControl performClick:. The click drives the ordinary sheet completion.
        let buttons: *mut AnyObject = unsafe { msg_send![&**alert, buttons] };
        if buttons.is_null() {
            return false;
        }
        // SAFETY: as above.
        let button: *mut AnyObject = unsafe { msg_send![buttons, objectAtIndex: index] };
        if button.is_null() {
            return false;
        }
        // SAFETY: as above.
        let _: () = unsafe { msg_send![button, performClick: button] };
    }
    true
}

fn emit_error(cx: &ComponentContext, code: &str, error: Option<KeychainError>) {
    let mut payload = json!({ "code": code });
    if let (Some(object), Some(error)) = (payload.as_object_mut(), error) {
        object.insert("status".to_owned(), json!(error.status));
    }
    cx.emit("vaultError", payload);
}

#[cfg(test)]
mod tests {
    use super::{
        MAX_VAULT_MESSAGE_BYTES, VaultMessage, build_fill_script, display_username,
        parse_vault_message,
    };

    fn capture(username: &str, password: &str) -> VaultMessage {
        VaultMessage::Capture {
            username: username.to_owned(),
            password: password.to_owned(),
        }
    }
    use crate::vault::origin_from_url;

    #[test]
    fn vault_messages_are_namespaced_and_malformed_ones_are_consumed() {
        assert_eq!(
            parse_vault_message("{\"type\":\"mybro:open-tab\"}"),
            VaultMessage::Foreign
        );
        assert_eq!(
            parse_vault_message(
                "{\"type\":\"mybro:vaultSubmit\",\"username\":\"u\",\"password\":\"p\"}"
            ),
            capture("u", "p")
        );
        assert_eq!(
            parse_vault_message("{\"type\":\"mybro:vaultSubmit\",\"username\":\"u\"}"),
            VaultMessage::Consumed
        );
        assert_eq!(
            parse_vault_message("{\"type\":\"mybro:vaultUnknown\"}"),
            VaultMessage::Consumed
        );
        assert_eq!(
            parse_vault_message("{\"type\":\"mybro:vaultSubmit\""),
            VaultMessage::Consumed
        );
        assert_eq!(parse_vault_message("{\"type\":"), VaultMessage::Consumed);
        assert_eq!(parse_vault_message("plain text"), VaultMessage::Foreign);
    }

    #[test]
    fn escaped_namespace_strings_are_still_vault_messages() {
        assert_eq!(
            parse_vault_message(
                r#"{"type":"mybro\u003avaultSubmit","username":"u","password":"p"}"#
            ),
            capture("u", "p")
        );
    }

    #[test]
    fn escaped_capture_strings_still_parse_once() {
        assert_eq!(
            parse_vault_message(
                r#"{"type":"mybro:vaultSubmit","username":"snow-\u96ea","password":"p\"\\\u0021\u96ea"}"#
            ),
            capture("snow-雪", "p\"\\!雪")
        );
    }

    #[test]
    fn prompt_username_replaces_controls_bidi_and_invisible_formatting() {
        assert_eq!(
            display_username("a\n\u{202e}\u{200b}b"),
            "a\u{fffd}\u{fffd}\u{fffd}b"
        );
        assert_eq!(display_username(&"u".repeat(161)).chars().count(), 161);
    }

    #[test]
    fn oversized_vault_messages_fail_closed() {
        let mut data = format!(
            "{{\"type\":\"mybro:vaultSubmit\",\"password\":\"{}\"}}",
            "p".repeat(MAX_VAULT_MESSAGE_BYTES)
        );
        data.push('x');
        assert_eq!(parse_vault_message(&data), VaultMessage::Consumed);
        assert_eq!(
            parse_vault_message(&"x".repeat(MAX_VAULT_MESSAGE_BYTES + 1)),
            VaultMessage::Foreign
        );
    }

    #[test]
    fn fill_payload_is_json_escaped_inside_the_dispatch_script() {
        let origin = origin_from_url("https://EXAMPLE.com:443/login?x#y").unwrap();
        let script = build_fill_script(&origin, "user-\u{96ea}", b"p\"\\\npass")
            .expect("valid UTF-8 credentials produce one payload script");
        assert!(script.contains("window.__mybroVaultFill"));
        let start = script.find("fill(").map(|index| index + "fill(".len());
        let end = script.rfind("));");
        let payload = start
            .zip(end)
            .and_then(|(start, end)| script.get(start..end))
            .and_then(|payload| serde_json::from_str::<serde_json::Value>(payload).ok())
            .expect("the embedded fill argument remains exactly one JSON object");
        assert_eq!(payload["origin"], "https://example.com");
        assert_eq!(payload["username"], "user-\u{96ea}");
        assert_eq!(payload["password"], "p\"\\\npass");
    }

    #[test]
    fn fill_payload_rejects_non_utf8_keychain_bytes() {
        let origin = origin_from_url("https://example.com").unwrap();
        assert!(build_fill_script(&origin, "u", &[0xff, 0xfe]).is_none());
    }
}
