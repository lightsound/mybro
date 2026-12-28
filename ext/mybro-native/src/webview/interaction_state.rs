//! `WKWebView` `interactionState` capture and restoration.
//!
//! The archived session-state object is opaque to the browser. It can contain
//! page interaction data such as form contents, so this module keeps only the
//! bytes in native memory, never serializes them into an event or file, and
//! hands a fresh `NSData` object back to WebKit without inspecting them. The
//! TypeScript side can name a state by tab id and ask for deletion, but no
//! byte ever crosses the native boundary.
//!
//! Availability is intentionally runtime-guarded: the property is documented
//! on macOS 12+, while this component still supports the same runtime floor
//! as the rest of MyBro. A missing selector is just "no restorable state" and
//! the caller falls back to the ordinary URL load.

use std::{
    collections::BTreeMap,
    sync::{Mutex, MutexGuard, PoisonError},
};

use nsh_core::prelude::module;
use objc2::{msg_send, rc::Retained, runtime::AnyObject, sel};
use objc2_foundation::NSData;
use zeroize::Zeroizing;

/// One session state is small in ordinary use (the real-machine probe's
/// three-page state was about 1 KiB), but WebKit does not document a size
/// contract. This per-state bound stops a pathological page from becoming an
/// unbounded memory consumer; oversized states are dropped, not truncated.
const MAX_INTERACTION_STATE_BYTES: usize = 1024 * 1024;
/// The whole registry is opportunistic wake/reopen state, not an archive.
/// Both the count and byte bounds are hard caps: the oldest state is evicted
/// first regardless of whether it belongs to a sleeping or a closed tab.
const MAX_INTERACTION_STATES: usize = 128;
const MAX_INTERACTION_STATE_TOTAL_BYTES: usize = 8 * 1024 * 1024;

struct InteractionStateEntry {
    bytes: Zeroizing<Vec<u8>>,
    order: u64,
}

#[derive(Default)]
struct MemoryStore {
    entries: BTreeMap<String, InteractionStateEntry>,
    total_bytes: usize,
    next_order: u64,
}

impl MemoryStore {
    fn insert(&mut self, key: &str, bytes: Vec<u8>) -> bool {
        // A rejected fresh capture must not leave the previous capture of the
        // same key restorable: capture failure means URL fallback, not stale
        // history. Remove first, then validate the new bytes.
        if let Some(old) = self.entries.remove(key) {
            self.total_bytes = self.total_bytes.saturating_sub(old.bytes.len());
        }
        if bytes.is_empty()
            || bytes.len() > MAX_INTERACTION_STATE_BYTES
            || bytes.len() > MAX_INTERACTION_STATE_TOTAL_BYTES
        {
            return false;
        }
        while self.entries.len() >= MAX_INTERACTION_STATES
            || self.total_bytes.saturating_add(bytes.len()) > MAX_INTERACTION_STATE_TOTAL_BYTES
        {
            let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.order)
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            if let Some(evicted) = self.entries.remove(&oldest) {
                self.total_bytes = self.total_bytes.saturating_sub(evicted.bytes.len());
            }
        }
        self.next_order = self.next_order.saturating_add(1);
        let order = self.next_order;
        let len = bytes.len();
        self.entries.insert(
            key.to_owned(),
            InteractionStateEntry {
                bytes: Zeroizing::new(bytes),
                order,
            },
        );
        self.total_bytes = self.total_bytes.saturating_add(len);
        true
    }

    fn take(&mut self, key: &str) -> Option<Zeroizing<Vec<u8>>> {
        let entry = self.entries.remove(key)?;
        self.total_bytes = self.total_bytes.saturating_sub(entry.bytes.len());
        Some(entry.bytes)
    }

    fn discard(&mut self, keys: &[String]) {
        for key in keys {
            if let Some(entry) = self.entries.remove(key) {
                self.total_bytes = self.total_bytes.saturating_sub(entry.bytes.len());
            }
        }
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.total_bytes = 0;
    }
}

static STATES: Mutex<MemoryStore> = Mutex::new(MemoryStore {
    entries: BTreeMap::new(),
    total_bytes: 0,
    next_order: 0,
});

/// Interaction-state keys are the same allocated tab ids used by the
/// thumbnail store: ASCII alphanumerics and dashes only. Validation is a
/// boundary invariant even though the bytes never become paths.
pub(crate) fn validate_interaction_state_key(key: &str) -> Result<(), String> {
    let valid = !key.is_empty()
        && key.len() <= 64
        && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    if valid {
        Ok(())
    } else {
        Err("invalid interaction state key".to_owned())
    }
}

/// Restoration is scoped to URL pages only. A `file:` page keeps the existing
/// direct URL-loading behavior, as does a page loaded from an HTML string.
pub(super) fn interaction_state_restore_allowed(src: &str) -> bool {
    !src.trim_start()
        .get(..5)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("file:"))
}

pub(super) fn interaction_state_capture_allowed(url: &str, html_source_loaded: bool) -> bool {
    !html_source_loaded && interaction_state_restore_allowed(url)
}

/// The registry. A poisoned lock is taken anyway: a store that lost one
/// update is still a store, and refusing it would cost every tab its state.
fn states() -> MutexGuard<'static, MemoryStore> {
    STATES.lock().unwrap_or_else(PoisonError::into_inner)
}

fn insert_state(key: &str, bytes: Vec<u8>) -> bool {
    states().insert(key, bytes)
}

fn take_state(key: &str) -> Option<Zeroizing<Vec<u8>>> {
    states().take(key)
}

fn discard_states(keys: &[String]) {
    states().discard(keys);
}

fn clear_states() {
    states().clear();
}

/// Captures the live view's opaque interaction state under `key`. Absence of
/// state is normal (a blank or not-yet-loaded view) and is not logged.
pub(super) fn capture_web_state(web: &AnyObject, key: &str) {
    if validate_interaction_state_key(key).is_err() {
        log::warn!("mybro/webview: ignored interaction-state capture with invalid key");
        return;
    }
    // SAFETY: WKWebView.interactionState is documented public API on macOS
    // 12+. The selector guard covers older runtimes; the object is documented
    // as NSData-compatible but is still type-checked defensively.
    let responds: bool = unsafe { msg_send![web, respondsToSelector: sel!(interactionState)] };
    if !responds {
        return;
    }
    // SAFETY: as above.
    let state: Option<Retained<AnyObject>> = unsafe { msg_send![web, interactionState] };
    let Some(data) = state
        .as_ref()
        .and_then(|state| state.downcast_ref::<NSData>())
    else {
        return;
    };
    let bytes = data.to_vec();
    if !insert_state(key, bytes) {
        log::warn!("mybro/webview: dropped an empty or oversized interaction state");
    }
}

/// Attempts restoration and consumes the state even when WebKit rejects it:
/// these states are single-use wake/reopen records, not reusable snapshots.
/// The boolean is only "WebKit accepted the object and has a current item";
/// it does not interpret any archived content.
pub(super) fn restore_web_state(web: &AnyObject, key: &str) -> bool {
    if validate_interaction_state_key(key).is_err() {
        return false;
    }
    let Some(bytes) = take_state(key) else {
        return false;
    };
    // SAFETY: WKWebView.setInteractionState: and backForwardList.currentItem
    // are documented public API. Runtime selector guards keep older macOS on
    // the ordinary URL-loading path.
    let setter: bool = unsafe { msg_send![web, respondsToSelector: sel!(setInteractionState:)] };
    if !setter {
        return false;
    }
    let data = NSData::with_bytes(&bytes);
    // SAFETY: as above.
    let _: () = unsafe { msg_send![web, setInteractionState: &*data] };
    // SAFETY: as above.
    let list: Option<Retained<AnyObject>> = unsafe { msg_send![web, backForwardList] };
    let Some(list) = list else { return false };
    // SAFETY: as above.
    let current: Option<Retained<AnyObject>> = unsafe { msg_send![&*list, currentItem] };
    current.is_some()
}

/// Discards keys whose source is not restorable. This is used when the shell
/// assigned a key before learning that the page is HTML-backed or file-backed.
pub(super) fn discard_interaction_state(key: Option<&str>) {
    if let Some(key) = key
        && validate_interaction_state_key(key).is_ok()
    {
        discard_states(&[key.to_owned()]);
    }
}

/// Process-local interaction-state lifecycle operations.
///
/// The production surface exposes deletion only. There is deliberately no read,
/// write, enumerate or inspect method: session-state bytes must never cross into
/// TypeScript, storage, logs or files. Invalid keys are errors rather than
/// silent no-ops because shell/native key correlation is part of the privacy
/// boundary.
#[module]
pub(crate) struct InteractionStates;

#[module]
impl InteractionStates {
    /// Discards the named states. Missing names are successful no-ops so
    /// deletion remains idempotent across close/reopen races.
    pub(crate) async fn discard(keys: Vec<String>) -> Result<(), String> {
        for key in &keys {
            validate_interaction_state_key(key)?;
        }
        discard_states(&keys);
        Ok(())
    }

    /// Clears every retained interaction state. This is the native half of
    /// the browser's Clear History action; live webviews keep their own
    /// WebKit-owned back-forward lists, which are not affected.
    pub(crate) async fn clear() -> Result<(), String> {
        clear_states();
        Ok(())
    }

    /// Real-harness fixture hook: seeds the fixed invalid byte string whose
    /// text appears below, never caller-controlled state bytes, so the
    /// corrupt-state URL fallback can be measured end to end. The hook exists
    /// only in debug builds with `MYBRO_WEBVIEW_TEST_INTERACTION_STATE=1`;
    /// production and ordinary runs reject it.
    pub(crate) async fn test_seed_invalid(key: String) -> Result<(), String> {
        let enabled = cfg!(debug_assertions)
            && std::env::var_os("MYBRO_WEBVIEW_TEST_INTERACTION_STATE").is_some();
        if !enabled {
            return Err(
                "test_seed_invalid requires the webview interaction-state test fixture".into(),
            );
        }
        validate_interaction_state_key(&key)?;
        if insert_state(&key, b"mybro-invalid-interaction-state".to_vec()) {
            Ok(())
        } else {
            Err("invalid fixture state was rejected by the registry".into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_validation_accepts_only_tab_id_shapes() {
        validate_interaction_state_key("mk2v3x9-1").unwrap();
        validate_interaction_state_key("ABCabc123-99").unwrap();
        validate_interaction_state_key(&"a".repeat(64)).unwrap();
        for bad in [
            "", "../etc", "a/b", "a\\b", "a.b", "a b", "a\0b", "..", "münchen",
        ] {
            assert!(
                validate_interaction_state_key(bad).is_err(),
                "{bad:?} must not validate"
            );
        }
        assert!(validate_interaction_state_key(&"a".repeat(65)).is_err());
    }

    #[test]
    fn restore_allowed_excludes_file_urls_case_insensitively() {
        assert!(interaction_state_restore_allowed("https://example.com/"));
        assert!(interaction_state_restore_allowed("http://127.0.0.1/page"));
        assert!(interaction_state_restore_allowed("about:blank"));
        assert!(!interaction_state_restore_allowed("file:///tmp/a.html"));
        assert!(!interaction_state_restore_allowed("FILE:///tmp/a.html"));
        assert!(!interaction_state_restore_allowed("  file:///tmp/a.html"));
    }

    #[test]
    fn capture_allowed_excludes_file_urls_and_html_sources() {
        assert!(interaction_state_capture_allowed(
            "https://example.com/",
            false
        ));
        assert!(!interaction_state_capture_allowed(
            "file:///tmp/a.html",
            false
        ));
        assert!(!interaction_state_capture_allowed(
            "https://example.com/",
            true
        ));
    }

    #[test]
    fn inserted_states_are_single_use_and_replaceable() {
        let mut store = MemoryStore::default();
        assert!(store.insert("a-1", vec![1, 2, 3]));
        assert!(store.insert("a-1", vec![4, 5]));
        assert_eq!(
            store.take("a-1").as_ref().map(|bytes| bytes.as_slice()),
            Some(&[4, 5][..])
        );
        assert_eq!(store.take("a-1"), None);
        assert_eq!(store.total_bytes, 0);
    }

    #[test]
    fn empty_oversized_and_over_total_states_are_rejected() {
        let mut store = MemoryStore::default();
        assert!(!store.insert("empty", vec![]));
        assert!(!store.insert("large", vec![0; MAX_INTERACTION_STATE_BYTES + 1]));
        assert!(store.insert("small", vec![1; 16]));
    }

    #[test]
    fn rejected_replacement_drops_the_stale_state_too() {
        let mut store = MemoryStore::default();
        assert!(store.insert("large", vec![1; 16]));
        assert!(!store.insert("large", vec![0; MAX_INTERACTION_STATE_BYTES + 1]));
        assert_eq!(store.take("large"), None);
        assert_eq!(store.total_bytes, 0);
    }

    #[test]
    fn byte_pressure_evicts_oldest_first_and_reinsertion_refreshes_order() {
        let mut store = MemoryStore::default();
        let chunk = MAX_INTERACTION_STATE_BYTES;
        assert!(store.insert("first", vec![1; chunk]));
        assert!(store.insert("second", vec![2; chunk]));
        assert!(store.insert("first", vec![1; chunk]));
        // first=1 MiB (refreshed), second=1 MiB and six fillers reach the
        // 8-MiB total exactly; the next insert must evict second, because
        // first's reinsertion moved it behind second in oldest-first order.
        for index in 0..6 {
            assert!(store.insert(&format!("filler-{index}"), vec![3; chunk]));
        }
        assert!(store.insert("final", vec![4; chunk]));
        assert!(store.entries.contains_key("first"));
        assert!(!store.entries.contains_key("second"));
        assert!(store.entries.contains_key("final"));
        assert!(store.total_bytes <= MAX_INTERACTION_STATE_TOTAL_BYTES);
    }

    #[test]
    fn count_pressure_evicts_oldest_first() {
        let mut store = MemoryStore::default();
        for index in 0..MAX_INTERACTION_STATES {
            assert!(store.insert(
                &format!("state-{index}"),
                vec![u8::try_from(index).unwrap()]
            ));
        }
        assert!(store.insert("overflow", vec![9]));
        assert!(!store.entries.contains_key("state-0"));
        assert!(store.entries.contains_key("overflow"));
        assert_eq!(store.entries.len(), MAX_INTERACTION_STATES);
    }

    #[test]
    fn discard_and_clear_drop_memory_accounting() {
        let mut store = MemoryStore::default();
        assert!(store.insert("a", vec![1; 10]));
        assert!(store.insert("b", vec![2; 20]));
        store.discard(&["a".to_owned(), "missing".to_owned()]);
        assert_eq!(store.total_bytes, 20);
        assert!(store.entries.contains_key("b"));
        store.clear();
        assert_eq!(store.total_bytes, 0);
        assert!(store.entries.is_empty());
    }
}
