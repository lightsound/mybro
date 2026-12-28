//! `chrome.idle` backing: machine idle state, observed and pushed. WebKit
//! knows no such namespace, so the browser owns it, mirrored on Lilo's
//! measured design (`IdleBridgeHandler`) in the shape this process allows:
//!
//! - idle seconds come from IOKit's `IOHIDSystem` `HIDIdleTime` (nanoseconds),
//!   the same source Chrome uses on macOS;
//! - the lock state comes from `CGSessionCopyCurrentDictionary`'s
//!   `CGSSessionScreenIsLocked` — undocumented but stable across macOS
//!   releases, which Lilo's years in production corroborate;
//! - detection is a main-queue timer whose interval adapts to the nearest
//!   threshold: half the remaining time, clamped to [1s, 30s], so nothing
//!   runs while no extension listens and the poll never exceeds the need.
//!
//! Honest approximations the annex records: screen-saver-running is not
//! folded into `locked` (Lilo does, through `DistributedNotificationCenter`;
//! the probe's harness never sleeps the screen, so it is untested surface),
//! and sub-second event latency is approximated by the 1s fastest poll —
//! immaterial for vault locking, which is the flow this exists for.

use std::cell::RefCell;
use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

use core_foundation::base::TCFType as _;
use core_foundation::dictionary::CFDictionary;
use core_foundation::number::CFNumber;
use core_foundation::string::CFString;
use core_foundation_sys::base::CFTypeRef;
use serde_json::json;

// IOKit's HID idle-time reading, the same calls Chrome's and Lilo's macOS
// implementations make. IOKit is a system framework; the symbols are stable
// since OS X.
#[link(name = "IOKit", kind = "framework")]
unsafe extern "C" {
    fn IOServiceMatching(
        name: *const std::ffi::c_char,
    ) -> core_foundation_sys::dictionary::CFMutableDictionaryRef;
    fn IOServiceGetMatchingService(
        main_port: u32,
        matching: core_foundation_sys::dictionary::CFMutableDictionaryRef,
    ) -> u32;
    fn IORegistryEntryCreateCFProperty(
        entry: u32,
        key: core_foundation_sys::string::CFStringRef,
        allocator: core_foundation_sys::base::CFAllocatorRef,
        options: u32,
    ) -> CFTypeRef;
    fn IOObjectRelease(object: u32) -> i32;
}

// The session dictionary carries `CGSSessionScreenIsLocked` while the screen
// is locked. Documented API; the key itself is the undocumented-but-stable
// part Lilo ships against.
#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGSessionCopyCurrentDictionary() -> core_foundation_sys::dictionary::CFDictionaryRef;
}

/// Chrome's floor: detection intervals clamp to 15 seconds minimum.
const MIN_DETECTION_SECONDS: u64 = 15;
/// The default interval Chrome applies when the extension never sets one.
const DEFAULT_DETECTION_SECONDS: u64 = 60;

/// One extension's idle watch: the interval it asked for and the state it
/// was last told about, so transitions fire exactly once.
struct Watch {
    interval_seconds: u64,
    last_state: Option<&'static str>,
}

thread_local! {
    static WATCHES: RefCell<HashMap<String, Watch>> = RefCell::new(HashMap::new());
    /// The pending re-arm, so a new watch or a teardown does not multiply
    /// timers: one timer chain exists at a time.
    static TIMER_GENERATION: RefCell<u64> = const { RefCell::new(0) };
}

/// Seconds since the last user input across the machine, per IOKit. Zero
/// when the read fails: the machine looking active is the failure mode that
/// never locks a vault by mistake.
fn idle_seconds() -> u64 {
    // SAFETY: documented IOKit entry points. `IOServiceMatching` returns a
    // +1 dictionary the service call consumes; the property is +1 and
    // released after the number is read.
    let matching = unsafe { IOServiceMatching(c"IOHIDSystem".as_ptr()) };
    if matching.is_null() {
        return 0;
    }
    // SAFETY: `matching` is the non-null +1 dictionary from above, which this
    // call consumes.
    let service = unsafe { IOServiceGetMatchingService(0, matching) };
    if service == 0 {
        return 0;
    }
    let key = CFString::new("HIDIdleTime");
    // SAFETY: `service` is the live service found above and `key` a live
    // CFString; a null allocator means the default one.
    let raw = unsafe {
        IORegistryEntryCreateCFProperty(service, key.as_concrete_TypeRef(), std::ptr::null(), 0)
    };
    // SAFETY: releases the one reference the lookup returned; `service` is not
    // used again.
    unsafe { IOObjectRelease(service) };
    if raw.is_null() {
        return 0;
    }
    // `Create` in the name is the create rule: the reference is owned
    // and the wrapper's drop releases it.
    let nanoseconds = {
        // SAFETY: `raw` is the non-null property owned (+1) from above, wrapped
        // exactly once; HIDIdleTime is a CFNumber.
        let number = unsafe { CFNumber::wrap_under_create_rule(raw.cast()) };
        number.to_i64().unwrap_or(0)
    };
    (nanoseconds.max(0) as u64) / 1_000_000_000
}

/// Whether the screen is locked right now, per the session dictionary.
fn screen_locked() -> bool {
    // SAFETY: documented API; the dictionary is +1 and released. A missing
    // key is not-locked, the reading every unlocked session gives.
    let raw = unsafe { CGSessionCopyCurrentDictionary() };
    if raw.is_null() {
        return false;
    }
    {
        // `Copy` in the name is the create rule: owned, released on drop.
        // SAFETY: `raw` is the non-null dictionary owned (+1) from above, wrapped
        // exactly once.
        let dictionary: CFDictionary<CFString, core_foundation::base::CFType> =
            unsafe { CFDictionary::wrap_under_create_rule(raw) };
        let key = CFString::new("CGSSessionScreenIsLocked");
        // SAFETY: the dictionary and the key are both live for the call; the
        // result is borrowed from the dictionary.
        let value = unsafe {
            core_foundation_sys::dictionary::CFDictionaryGetValue(
                dictionary.as_concrete_TypeRef(),
                key.as_concrete_TypeRef().cast(),
            )
        };
        if value.is_null() {
            false
        } else {
            // The key's value is a CFBoolean, which is not a CFNumber
            // in the CF hierarchy: compare against the true singleton.
            // SAFETY: `value` is non-null and borrowed from the live dictionary,
            // which is what the get rule expects.
            unsafe { core_foundation::boolean::CFBoolean::wrap_under_get_rule(value.cast()) }.into()
        }
    }
}

/// The state and the inputs it came from, read once so a query answer and
/// its measurement evidence can never describe two different machine
/// moments. Chrome's rule: locked wins, then the machine's idle time against
/// the watch's own interval.
fn state_facts(interval_seconds: u64) -> (&'static str, u64, bool) {
    let locked = screen_locked();
    let idle = idle_seconds();
    let state = if locked {
        "locked"
    } else if idle >= interval_seconds {
        "idle"
    } else {
        "active"
    };
    (state, idle, locked)
}

fn state_for(interval_seconds: u64) -> &'static str {
    state_facts(interval_seconds).0
}

/// How long until this watch could possibly transition: the remaining time
/// to its threshold, or one second when already past it (the return to
/// active is detected within that bound, and lock transitions likewise).
fn polling_interval(watches: &HashMap<String, Watch>) -> u64 {
    let idle = idle_seconds();
    let mut nearest = 30u64;
    for watch in watches.values() {
        let remaining = watch.interval_seconds.saturating_sub(idle);
        let half = (remaining / 2).clamp(1, 30);
        nearest = nearest.min(half);
    }
    nearest
}

/// The timer chain: arms the next tick for the nearest threshold, or stops
/// entirely when nothing is watched — the dormancy rule. Generation-checked
/// so a re-armed chain replaces rather than multiplies.
fn arm_timer() {
    TIMER_GENERATION.with(|slot| {
        let mut generation = slot.borrow_mut();
        *generation += 1;
        let generation = *generation;
        let has_watches = WATCHES.with(|watches| !watches.borrow().is_empty());
        if !has_watches {
            return;
        }
        let delay = WATCHES.with(|watches| polling_interval(&watches.borrow()));
        let when = dispatch2::DispatchTime::NOW.time((delay * 1_000_000_000) as i64);
        let _ = dispatch2::DispatchQueue::main().after(when, move || {
            let current = TIMER_GENERATION.with(|slot| *slot.borrow());
            if current != generation {
                return;
            }
            tick();
            arm_timer();
        });
    });
}

/// One evaluation round: every watch whose state changed hears it through
/// the event-wake path. A dead worker that listens is woken for the
/// transition — Chrome's exact shape, and the vault-lock flow's core need.
/// The first evaluation only sets the baseline: Chrome fires on
/// transitions, and a machine already idle when the watch armed is not one.
fn tick() {
    let transitions: Vec<(String, &'static str)> = WATCHES.with(|slot| {
        let mut watches = slot.borrow_mut();
        let mut transitions = Vec::new();
        for (extension_id, watch) in watches.iter_mut() {
            let state = state_for(watch.interval_seconds);
            let Some(previous) = watch.last_state else {
                watch.last_state = Some(state);
                continue;
            };
            if previous == state {
                continue;
            }
            watch.last_state = Some(state);
            transitions.push((extension_id.clone(), state));
        }
        transitions
    });
    for (extension_id, state) in transitions {
        super::trace(&format!("idle: {extension_id} -> {state}"));
        super::local_ports::push_worker_event(&extension_id, "idle.onStateChanged", json!([state]));
    }
}

fn query_state(extension_id: &str, params: &serde_json::Value) -> serde_json::Value {
    let interval = params
        .get("detectionIntervalInSeconds")
        .and_then(nsh_core::JsonValue::as_u64)
        .unwrap_or(DEFAULT_DETECTION_SECONDS)
        .max(MIN_DETECTION_SECONDS);
    // Chrome's rule: queryState answers for the interval asked about, but
    // the machine-wide consideration is the caller's own interval — the
    // query does not register a watch.
    let (state, idle, locked) = state_facts(interval);
    let at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_millis() as u64);
    // The worker's report reaches the harness minutes after the query ran.
    // Recording the machine inputs at this exact answer is what keeps the
    // harness oracle machine-relative without comparing a stale state to a
    // final harvest-time clock. Fixture-gated inside log_measurement.
    super::native_channel::log_measurement(json!({
        "kind": "idle-query",
        "extensionId": extension_id,
        "interval": interval,
        "state": state,
        "idleSeconds": idle,
        "screenLocked": locked,
        "atMs": at_ms,
    }));
    json!({ "state": state })
}

fn set_detection_interval(extension_id: &str, params: &serde_json::Value) -> serde_json::Value {
    let interval = params
        .get("intervalInSeconds")
        .or_else(|| params.get("detectionIntervalInSeconds"))
        .and_then(nsh_core::JsonValue::as_u64)
        .unwrap_or(DEFAULT_DETECTION_SECONDS)
        .max(MIN_DETECTION_SECONDS);
    let inserted = WATCHES.with(|slot| {
        let mut watches = slot.borrow_mut();
        let watch = watches.entry(extension_id.to_owned()).or_insert(Watch {
            interval_seconds: interval,
            last_state: None,
        });
        watch.interval_seconds = interval;
        watches.len()
    });
    let _ = inserted;
    arm_timer();
    json!({ "ok": true })
}

/// The dispatcher's idle branch. `queryState` and `setDetectionInterval`
/// answer synchronously; `onStateChanged` needs no method — the watcher is
/// registered the moment an extension listens, because Chrome's semantic is
/// that listening arms detection.
pub(super) fn dispatch(
    extension_id: &str,
    method: &str,
    params: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    // Chrome exposes the namespace only with the `idle` permission declared;
    // the browser enforces the manifest itself, fail-closed — the vault-lock
    // security path must never run for an extension that never declared it.
    if !super::manifest_declares_permission(extension_id, "idle") {
        return Err("idle requires the idle permission".to_owned());
    }
    match method {
        "queryState" => Ok(query_state(extension_id, params)),
        // "watch": the shim reports listener registration so detection arms
        // without a setDetectionInterval call — Chrome fires onStateChanged
        // for listeners regardless of whether the interval was ever set.
        "setDetectionInterval" | "watch" => Ok(set_detection_interval(extension_id, params)),
        _ => Err(format!("idle.{method} is not implemented")),
    }
}

/// The machine's idle clock for the fixture status: the harness's ground
/// truth against which queryState is compared.
pub(super) fn machine_idle_seconds() -> u64 {
    idle_seconds()
}

/// The lock reading for the fixture status, same role.
pub(super) fn machine_screen_locked() -> bool {
    screen_locked()
}

/// The harness's synthetic transition: the exact push a real tick performs,
/// so the whole delivery leg (wake, queue, flush, listener) is what the
/// measurement evidences. The trigger is the only synthetic part.
pub(super) fn emit_test_transition(extension_id: &str, state: &str) -> bool {
    super::local_ports::push_worker_event(extension_id, "idle.onStateChanged", json!([state]))
}

/// Extension unload/reload ends its watch, Chrome's shape: nothing of the
/// extension outlives it.
pub(super) fn clear_for_extension(extension_id: &str) {
    WATCHES.with(|slot| {
        slot.borrow_mut().remove(extension_id);
    });
}
