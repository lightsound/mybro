//! Shim-mediated local ports: the browser-owned broker behind the shim's
//! `chrome.runtime.connect`/`onConnect` replacement, because WebKit's native
//! port layer measurably violates Chrome semantics in ways that corrupt real
//! extensions — the probe reproduced Lilo's gap 43 exactly (a message posted
//! on connect arrives twice), and Lilo additionally measured drop-on-connect
//! (gap 18), spurious disconnects when the worker itself listens (gap 60)
//! and cross-process channel-id collisions (gap 89). The broker implements
//! Chrome's star topology directly: the opener's messages fan out to every
//! receiving end, a receiver's messages go to the opener only, and a port
//! dies when its opener or its last receiver goes. Content-script ports are
//! out of scope: no magic channel exists there (connectNative is correctly
//! absent, matching Chrome), so they stay native exactly as Lilo leaves them.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use super::native_channel;

struct LocalPort {
    /// The opener's channel key; the port dies with it.
    opener: usize,
    /// Channel keys of the receiving ends, opener excluded.
    receivers: HashSet<usize>,
    /// Set while a worker wake is in flight for this port: the opener's
    /// messages queue behind the onConnect in the worker-bound ordered
    /// queue, and the worker becomes a receiver when its channel flushes.
    worker_pending: bool,
}

thread_local! {
    static PORTS: RefCell<HashMap<String, LocalPort>> = RefCell::new(HashMap::new());
    /// Port ids per extension whose worker wake is still in flight, so the
    /// handshake flush knows which ports the rejoined worker receives.
    static PENDING_WORKER_PORTS: RefCell<HashMap<String, Vec<String>>> = RefCell::new(HashMap::new());
    /// The worker's reported listener events per extension, remembered past
    /// any single channel's life: a suspended worker re-registers the same
    /// listeners when it next runs, so the report honestly outlives the
    /// connection it arrived on. Page listeners are never persisted — a page
    /// whose channel died is gone.
    static WORKER_LISTENERS: RefCell<HashMap<String, HashSet<String>>> = RefCell::new(HashMap::new());
    /// Events bound for a worker whose wake is in flight: the connect that
    /// triggered the wake and every port message behind it, in order, flushed
    /// when the worker's channel handshakes. Ordering is the whole point —
    /// a single ordered queue is the only correct shape.
    static PENDING_WORKER_EVENTS: RefCell<HashMap<String, Vec<serde_json::Value>>> = RefCell::new(HashMap::new());
    /// Extensions whose wake retry chain is running: one chain each, so a
    /// second push while one supervises never multiplies timers.
    static WAKE_RETRIES: RefCell<HashSet<String>> = RefCell::new(HashSet::new());
}

fn log_port(event: &str) {
    native_channel::trace(&format!("local_ports: {event}"));
}

/// Records a context's runtime-event listener report. The worker's report
/// additionally persists per extension for the wake path.
pub(super) fn report_listeners(
    key: usize,
    extension_id: &str,
    role: Option<&str>,
    events: &[String],
) {
    log_port(&format!(
        "report_listeners key={key} ext={extension_id} role={role:?} events={events:?}"
    ));
    native_channel::set_channel_listeners(key, events);
    if role == Some("worker") {
        WORKER_LISTENERS.with(|slot| {
            slot.borrow_mut()
                .insert(extension_id.to_owned(), events.iter().cloned().collect());
        });
    }
}

fn channel_listening(key: usize, event: &str) -> bool {
    native_channel::channel_has_listener(key, event)
}

/// Pushes a namespace event to the extension's worker in Chrome's event-wake
/// shape: a live listening worker is sent it straight, a dead one that ever
/// reported the listener is woken through the same load+queue machinery port
/// events use (the report persists per extension exactly for this), and one
/// that never reported is not woken — Chrome does not wake for listeners
/// that do not exist. `event` is the dotted `namespace.event` the shim's
/// dispatch keys on; `args` is the positional array its listeners spread.
/// False when nothing live or wakeable took it, so the caller can tell a
/// delivered press from one nobody heard.
pub(super) fn push_worker_event(extension_id: &str, event: &str, args: serde_json::Value) -> bool {
    // Entry tracing exists because run 3 of the webNavigation measurement
    // showed the press intake logging its line and then nothing — every
    // branch below logs except the live-worker one, so a silent push is
    // indistinguishable from a push that never ran without these.
    log_port(&format!("push_worker_event {event}: entered"));
    let Some((namespace, name)) = event.split_once('.') else {
        return false;
    };
    let envelope = serde_json::json!({
        "namespace": namespace,
        "event": name,
        "args": args,
    });
    if let Some(key) = live_worker_key(extension_id) {
        if channel_listening(key, event) {
            log_port(&format!(
                "push_worker_event {event}: live-worker send key={key}"
            ));
            return send_envelope(key, envelope);
        }
        log_port(&format!(
            "push_worker_event {event}: live worker not listening"
        ));
        return false;
    }
    let reported = WORKER_LISTENERS.with(|slot| {
        slot.borrow()
            .get(extension_id)
            .is_some_and(|events| events.contains(event))
    });
    if !reported {
        log_port(&format!("push_worker_event {event}: never reported"));
        return false;
    }
    if super::load_background_content(extension_id) {
        // Lilo's measured wake sequence, replacing the harness-falsified
        // retry chain: the nudge revives a zombie through its own surviving
        // process (memory kept), the load starts a truly dead worker, and
        // exactly one verification later kills the process in place if
        // neither reached it. Rapid retries measured strictly harmful —
        // every loadBackgroundContent on a running background restarts
        // WebKit's idle-unload countdown (Lilo's documented behavior), so a
        // poked zombie never dies: run 4 of the M7 harness retried thirty
        // times in thirty seconds with not one handshake.
        super::nudge_worker(extension_id);
        enqueue_worker_event(extension_id, envelope);
        supervise_wake(extension_id);
        log_port(&format!("push_worker_event {event}: nudged+load queued"));
        return true;
    }
    log_port(&format!("push_worker_event {event}: load unavailable"));
    false
}

/// The zombie-window bridge, harness-measured in run 2 of the M7 harness:
/// the idle-close protocol makes the worker's death observable, but WebKit
/// keeps the worker object alive briefly after the channel closes, and
/// loadBackgroundContent on a worker WebKit still considers running is a
/// no-op — a press landing 145 ms after the close never started anything.
/// The reaper finishes within seconds (the M5 lifetime wake at +12 s
/// always worked), so the wake retries while the queue holds unflushed
/// events: the handshake emptying the queue is exactly the condition that
/// stops the chain, and a queue flushed for any other reason (the
/// extension unloading) ends it the same way. One chain per extension —
/// the in-flight flag is the difference between supervision and a timer
/// multiplication bug.
/// One verification per wake, Lilo's ensureResponsive shape scaled to the
/// push path: the nudge reconnects inside ~100 ms when the zombie lives, so
/// 2.5 s of silence means neither it nor the load reached a worker, and the
/// process is wedged in the state WebKit keeps reporting as loaded. Killing
/// the background content process is the one signal that makes WebKit drop
/// it — then the final load starts fresh, in the same context, with session
/// storage surviving. No third chance: a worker that still does not connect
/// keeps its events queued for the next wake, and the harness records the
/// boundary rather than the browser pretending. The in-flight set keeps one
/// verification per extension no matter how many events queue behind it.
fn supervise_wake(extension_id: &str) {
    let inserted = WAKE_RETRIES.with(|slot| slot.borrow_mut().insert(extension_id.to_owned()));
    if !inserted {
        return;
    }
    let extension_id = extension_id.to_owned();
    let _ = dispatch2::DispatchQueue::main().after(
        dispatch2::DispatchTime::NOW.time(2_500_000_000),
        move || {
            WAKE_RETRIES.with(|slot| {
                slot.borrow_mut().remove(&extension_id);
            });
            if live_worker_key(&extension_id).is_some() {
                log_port(&format!(
                    "supervise_wake {extension_id}: worker connected, no kill"
                ));
                return;
            }
            let still_queued = PENDING_WORKER_EVENTS.with(|slot| {
                slot.borrow()
                    .get(&extension_id)
                    .is_some_and(|events| !events.is_empty())
            });
            if !still_queued {
                return;
            }
            // Lilo's loadStartedAt guard, translated: a load genuinely in
            // flight is a booting worker, and killing it mid-evaluation
            // segfaults the process — the verification exists only for the
            // wedged zombie, whose load answered inside milliseconds.
            if super::background_load_in_flight(&extension_id) {
                log_port(&format!(
                    "supervise_wake {extension_id}: load in flight, no kill"
                ));
                return;
            }
            let killed = super::kill_background_process(&extension_id);
            log_port(&format!(
                "supervise_wake {extension_id}: kill={killed}, reloading"
            ));
            super::load_background_content(&extension_id);
        },
    );
}

fn enqueue_worker_event(extension_id: &str, envelope: serde_json::Value) {
    PENDING_WORKER_EVENTS.with(|slot| {
        slot.borrow_mut()
            .entry(extension_id.to_owned())
            .or_default()
            .push(envelope);
    });
}

// The channel contract: `args` is the positional array the shim's dispatch
// spreads into listener arguments — every port event carries exactly one
// payload object, so each envelope wraps it. An object-shaped args would
// silently drop the event: the shim spreads arrays only.
fn connect_envelope(
    port_id: &str,
    name: &str,
    extension_id: &str,
    sender_url: Option<&str>,
) -> serde_json::Value {
    serde_json::json!({
        "namespace": "runtime",
        "event": "onConnect",
        "args": [{
            "portId": port_id,
            "name": name,
            "sender": {
                "id": extension_id,
                "url": sender_url,
            },
        }],
    })
}

fn message_envelope(port_id: &str, message: &serde_json::Value) -> serde_json::Value {
    serde_json::json!({
        "namespace": "runtime",
        "event": "portMessage",
        "args": [{ "portId": port_id, "message": message }],
    })
}

fn disconnect_envelope(port_id: &str) -> serde_json::Value {
    serde_json::json!({
        "namespace": "runtime",
        "event": "portDisconnect",
        "args": [{ "portId": port_id }],
    })
}

fn send_envelope(key: usize, envelope: serde_json::Value) -> bool {
    native_channel::send_event_on_channel(key, envelope)
}

/// Flushes the worker-bound queue when its channel handshakes: every port
/// whose wake produced the queue gains the worker as a receiver, then the
/// events go in arrival order — onConnect strictly before the messages the
/// opener posted meanwhile.
pub(super) fn worker_channel_ready(key: usize, extension_id: &str) {
    let port_ids = PENDING_WORKER_PORTS.with(|slot| slot.borrow_mut().remove(extension_id));
    if let Some(port_ids) = port_ids {
        PORTS.with(|slot| {
            let mut ports = slot.borrow_mut();
            for port_id in port_ids {
                if let Some(port) = ports.get_mut(&port_id) {
                    port.receivers.insert(key);
                    port.worker_pending = false;
                }
            }
        });
    }
    let pending = PENDING_WORKER_EVENTS.with(|slot| slot.borrow_mut().remove(extension_id));
    let Some(pending) = pending else {
        return;
    };
    log_port(&format!("flushing {} pending worker events", pending.len()));
    for envelope in pending {
        if !send_envelope(key, envelope) {
            return;
        }
    }
}

fn live_worker_key(extension_id: &str) -> Option<usize> {
    native_channel::find_channel(extension_id, Some("worker"))
}

/// Handles the shim's runtime.connect: finds the extension's contexts
/// listening to runtime.onConnect (opener excluded), delivers each the
/// onConnect event over its channel, and answers the opener's call with
/// whether any receiver exists — Chrome's `Receiving end does not exist`
/// shape otherwise. A worker that reported onConnect but whose channel is
/// dead is woken through WebKit's loadBackgroundContent, with its events
/// queued until the channel handshake.
pub(super) fn connect(
    opener: usize,
    extension_id: &str,
    port_id: &str,
    name: &str,
    sender_url: Option<&str>,
) -> serde_json::Value {
    let envelope = connect_envelope(port_id, name, extension_id, sender_url);

    let scan: Vec<(usize, bool, bool)> = native_channel::channels_of_extension(extension_id)
        .into_iter()
        .map(|key| {
            (
                key,
                key == opener,
                channel_listening(key, "runtime.onConnect"),
            )
        })
        .collect();
    log_port(&format!(
        "connect scan ext={extension_id} opener={opener} candidates={scan:?}"
    ));
    let receivers: HashSet<usize> = scan
        .iter()
        .filter(|(_, is_opener, listening)| !is_opener && *listening)
        .map(|(key, _, _)| *key)
        .collect();

    // A worker that never ran has reported nothing: the missing report is
    // not authoritative, so the wake decision treats it as listening (Lilo's
    // measured shape — an unreported worker hears every port and declines
    // what it does not take) but only when background content exists at
    // all. Once a report exists it is authoritative either way.
    let worker_report = WORKER_LISTENERS.with(|slot| slot.borrow().get(extension_id).cloned());
    let worker_expected = match worker_report {
        Some(events) => events.contains("runtime.onConnect"),
        None => super::has_background_content(extension_id),
    };
    let worker_wakes = live_worker_key(extension_id).is_none()
        && worker_expected
        && super::load_background_content(extension_id);

    if receivers.is_empty() && !worker_wakes {
        log_port("connect refused: no receiver");
        return serde_json::json!({ "failed": "Receiving end does not exist" });
    }

    let mut delivered = HashSet::new();
    for key in receivers.iter() {
        if send_envelope(*key, envelope.clone()) {
            delivered.insert(*key);
        }
    }
    if worker_wakes {
        // The same zombie window the push path measures applies to connects:
        // a popup opening seconds after the worker's idle close otherwise
        // wedges exactly the way run 4 measured. Nudge first — a revived
        // worker keeps its memory, which for a connecting user interface is
        // the difference between the vault still unlocked and a cold start.
        super::nudge_worker(extension_id);
        enqueue_worker_event(extension_id, envelope);
        PENDING_WORKER_PORTS.with(|slot| {
            slot.borrow_mut()
                .entry(extension_id.to_owned())
                .or_default()
                .push(port_id.to_owned());
        });
        supervise_wake(extension_id);
    }
    let delivered_count = delivered.len();
    PORTS.with(|slot| {
        slot.borrow_mut().insert(
            port_id.to_owned(),
            LocalPort {
                opener,
                receivers: delivered,
                worker_pending: worker_wakes,
            },
        );
    });
    log_port(&format!(
        "port {port_id} open: {delivered_count} immediate receivers, worker wake {worker_wakes}"
    ));
    serde_json::json!({ "ok": true })
}

/// Relays one port message along Chrome's star topology: the opener's
/// messages fan out to every receiver, a receiver's go to the opener only.
/// While a worker wake is in flight the opener's messages join the ordered
/// worker-bound queue instead; ends whose channels died prune out.
pub(super) fn port_message(
    sender: usize,
    extension_id: &str,
    port_id: &str,
    message: &serde_json::Value,
) {
    let state = PORTS.with(|slot| {
        slot.borrow()
            .get(port_id)
            .map(|port| (port.opener, port.receivers.clone(), port.worker_pending))
    });
    let Some((opener, receivers, worker_pending)) = state else {
        return;
    };
    let envelope = message_envelope(port_id, message);
    if sender == opener && worker_pending {
        enqueue_worker_event(extension_id, envelope);
        return;
    }
    let targets: Vec<usize> = if sender == opener {
        receivers.iter().copied().collect()
    } else {
        vec![opener]
    };
    let mut dead = Vec::new();
    for target in targets {
        if !send_envelope(target, envelope.clone()) {
            dead.push(target);
        }
    }
    if !dead.is_empty() {
        prune_dead_ends(port_id, &dead);
    }
}

/// A context's own disconnect(): opener loss ends the port for every
/// receiver; receiver loss ends it for the opener only once the last
/// receiver is gone — Chrome's teardown shape.
pub(super) fn port_disconnect(port_id: &str, initiated_by: usize) {
    let state = PORTS.with(|slot| {
        slot.borrow()
            .get(port_id)
            .map(|port| (port.opener, port.receivers.clone()))
    });
    let Some((opener, receivers)) = state else {
        return;
    };
    if initiated_by == opener {
        PORTS.with(|slot| {
            slot.borrow_mut().remove(port_id);
        });
        let envelope = disconnect_envelope(port_id);
        for receiver in receivers.iter() {
            send_envelope(*receiver, envelope.clone());
        }
        return;
    }
    prune_dead_ends(port_id, &[initiated_by]);
}

/// Channel-death teardown: a dead opener ends the port for every receiver,
/// a dead receiver prunes out — the worker's death included, because Chrome
/// disconnects a stopped worker's ports rather than freezing them.
pub(super) fn channel_died(dead_key: usize) {
    let affected: Vec<(String, usize)> = PORTS.with(|slot| {
        slot.borrow()
            .iter()
            .filter(|(_, port)| port.opener == dead_key || port.receivers.contains(&dead_key))
            .map(|(id, port)| (id.clone(), port.opener))
            .collect()
    });
    for (port_id, opener) in affected {
        if opener == dead_key {
            port_disconnect(&port_id, dead_key);
        } else {
            prune_dead_ends(&port_id, &[dead_key]);
        }
    }
}

fn prune_dead_ends(port_id: &str, dead: &[usize]) {
    let outcome = PORTS.with(|slot| {
        let mut ports = slot.borrow_mut();
        let port = ports.get_mut(port_id)?;
        for key in dead {
            port.receivers.remove(key);
        }
        if port.receivers.is_empty() && !port.worker_pending {
            let opener = port.opener;
            ports.remove(port_id);
            Some(opener)
        } else {
            None
        }
    });
    if let Some(opener) = outcome {
        send_envelope(opener, disconnect_envelope(port_id));
    }
}
