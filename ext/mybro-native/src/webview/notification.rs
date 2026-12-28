//! Web Notification backing for the page-side `window.Notification` shim.
//!
//! `WKWebView` exposes a Notification constructor but no delegate path through
//! which an embedding application can answer its permission or display the
//! notification. The replacement shim therefore owns the web-facing state
//! machine here: per-origin consent backed by the shared site-permission store,
//! anti-spam rate limiting and tag replacement. Actual posting is deliberately
//! delegated to TypeScript through the `webNotification` component event so it
//! uses the same documented NSH host-notification module as downloads.

use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, HashSet, VecDeque},
    net::Ipv4Addr,
    rc::Rc,
    sync::atomic::{AtomicU64, Ordering},
};

use nsh_core::JsonValue;
use nsh_platform_macos::ComponentContext;
use objc2::{MainThreadMarker, runtime::AnyObject};
use serde_json::json;

use super::permissions::{PermissionKind, SitePermissions};
use super::webkit_types::WKScriptMessage;
use super::{dialogs, evaluate_javascript, geolocation};

const MAX_TITLE_CHARS: usize = 200;
const MAX_BODY_CHARS: usize = 1000;
const RATE_WINDOW_MS: u64 = 10_000;
const RATE_LIMIT: usize = 3;

static COMPONENT_SEQUENCE: AtomicU64 = AtomicU64::new(0);

struct LiveNotification {
    origin: String,
    tag: String,
    host_id: String,
}

struct NotificationInner {
    component: u64,
    web: RefCell<Option<objc2::rc::Weak<AnyObject>>>,
    permission_prompting: RefCell<HashSet<String>>,
    permission_waiting: RefCell<HashMap<String, Vec<u32>>>,
    live: RefCell<HashMap<u32, LiveNotification>>,
    tags: RefCell<HashMap<(String, String), u32>>,
    recent_shows: RefCell<HashMap<String, VecDeque<u64>>>,
    host_sequence: Cell<u64>,
    shutdown: Cell<bool>,
    site_permissions: SitePermissions,
    /// Taken where the component was built: the proof this state lives on
    /// the main thread.
    mtm: MainThreadMarker,
}

/// One component instance's web-notification service. Persistent decisions
/// arrive through the shared site-permission store; prompt answers are also
/// kept in component-local session memory until the TypeScript snapshot returns.
#[derive(Clone)]
pub(super) struct WebNotifications {
    inner: Rc<NotificationInner>,
}

impl WebNotifications {
    pub(super) fn new(site_permissions: SitePermissions, mtm: MainThreadMarker) -> Self {
        Self {
            inner: Rc::new(NotificationInner {
                component: COMPONENT_SEQUENCE.fetch_add(1, Ordering::Relaxed) + 1,
                web: RefCell::new(None),
                permission_prompting: RefCell::new(HashSet::new()),
                permission_waiting: RefCell::new(HashMap::new()),
                live: RefCell::new(HashMap::new()),
                tags: RefCell::new(HashMap::new()),
                recent_shows: RefCell::new(HashMap::new()),
                host_sequence: Cell::new(0),
                shutdown: Cell::new(false),
                site_permissions,
                mtm,
            }),
        }
    }

    /// Handles one script message body. Returns whether it belonged to the
    /// notification namespace, including malformed notification payloads
    /// (which are deliberately not forwarded to the browser shell).
    pub(super) fn handle_script_message(
        &self,
        web: &AnyObject,
        message: &WKScriptMessage,
        data: &str,
        cx: &ComponentContext,
    ) -> bool {
        let Ok(value) = serde_json::from_str::<JsonValue>(data) else {
            return false;
        };
        let Some(kind) = value.get("type").and_then(|kind| kind.as_str()) else {
            return false;
        };
        if !kind.starts_with("mybro:notification:") {
            return false;
        }
        *self.inner.web.borrow_mut() = Some(objc2::rc::Weak::from(web));
        let Some(id) = value
            .get("id")
            .and_then(JsonValue::as_u64)
            .and_then(|id| u32::try_from(id).ok())
            .filter(|id| *id != 0)
        else {
            return true;
        };
        let origin = geolocation::script_message_origin(message);
        match kind {
            "mybro:notification:permission" => self.request_permission(web, origin, id, cx),
            "mybro:notification:show" => self.show(cx, &origin, id, &value),
            "mybro:notification:close" => self.close(cx, id),
            _ => {}
        }
        true
    }

    /// A navigation invalidates the page realm and every instance callback in
    /// it. Host notifications created by that realm are closed rather than
    /// left as unattributed stale UI; origin consent intentionally survives
    /// because it is session consent, not document state.
    pub(super) fn reset_for_navigation(&self, cx: &ComponentContext) {
        let live: Vec<LiveNotification> = self
            .inner
            .live
            .borrow_mut()
            .drain()
            .map(|(_, n)| n)
            .collect();
        self.inner.tags.borrow_mut().clear();
        // Permission callbacks belong to the old page realm. The eventual
        // prompt answer still enters site consent memory; only its stale waiter
        // ids are invalidated with the document.
        self.inner.permission_waiting.borrow_mut().clear();
        for notification in live {
            emit_close(cx, &notification);
        }
    }

    /// Closes live host notifications before the component object graph is
    /// torn down. After this point late TypeScript acknowledgements are inert.
    pub(super) fn shutdown(&self, cx: &ComponentContext) {
        self.inner.shutdown.set(true);
        self.reset_for_navigation(cx);
    }

    /// The browser shell's result for one host posting. Only a matching live
    /// host id can answer the page instance; stale acknowledgements are noise.
    pub(super) fn finish_show(&self, args: &JsonValue) {
        let Some(id) = args
            .get("requestId")
            .and_then(JsonValue::as_u64)
            .and_then(|id| u32::try_from(id).ok())
        else {
            return;
        };
        let Some(host_id) = args.get("hostId").and_then(|id| id.as_str()) else {
            return;
        };
        let shown = args.get("shown").and_then(JsonValue::as_bool) == Some(true);
        let outcome = args
            .get("outcome")
            .and_then(|outcome| outcome.as_str())
            .unwrap_or(if shown { "posted" } else { "not-posted" });
        let valid = self
            .inner
            .live
            .borrow()
            .get(&id)
            .is_some_and(|notification| notification.host_id == host_id);
        if !valid || self.inner.shutdown.get() {
            return;
        }
        if shown {
            respond(&self.inner, id, &json!({ "kind": "show" }));
            return;
        }
        self.remove_live(id);
        let message = if outcome == "error" {
            "The host notification could not be shown"
        } else {
            "The host notification was not shown"
        };
        respond(
            &self.inner,
            id,
            &json!({ "kind": "error", "message": message }),
        );
    }

    fn request_permission(&self, web: &AnyObject, origin: String, id: u32, cx: &ComponentContext) {
        if !secure_notification_origin(&origin) {
            respond(&self.inner, id, &permission_payload(false));
            return;
        }
        if let Some(granted) = self
            .inner
            .site_permissions
            .decision(&origin, PermissionKind::Notification)
        {
            respond(&self.inner, id, &permission_payload(granted));
            return;
        }
        self.inner
            .permission_waiting
            .borrow_mut()
            .entry(origin.clone())
            .or_default()
            .push(id);
        if !self
            .inner
            .permission_prompting
            .borrow_mut()
            .insert(origin.clone())
        {
            return;
        }
        let inner = Rc::clone(&self.inner);
        let prompt_origin = origin.clone();
        let cx = cx.clone();
        dialogs::notification_permission(self.inner.mtm, web, &prompt_origin, move |granted| {
            inner.permission_prompting.borrow_mut().remove(&origin);
            inner.site_permissions.remember_decision(
                &origin,
                PermissionKind::Notification,
                granted,
            );
            inner.site_permissions.publish_decision(
                &cx,
                &origin,
                PermissionKind::Notification,
                granted,
            );
            let waiters = inner
                .permission_waiting
                .borrow_mut()
                .remove(&origin)
                .unwrap_or_default();
            for waiter in waiters {
                respond(&inner, waiter, &permission_payload(granted));
            }
        });
    }

    fn show(&self, cx: &ComponentContext, origin: &str, id: u32, value: &JsonValue) {
        if self.inner.shutdown.get() || !secure_notification_origin(origin) {
            return;
        }
        if self
            .inner
            .site_permissions
            .decision(origin, PermissionKind::Notification)
            != Some(true)
        {
            // The shim only posts while its permission is granted. A mismatch
            // is a forged or stale message, and the specification permits the
            // notification simply never to appear.
            return;
        }
        let Some(request) = parse_show(value) else {
            respond(
                &self.inner,
                id,
                &json!({ "kind": "error", "message": "The notification payload was invalid" }),
            );
            return;
        };
        if !self.admit_show(origin) {
            log::warn!("mybro/webview: dropped notification burst from {origin}");
            respond(
                &self.inner,
                id,
                &json!({ "kind": "error", "message": "The notification rate limit was exceeded" }),
            );
            return;
        }
        if !request.tag.is_empty() {
            let key = (origin.to_owned(), request.tag.clone());
            // End the lookup borrow before closing: replacement recursively
            // removes the old tag row from these same maps.
            let replaced = self.inner.tags.borrow().get(&key).copied();
            if let Some(replaced) = replaced {
                self.close_replaced(cx, replaced);
            }
        }
        let host_id = self.next_host_id();
        let notification = LiveNotification {
            origin: origin.to_owned(),
            tag: request.tag.clone(),
            host_id: host_id.clone(),
        };
        self.inner.live.borrow_mut().insert(id, notification);
        if !request.tag.is_empty() {
            self.inner
                .tags
                .borrow_mut()
                .insert((origin.to_owned(), request.tag.clone()), id);
        }
        cx.emit(
            "webNotification",
            json!({
                "action": "show",
                "requestId": id,
                "hostId": host_id,
                "origin": origin,
                "title": request.title,
                "body": request.body,
                "silent": request.silent,
            }),
        );
    }

    fn close(&self, cx: &ComponentContext, id: u32) {
        let Some(notification) = self.remove_live(id) else {
            return;
        };
        emit_close(cx, &notification);
        respond(&self.inner, id, &json!({ "kind": "close" }));
    }

    fn close_replaced(&self, cx: &ComponentContext, id: u32) {
        let Some(notification) = self.remove_live(id) else {
            return;
        };
        emit_close(cx, &notification);
        respond(&self.inner, id, &json!({ "kind": "close" }));
    }

    fn remove_live(&self, id: u32) -> Option<LiveNotification> {
        let notification = self.inner.live.borrow_mut().remove(&id)?;
        if !notification.tag.is_empty() {
            let key = (notification.origin.clone(), notification.tag.clone());
            let still_current = self.inner.tags.borrow().get(&key) == Some(&id);
            if still_current {
                self.inner.tags.borrow_mut().remove(&key);
            }
        }
        Some(notification)
    }

    fn admit_show(&self, origin: &str) -> bool {
        let now = crate::unix_millis();
        let mut recent = self.inner.recent_shows.borrow_mut();
        let entries = recent.entry(origin.to_owned()).or_default();
        let (admitted, kept) = sliding_window_admission(
            entries.iter().copied().collect::<Vec<_>>().as_slice(),
            now,
            RATE_WINDOW_MS,
            RATE_LIMIT,
        );
        *entries = kept.into_iter().collect();
        admitted
    }

    fn next_host_id(&self) -> String {
        let sequence = self.inner.host_sequence.get() + 1;
        self.inner.host_sequence.set(sequence);
        format!("mybro-web-notification-{}-{sequence}", self.inner.component)
    }
}

fn emit_close(cx: &ComponentContext, notification: &LiveNotification) {
    cx.emit(
        "webNotification",
        json!({
            "action": "close",
            "hostId": notification.host_id,
            "origin": notification.origin,
        }),
    );
}

fn permission_payload(granted: bool) -> JsonValue {
    json!({ "kind": "permission", "permission": if granted { "granted" } else { "denied" } })
}

fn respond(inner: &Rc<NotificationInner>, id: u32, payload: &JsonValue) {
    let Some(web) = inner.web.borrow().as_ref().and_then(objc2::rc::Weak::load) else {
        return;
    };
    let (Ok(id), Ok(payload)) = (serde_json::to_string(&id), serde_json::to_string(payload)) else {
        return;
    };
    // JSON is a subset of JavaScript; both operands are serializer output,
    // never string interpolation of page or notification data.
    let script = format!(
        "typeof window.__mybroNotifDispatch === 'function' && window.__mybroNotifDispatch({id},{payload});"
    );
    evaluate_javascript(&web, &script);
}

struct ShowRequest {
    title: String,
    body: String,
    tag: String,
    silent: bool,
}

fn capped(value: Option<&JsonValue>, cap: usize) -> Option<String> {
    value
        .and_then(|value| value.as_str())
        .map(|value| value.chars().take(cap).collect())
}

fn parse_show(value: &JsonValue) -> Option<ShowRequest> {
    let title = capped(value.get("title"), MAX_TITLE_CHARS)?;
    if title.is_empty() {
        return None;
    }
    Some(ShowRequest {
        title,
        body: capped(value.get("body"), MAX_BODY_CHARS).unwrap_or_default(),
        tag: capped(value.get("tag"), MAX_TITLE_CHARS).unwrap_or_default(),
        silent: value
            .get("silent")
            .and_then(JsonValue::as_bool)
            .unwrap_or(false),
    })
}

/// Pure sliding-window admission. The first `limit` requests are admitted;
/// dropped requests do not extend the window, so admission resumes as the
/// admitted requests age out.
fn sliding_window_admission(
    recent: &[u64],
    now: u64,
    window_ms: u64,
    limit: usize,
) -> (bool, Vec<u64>) {
    let kept: Vec<u64> = recent
        .iter()
        .copied()
        .filter(|at| now.saturating_sub(*at) < window_ms)
        .collect();
    if kept.len() >= limit {
        return (false, kept);
    }
    let mut admitted = kept;
    admitted.push(now);
    (true, admitted)
}

fn origin_scheme_host(origin: &str) -> Option<(&str, &str)> {
    let (scheme, rest) = origin.split_once("://")?;
    if rest.is_empty() {
        return None;
    }
    if let Some(ipv6) = rest.strip_prefix('[') {
        let end = ipv6.find(']')?;
        let host = &ipv6[..end];
        let after = &ipv6[end + 1..];
        if after.is_empty() || after.starts_with(':') {
            return Some((scheme, host));
        }
        return None;
    }
    let host = rest.split(':').next().unwrap_or_default();
    (!host.is_empty()).then_some((scheme, host))
}

fn loopback_host(host: &str) -> bool {
    if host == "localhost" || host.ends_with(".localhost") || host == "::1" {
        return true;
    }
    host.parse::<Ipv4Addr>()
        .is_ok_and(|address| address.is_loopback())
}

/// Notifications follow the secure-context rule at origin granularity: HTTPS
/// is secure, while HTTP is accepted only for localhost/loopback. A trailing
/// dot (`localhost.`) deliberately does not match the localhost name rule.
fn secure_notification_origin(origin: &str) -> bool {
    let Some((scheme, host)) = origin_scheme_host(origin) else {
        return false;
    };
    if scheme == "https" {
        return !host.is_empty();
    }
    scheme == "http" && loopback_host(host)
}

#[cfg(test)]
mod tests {
    use super::{
        MAX_BODY_CHARS, MAX_TITLE_CHARS, parse_show, secure_notification_origin,
        sliding_window_admission,
    };
    use serde_json::json;

    #[test]
    fn titles_bodies_and_tags_are_capped_in_unicode_scalars() {
        let long_title = "t".repeat(MAX_TITLE_CHARS + 20);
        let long_body = "b".repeat(MAX_BODY_CHARS + 20);
        let parsed = parse_show(&json!({
            "title": long_title,
            "body": long_body,
            "tag": "tag",
            "silent": true,
        }))
        .expect("valid notification");
        assert_eq!(parsed.title.chars().count(), MAX_TITLE_CHARS);
        assert_eq!(parsed.body.chars().count(), MAX_BODY_CHARS);
        assert_eq!(parsed.tag, "tag");
        assert!(parsed.silent);
    }

    #[test]
    fn malformed_or_empty_titles_are_rejected() {
        assert!(parse_show(&json!({ "body": "body" })).is_none());
        assert!(parse_show(&json!({ "title": "" })).is_none());
        assert!(parse_show(&json!({ "title": 42 })).is_none());
    }

    #[test]
    fn sliding_window_admits_three_and_drops_without_extending() {
        let mut recent: Vec<u64> = Vec::new();
        for at in [1_000, 1_100, 1_200] {
            let (admitted, next) = sliding_window_admission(&recent, at, 10_000, 3);
            assert!(admitted);
            recent = next;
        }
        let (admitted, next) = sliding_window_admission(&recent, 1_300, 10_000, 3);
        assert!(!admitted);
        assert_eq!(next, vec![1_000, 1_100, 1_200]);
        let (admitted, _) = sliding_window_admission(&next, 11_000, 10_000, 3);
        assert!(admitted);
    }

    #[test]
    fn secure_origins_follow_https_and_loopback_rules() {
        assert!(secure_notification_origin("https://example.com"));
        assert!(secure_notification_origin("http://localhost:18080"));
        assert!(secure_notification_origin("http://127.0.0.1:18080"));
        assert!(secure_notification_origin("http://[::1]:18080"));
        assert!(!secure_notification_origin("http://example.com"));
        assert!(!secure_notification_origin("http://localhost.:18080"));
        assert!(!secure_notification_origin("file:///tmp/page.html"));
        assert!(!secure_notification_origin(""));
    }
}
