//! Trusted host-side site-permission memory for one webview component.
//!
//! Persistent decisions arrive from TypeScript as a prop because NSH events are
//! deliberately asynchronous. Prompt answers are kept in component-local
//! session memory immediately, emitted to TypeScript for persistence, and never
//! emitted at all for incognito components.

use std::{cell::Cell, cell::RefCell, collections::HashMap, rc::Rc};

use nsh_core::JsonValue;
use nsh_platform_macos::ComponentContext;
use serde_json::json;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) enum PermissionKind {
    Geolocation,
    Notification,
    Media(isize),
}

impl PermissionKind {
    pub(super) const fn storage_name(self) -> Option<&'static str> {
        match self {
            Self::Geolocation => Some("geolocation"),
            Self::Notification => Some("notification"),
            Self::Media(0) => Some("media:camera"),
            Self::Media(1) => Some("media:microphone"),
            Self::Media(2) => Some("media:camera-microphone"),
            Self::Media(_) => None,
        }
    }

    fn parse(name: &str) -> Option<Self> {
        match name {
            "geolocation" => Some(Self::Geolocation),
            "notification" => Some(Self::Notification),
            "media:camera" => Some(Self::Media(0)),
            "media:microphone" => Some(Self::Media(1)),
            "media:camera-microphone" => Some(Self::Media(2)),
            _ => None,
        }
    }
}

fn valid_host(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 253
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
}

fn valid_ipv6_host(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 45
        && host.chars().any(|c| c == ':')
        && host
            .chars()
            .all(|c| c.is_ascii_hexdigit() || matches!(c, ':' | '.'))
}

/// Strict canonical `scheme://host[:port]` validation for the trusted TS prop
/// and reset command. The port is explicit only when non-default, matching
/// JavaScript's URL.origin serialization used by the TypeScript schema.
pub(super) fn canonical_http_origin(input: &str) -> Option<String> {
    if input.is_empty() || input.len() > 2048 {
        return None;
    }
    let (scheme, rest) = input.split_once("://")?;
    let scheme = scheme.to_ascii_lowercase();
    if !matches!(scheme.as_str(), "http" | "https") || rest.is_empty() {
        return None;
    }
    if rest
        .chars()
        .any(|c| matches!(c, '/' | '?' | '#' | '@') || c.is_whitespace())
    {
        return None;
    }
    let (host, port) = if let Some(ipv6) = rest.strip_prefix('[') {
        let end = ipv6.find(']')?;
        let host = &ipv6[..end];
        let after = &ipv6[end + 1..];
        if !valid_ipv6_host(host) {
            return None;
        }
        let port = if after.is_empty() {
            None
        } else {
            Some(after.strip_prefix(':')?)
        };
        (format!("[{}]", host.to_ascii_lowercase()), port)
    } else {
        let parts: Vec<&str> = rest.split(':').collect();
        if parts.len() > 2 {
            return None;
        }
        let host = parts[0].to_ascii_lowercase();
        if !valid_host(&host) {
            return None;
        }
        (host, parts.get(1).copied())
    };
    let port = match port {
        None => None,
        Some("") => return None,
        Some(raw) => {
            if raw.len() > 5 || !raw.chars().all(|c| c.is_ascii_digit()) {
                return None;
            }
            let port = raw.parse::<u16>().ok().filter(|port| *port != 0)?;
            Some(port)
        }
    };
    let default =
        (scheme == "http" && port == Some(80)) || (scheme == "https" && port == Some(443));
    Some(match (port, default) {
        (Some(port), false) => format!("{scheme}://{host}:{port}"),
        _ => format!("{scheme}://{host}"),
    })
}

fn memory_origin(origin: &str) -> String {
    canonical_http_origin(origin).unwrap_or_else(|| origin.to_owned())
}

type Key = (String, PermissionKind);

struct Inner {
    incognito: Cell<bool>,
    persistent: RefCell<HashMap<Key, bool>>,
    session: RefCell<HashMap<Key, bool>>,
}

/// The permission memory of one component. `persistent` is replaced wholesale
/// from the trusted prop; `session` bridges the asynchronous emission back to
/// TypeScript and remains the only memory incognito components consult.
#[derive(Clone)]
pub(super) struct SitePermissions {
    inner: Rc<Inner>,
}

impl SitePermissions {
    pub(super) fn new() -> Self {
        Self {
            inner: Rc::new(Inner {
                incognito: Cell::new(false),
                persistent: RefCell::new(HashMap::new()),
                session: RefCell::new(HashMap::new()),
            }),
        }
    }

    pub(super) fn set_incognito(&self, incognito: bool) {
        self.inner.incognito.set(incognito);
    }

    pub(super) fn replace_persistent(&self, value: Option<&JsonValue>) {
        let mut parsed = HashMap::new();
        if let Some(origins) = value.and_then(|value| value.as_object()) {
            for (raw_origin, raw_permissions) in origins {
                let Some(origin) = canonical_http_origin(raw_origin) else {
                    continue;
                };
                let Some(permissions) = raw_permissions.as_object() else {
                    continue;
                };
                for (kind_name, raw_decision) in permissions {
                    let Some(kind) = PermissionKind::parse(kind_name) else {
                        continue;
                    };
                    let Some(granted) = raw_decision.as_str().and_then(|decision| match decision {
                        "allow" => Some(true),
                        "deny" => Some(false),
                        _ => None,
                    }) else {
                        continue;
                    };
                    parsed.insert((origin.clone(), kind), granted);
                }
            }
        }
        *self.inner.persistent.borrow_mut() = parsed;
    }

    pub(super) fn decision(&self, origin: &str, kind: PermissionKind) -> Option<bool> {
        let origin = memory_origin(origin);
        let key = (origin, kind);
        if self.inner.incognito.get() {
            return self.inner.session.borrow().get(&key).copied();
        }
        self.inner
            .persistent
            .borrow()
            .get(&key)
            .copied()
            .or_else(|| self.inner.session.borrow().get(&key).copied())
    }

    pub(super) fn remember_decision(&self, origin: &str, kind: PermissionKind, granted: bool) {
        self.inner
            .session
            .borrow_mut()
            .insert((memory_origin(origin), kind), granted);
    }

    /// Emits the user-visible prompt answer for TypeScript persistence. This
    /// is deliberately not a read path: future native decisions are made from
    /// props already received, as NSH's native-component contract requires.
    pub(super) fn publish_decision(
        &self,
        cx: &ComponentContext,
        origin: &str,
        kind: PermissionKind,
        granted: bool,
    ) {
        if self.inner.incognito.get() {
            return;
        }
        let Some(origin) = canonical_http_origin(origin) else {
            return;
        };
        let Some(kind) = kind.storage_name() else {
            return;
        };
        cx.emit(
            "sitePermission",
            json!({
                "action": "decision",
                "origin": origin,
                "kind": kind,
                "decision": if granted { "allow" } else { "deny" },
            }),
        );
    }

    /// Forgets the live memory of one canonical origin. Incognito session
    /// memory is deliberately isolated: a normal-site reset never reaches into
    /// a private component's ephemeral consent state.
    pub(super) fn forget_origin(&self, origin: &str) {
        let Some(origin) = canonical_http_origin(origin) else {
            return;
        };
        self.inner
            .persistent
            .borrow_mut()
            .retain(|(candidate, _), _| candidate != &origin);
        if !self.inner.incognito.get() {
            self.inner
                .session
                .borrow_mut()
                .retain(|(candidate, _), _| candidate != &origin);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{PermissionKind, SitePermissions, canonical_http_origin};
    use serde_json::json;

    #[test]
    fn canonical_origins_normalize_case_and_default_ports() {
        assert_eq!(
            canonical_http_origin("HTTPS://EXAMPLE.COM:443"),
            Some("https://example.com".to_owned())
        );
        assert_eq!(
            canonical_http_origin("http://example.com:8080"),
            Some("http://example.com:8080".to_owned())
        );
        assert_eq!(
            canonical_http_origin("https://[::1]:443"),
            Some("https://[::1]".to_owned())
        );
        assert_eq!(canonical_http_origin("file:///tmp/a"), None);
        assert_eq!(canonical_http_origin("https://example.com/path"), None);
        assert_eq!(canonical_http_origin("https://user@example.com"), None);
        assert_eq!(canonical_http_origin("https://example.com:99999"), None);
    }

    #[test]
    fn persistent_prop_sanitizes_keys_kinds_and_decisions() {
        let permissions = SitePermissions::new();
        permissions.replace_persistent(Some(&json!({
            "https://example.com": {
                "geolocation": "allow",
                "notification": "deny",
                "media:camera": "allow",
                "media:camera-microphone": "sometimes",
                "unknown": "allow"
            },
            "file:///tmp/a": { "geolocation": "allow" },
            "https://example.com/path": { "geolocation": "deny" }
        })));
        assert_eq!(
            permissions.decision("https://example.com", PermissionKind::Geolocation),
            Some(true)
        );
        assert_eq!(
            permissions.decision("https://example.com", PermissionKind::Notification),
            Some(false)
        );
        assert_eq!(
            permissions.decision("https://example.com", PermissionKind::Media(0)),
            Some(true)
        );
        assert_eq!(
            permissions.decision("https://example.com", PermissionKind::Media(2)),
            None
        );
    }

    #[test]
    fn incognito_uses_only_session_memory_and_forget_leaves_it_alone() {
        let permissions = SitePermissions::new();
        permissions.replace_persistent(Some(&json!({
            "https://example.com": { "geolocation": "deny" }
        })));
        permissions.set_incognito(true);
        assert_eq!(
            permissions.decision("https://example.com", PermissionKind::Geolocation),
            None
        );
        permissions.remember_decision("https://example.com", PermissionKind::Geolocation, true);
        assert_eq!(
            permissions.decision("https://example.com", PermissionKind::Geolocation),
            Some(true)
        );
        permissions.forget_origin("https://example.com");
        assert_eq!(
            permissions.decision("https://example.com", PermissionKind::Geolocation),
            Some(true)
        );
    }
}
