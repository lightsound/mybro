//! The magic native channel: the browser-owned end of the shim's
//! `chrome.runtime.connectNative("app.mybro.channel")` port, following
//! Lilo's measured design. WebKit exposes connectNative only when the
//! nativeMessaging permission is granted, so chrome-route contexts receive
//! an internal grant at load; every use is still browser-mediated — the
//! reserved host is answered by this dispatcher, and real native hosts are
//! refused (their mediation is M8). The consent surface is unchanged: the
//! grant adds no capability beyond what the dispatcher itself implements.

use std::cell::RefCell;
use std::collections::HashMap;

use block2::RcBlock;
use objc2::{msg_send, rc::Retained, runtime::AnyObject};
use objc2_foundation::{NSData, NSError, NSJSONSerialization, NSString};

const CHANNEL_HOST: &str = "app.mybro.channel";

/// The longest start of `text` that fits in `max` bytes and ends between
/// characters. Extension data is UTF-8 of any script, and cutting it by a
/// bare byte count panics when the count falls inside a character.
fn prefix(text: &str, max: usize) -> &str {
    text.get(..text.floor_char_boundary(max)).unwrap_or(text)
}

/// Spike diagnostics: a file trace independent of the thread-local channel
/// log, so it stays visible no matter which thread a reader lands on. Like
/// the log it exists only in fixture mode: the channel carries extension
/// data that must never be observable in production.
pub(crate) fn trace(event: &str) {
    use std::io::Write as _;
    if !super::test_fixture_configured() {
        return;
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or_default(|d| d.as_secs_f64());
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open("/tmp/mybro-channel-trace.log")
    {
        let _ = writeln!(
            file,
            "{stamp:.3} [{:?}] {event}",
            std::thread::current().id()
        );
    }
}

struct ChannelState {
    port: Retained<AnyObject>,
    extension_id: String,
    tag: Option<f64>,
    role: Option<String>,
    /// Runtime events this context reported listeners for (the shim reports
    /// on every change); the local-port broker delivers by them.
    listeners: std::collections::HashSet<String>,
    /// Whether this channel's first listener report arrived at all.
    listeners_reported: bool,
    /// Whether the newest report describes a settled worker boot. Early worker
    /// reports can be empty merely because the vendor file has not reached its
    /// registrations yet; only a settled report is authoritative absence.
    listeners_boot_complete: bool,
}

thread_local! {
    static CHANNELS: RefCell<HashMap<usize, ChannelState>> = RefCell::new(HashMap::new());
    /// The channel key of each extension's current worker generation: the
    /// channel the newest worker handshake arrived on. This is the only
    /// honest worker identity — WebKit can evaluate a replacement worker in
    /// a surviving process where it rides a previous generation's still-open
    /// port rather than a freshly connected one (measured in the round-7
    /// press-wake run: the post-kill in-place boot handshook on the
    /// install-generation's channel key, which a naive scan of the channel
    /// table can never distinguish from the accumulated zombie entries of
    /// dead generations). Zombie channels never close, so the table holds
    /// one worker-role entry per dead generation and any iteration-order
    /// pick among them is a coin flip against liveness.
    static CURRENT_WORKER: RefCell<HashMap<String, usize>> = RefCell::new(HashMap::new());
    /// Event envelopes for ports WebKit connected but whose shim handshake
    /// has not arrived yet. The tag needed by the client's foreign-collision
    /// filter exists only in that handshake; sending before it would make
    /// the receiver drop the envelope, so the browser holds FIFO order here.
    static PENDING_CHANNEL_EVENTS: RefCell<HashMap<usize, Vec<serde_json::Value>>> =
        RefCell::new(HashMap::new());
}

/// Measured in the run9-run15 harvest investigation: as a `thread_local`,
/// the log was invisible-or-partial depending on which thread the status
/// reader landed on — reads in one run oscillated 170 → 0 → 228 entries
/// while writes grew monotonically on the main thread. The log is
/// measurement infrastructure only (fixture-gated below, never recording in
/// production), so it lives in one process-wide slot behind a mutex instead:
/// any thread's write is visible to any thread's read, and the lock is never
/// contended in production because nothing is recorded there at all.
static CHANNEL_LOG: std::sync::Mutex<Vec<serde_json::Value>> = std::sync::Mutex::new(Vec::new());

/// Channel keys are synthetic serials, never port addresses: a disconnect
/// and its reconnect can reuse the freed object's address within one turn,
/// and a pointer key then collides the new registration into the old one's
/// teardown — measured shape of the chrome-fixed7 churn, where the fresh
/// worker channel and its replacement shared one key.
static NEXT_CHANNEL_KEY: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(1);

/// The harness-visible channel log is measurement infrastructure and exists
/// only in fixture mode: in production the channel carries extension data
/// that must never be observable, so nothing is recorded at all.
fn log_channel(entry: serde_json::Value) {
    if !super::test_fixture_configured() {
        trace(&format!(
            "log-skipped-ungated kind={}",
            entry.get("kind").and_then(|v| v.as_str()).unwrap_or("?")
        ));
        return;
    }
    let kind = entry
        .get("kind")
        .and_then(|v| v.as_str())
        .unwrap_or("?")
        .to_owned();
    let is_echo = entry
        .get("params")
        .and_then(|v| v.as_str())
        .is_some_and(|p| p.contains("worker-offscreen"));
    // Measured in the run5-run8 silence investigation: a 100-entry cap
    // evicts the worker measurement echoes (they land seconds into the
    // run) under the later messaging/lifetime traffic long before the
    // harvest reads the log, making live workers look silent. The log
    // exists only in fixture mode, so the memory cost of a larger bound
    // is measurement-only; eviction stays as a runaway guard.
    let len = {
        let mut log = CHANNEL_LOG
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if log.len() >= 4000 {
            log.remove(0);
        }
        log.push(entry);
        log.len()
    };
    if is_echo || kind == "call" {
        trace(&format!("log-written len={len} kind={kind} echo={is_echo}"));
    }
}

/// Adds a concise browser-owned measurement event to the same fixture-gated
/// log the harness already reads. Local-port recovery evidence must cross in
/// this log because the harness process cannot read the trace file; this is
/// still measurement infrastructure only and records nothing outside fixture
/// mode.
pub(super) fn log_measurement(entry: serde_json::Value) {
    log_channel(entry);
}

pub(super) fn channel_log_json() -> serde_json::Value {
    let log = CHANNEL_LOG
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    serde_json::Value::Array(log.clone())
}

/// The length alone, for cross-checking the harvest against the write trace.
pub(super) fn channel_log_len() -> usize {
    CHANNEL_LOG
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .len()
}

/// Records the listener report of one channel (the shim re-reports on
/// every change; the newest report replaces, never merges).
pub(super) fn set_channel_listeners(key: usize, events: &[String], boot_complete: bool) {
    CHANNELS.with(|slot| {
        if let Some(state) = slot.borrow_mut().get_mut(&key) {
            state.listeners = events.iter().cloned().collect();
            state.listeners_reported = true;
            state.listeners_boot_complete = boot_complete;
        }
    });
}

pub(super) fn channel_listeners_settled(key: usize) -> bool {
    CHANNELS.with(|slot| {
        slot.borrow()
            .get(&key)
            .is_some_and(|state| state.listeners_reported && state.listeners_boot_complete)
    })
}

pub(super) fn channel_has_listener(key: usize, event: &str) -> bool {
    CHANNELS.with(|slot| {
        slot.borrow()
            .get(&key)
            .is_some_and(|state| state.listeners.contains(event))
    })
}

/// The channel's handshaken role, if any. Role is generation identity, not
/// liveness: a superseded worker generation's entry keeps `Some("worker")`
/// until the port itself disconnects, which in the zombie shape is never.
pub(super) fn channel_role(key: usize) -> Option<String> {
    CHANNELS.with(|slot| slot.borrow().get(&key).and_then(|state| state.role.clone()))
}

/// Pushes an event envelope to one channel: the shim's event dispatch reads
/// the `events` array, single-envelope-per-send (batching is a latency
/// tradeoff the spike does not need). False when the channel is gone.
pub(super) fn send_event_on_channel(key: usize, envelope: serde_json::Value) -> bool {
    // The send crosses into WebKit while channel messages can arrive
    // reentrantly; never hold the map borrow across it.
    let target = CHANNELS.with(|slot| {
        slot.borrow()
            .get(&key)
            .map(|state| (state.port.clone(), state.tag))
    });
    let Some((port, tag)) = target else {
        return false;
    };
    if tag.is_none() {
        PENDING_CHANNEL_EVENTS.with(|slot| {
            slot.borrow_mut().entry(key).or_default().push(envelope);
        });
        return true;
    }
    let mut body = serde_json::Map::new();
    body.insert(
        "events".to_owned(),
        serde_json::Value::Array(vec![envelope]),
    );
    send_on_port(key, &port, tag, body);
    true
}

/// The channel key of this extension's live context of one role, if
/// connected — the worker lookup the broker's wake decision is built on.
/// The current worker generation's channel key: the channel the newest
/// worker handshake arrived on, cleared when that channel genuinely
/// disconnects. Unlike a table scan this never resolves to a superseded
/// generation's zombie entry, because only a live evaluation can handshake.
pub(super) fn current_worker_key(extension_id: &str) -> Option<usize> {
    CURRENT_WORKER.with(|slot| slot.borrow().get(extension_id).copied())
}

pub(super) fn channels_of_extension(extension_id: &str) -> Vec<usize> {
    CHANNELS.with(|slot| {
        slot.borrow()
            .iter()
            .filter_map(|(key, state)| (state.extension_id == extension_id).then_some(*key))
            .collect()
    })
}

fn json_to_objc(value: &serde_json::Value) -> Option<Retained<AnyObject>> {
    let text = serde_json::to_string(value).ok()?;
    let data = NSData::from_vec(text.into_bytes());
    // Documented NSJSONSerialization parse of JSON this process just
    // serialized; fragments are never produced by serde_json::to_string of a
    // Value, so the default reading options suffice.
    NSJSONSerialization::JSONObjectWithData_options_error(
        &data,
        objc2_foundation::NSJSONReadingOptions(0),
    )
    .ok()
}

fn objc_to_json(object: *mut AnyObject) -> Option<serde_json::Value> {
    if object.is_null() {
        return None;
    }
    // SAFETY: `object` is a live autoreleased message object vended by WebKit
    // for the duration of the handler call.
    let object = unsafe { &*object };
    // SAFETY: `object` is the live object borrowed above; the class method only
    // inspects it.
    if !unsafe { NSJSONSerialization::isValidJSONObject(object) } {
        // A bare string/number message is valid in the native-messaging
        // contract but not a valid top-level JSON object for
        // NSJSONSerialization; wrap it.
        return Some(serde_json::Value::Null);
    }
    // SAFETY: `object` was validated as a JSON object graph just above, which
    // is this method's precondition.
    let data = unsafe {
        NSJSONSerialization::dataWithJSONObject_options_error(
            object,
            objc2_foundation::NSJSONWritingOptions(0),
        )
    }
    .ok()?;
    serde_json::from_slice(&data.to_vec()).ok()
}

/// Replies on one channel port with the envelope the shim expects: the
/// per-context tag stamp the client drops foreign-collided messages with
/// (WebKit numbers ports per process; Lilo measured the collision).
fn send_on_port(
    key: usize,
    port: &AnyObject,
    tag: Option<f64>,
    mut body: serde_json::Map<String, serde_json::Value>,
) {
    if let Some(tag) = tag {
        body.insert(
            "mybroChannel".to_owned(),
            serde_json::Value::Number(
                serde_json::Number::from_f64(tag).unwrap_or_else(|| serde_json::Number::from(0)),
            ),
        );
    }
    let Some(object) = json_to_objc(&serde_json::Value::Object(body)) else {
        return;
    };
    // The completion is the worker-liveness instrument: a send into a
    // suspended worker's port fails rather than black-holing only if WebKit
    // reports it, and the error text is the evidence. The port key is copied
    // before the send so the trace line attributes the failure to its
    // channel even after the map entry is gone.
    let completion = RcBlock::new(move |error: *mut AnyObject| {
        if error.is_null() {
            return;
        }
        // SAFETY: `error` is not null here, and the completion vends a live
        // NSError for its duration.
        let error = unsafe { &*error };
        // SAFETY: localizedDescription is NSError's documented property.
        let description: Option<Retained<NSString>> =
            unsafe { msg_send![error, localizedDescription] };
        let text = description.map_or_default(|d| d.to_string());
        trace(&format!("send_on_port: completion error key={key}: {text}"));
    });
    trace("send_on_port: sending reply");
    // SAFETY: `port` is a live WKWebExtensionMessagePort and `object` a
    // JSON-serializable object graph, per the documented sendMessage
    // contract; the block matches the documented (NSError *) completion.
    unsafe {
        let _: () = msg_send![port, sendMessage: &*object, completionHandler: &*completion];
    }
    trace("send_on_port: sendMessage returned");
}

fn dispatch_message(key: usize, message: &serde_json::Value) {
    let Some(object) = message.as_object() else {
        return;
    };
    // The handshake carries no id: it names the context's role and tag.
    if object.get("id").is_none() {
        if !(object.get("role").is_some() && object.get("tag").is_some()) {
            log_channel(serde_json::json!({
                "kind": "unrecognized",
                "keys": object.keys().collect::<Vec<_>>(),
            }));
        }
        if let (Some(role), Some(tag)) = (
            object.get("role").and_then(|v| v.as_str()),
            object.get("tag").and_then(nsh_core::JsonValue::as_f64),
        ) {
            let extension_id = CHANNELS.with(|slot| {
                let mut borrowed = slot.borrow_mut();
                if let Some(state) = borrowed.get_mut(&key) {
                    state.role = Some(role.to_owned());
                    state.tag = Some(tag);
                }
                borrowed.get(&key).map(|state| state.extension_id.clone())
            });
            let queued = PENDING_CHANNEL_EVENTS
                .with(|slot| slot.borrow_mut().remove(&key).unwrap_or_default());
            for envelope in queued {
                send_event_on_channel(key, envelope);
            }
            log_channel(serde_json::json!({
                "kind": "handshake",
                "extensionId": extension_id,
                "role": role,
            }));
            trace(&format!("handshake key={key} role={role}"));
            if role == "worker" {
                super::local_ports::note_worker_inbound(key);
            }
            if role == "worker"
                && let Some(extension_id) = extension_id.as_deref()
            {
                CURRENT_WORKER.with(|slot| {
                    slot.borrow_mut().insert(extension_id.to_owned(), key);
                });
                // A new worker generation supersedes every older worker
                // channel of the same extension. The sweep adjudicates the
                // older generation's ports dead — but the channel entries
                // themselves stay: WebKit's zombie window keeps a dead
                // generation's process — and so its message port — alive
                // indefinitely, and a replacement evaluated in that
                // surviving process can ride the older port again (measured
                // in the round-7 press-wake run, where the post-kill boot
                // handshook on the install generation's swept key and was
                // invisible to every verification because the entry was
                // gone). Worker identity comes from CURRENT_WORKER instead
                // of a table scan, so the retained corpses are inert.
                let stale = CHANNELS.with(|slot| {
                    let borrowed = slot.borrow();
                    let stale: Vec<usize> = borrowed
                        .iter()
                        .filter_map(|(other_key, state)| {
                            (*other_key != key
                                && state.extension_id == extension_id
                                && state.role.as_deref() == Some("worker"))
                            .then_some(*other_key)
                        })
                        .collect();
                    for other_key in &stale {
                        PENDING_CHANNEL_EVENTS.with(|slot| {
                            slot.borrow_mut().remove(other_key);
                        });
                        trace(&format!(
                            "superseded worker channel key={other_key} by key={key}"
                        ));
                    }
                    stale
                });
                // Supersede is death adjudication: the older generation's
                // ports must die with it exactly as if its channel had
                // closed, or pages stay connected to a corpse (Chrome
                // disconnects a stopped worker's ports rather than freezing
                // them). channel_died borrows CHANNELS itself, so it runs
                // outside the sweep's borrow.
                for other_key in stale {
                    super::local_ports::channel_died(other_key);
                }
                super::local_ports::worker_channel_ready(key, extension_id);
            }
        }
        return;
    }
    let Some(id) = object.get("id").and_then(nsh_core::JsonValue::as_f64) else {
        return;
    };
    let namespace = object
        .get("namespace")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let method = object.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let params = object
        .get("params")
        .cloned()
        .unwrap_or(serde_json::Value::Null);

    let params_text = serde_json::to_string(&params).unwrap_or_default();
    let extension_id = CHANNELS.with(|slot| {
        slot.borrow()
            .get(&key)
            .map(|state| state.extension_id.clone())
    });
    trace(&format!(
        "dispatch key={key} ns={namespace} method={method} params={}",
        prefix(&params_text, 160)
    ));
    log_channel(serde_json::json!({
        "kind": "call",
        "extensionId": extension_id,
        "namespace": namespace,
        "method": method,
        "params": if params_text.len() > 8192 { format!("{}…", prefix(&params_text, 8192)) } else { params_text },
    }));
    // Dispatch visibility for the echo-loss investigation: the raw port
    // traffic is already traced, this names what each inbound message was.

    // The borrow ends before dispatch: broker calls re-enter CHANNELS
    // (reportListeners writes listener state; connect may push events through
    // a channel), so holding it across the match is a reentrant-borrow panic.
    let channel_info = CHANNELS.with(|slot| {
        slot.borrow()
            .get(&key)
            .map(|state| (state.extension_id.clone(), state.role.clone()))
    });
    let (result, error) = match channel_info {
        None => (None, Some("the channel is not registered".to_owned())),
        Some((extension_id, role)) => {
            if role.as_deref() == Some("worker") {
                super::local_ports::note_worker_inbound(key);
            }
            if namespace == "offscreen" {
                // The offscreen surface owns its replies end to end because
                // createDocument answers at navigation completion, long past
                // this dispatch; the module's sync methods ride the same
                // reply path so exactly one shape exists.
                super::offscreen::dispatch(key, &extension_id, method, &params, id);
                return;
            }
            match (namespace, method) {
                ("mybro", "pong") => {
                    let token = params.get("token").and_then(|v| v.as_str()).unwrap_or("");
                    super::local_ports::worker_pong(key, &extension_id, token);
                    (Some(serde_json::json!({ "ok": true })), None)
                }
                ("mybro", "echo") => (
                    Some(serde_json::json!({
                        "echo": params,
                        "extensionId": extension_id,
                        "role": role,
                        "native": "mybro",
                    })),
                    None,
                ),
                ("runtime", "getContexts") => (
                    Some(super::runtime_survey::contexts_json(&extension_id)),
                    None,
                ),
                ("runtime", "reportListeners") => {
                    let events = params
                        .get("events")
                        .and_then(|events| events.as_array())
                        .map_or_default(|events| {
                            events
                                .iter()
                                .filter_map(|event| event.as_str().map(str::to_owned))
                                .collect::<Vec<_>>()
                        });
                    let boot_complete = params
                        .get("bootComplete")
                        .and_then(nsh_core::JsonValue::as_bool)
                        .unwrap_or_else(|| role.as_deref() != Some("worker"));
                    super::local_ports::report_listeners(
                        key,
                        &extension_id,
                        role.as_deref(),
                        &events,
                        boot_complete,
                    );
                    (Some(serde_json::json!({ "ok": true })), None)
                }
                ("runtime", "connect") => {
                    let port_id = params.get("portId").and_then(|v| v.as_str()).unwrap_or("");
                    let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
                    let sender_url = params.get("senderUrl").and_then(|v| v.as_str());
                    let for_message = params
                        .get("forMessage")
                        .and_then(nsh_core::JsonValue::as_bool)
                        .unwrap_or(false);
                    (
                        Some(super::local_ports::connect(
                            key,
                            &extension_id,
                            port_id,
                            name,
                            sender_url,
                            for_message,
                        )),
                        None,
                    )
                }
                ("runtime", "portMessage") => {
                    let port_id = params.get("portId").and_then(|v| v.as_str()).unwrap_or("");
                    let message = params
                        .get("message")
                        .cloned()
                        .unwrap_or(serde_json::Value::Null);
                    super::local_ports::port_message(key, &extension_id, port_id, &message);
                    (Some(serde_json::json!({ "ok": true })), None)
                }
                ("runtime", "portDisconnect") => {
                    let port_id = params.get("portId").and_then(|v| v.as_str()).unwrap_or("");
                    super::local_ports::port_disconnect(port_id, key);
                    (Some(serde_json::json!({ "ok": true })), None)
                }
                ("runtime", "workerIdle") => {
                    // The reporting context's own channel closes regardless of
                    // role: only a worker ever sends this, and a page sending it
                    // closes nothing but its own channel — self-inflicted and
                    // indistinguishable from the page disconnecting itself.
                    close_channel(key);
                    (Some(serde_json::json!({ "ok": true })), None)
                }
                _ if namespace == "idle" => {
                    match super::idle::dispatch(&extension_id, method, &params) {
                        Ok(value) => (Some(value), None),
                        Err(error) => (None, Some(error)),
                    }
                }
                _ if namespace == "notifications" => {
                    match super::notifications::dispatch(&extension_id, method, &params) {
                        Ok(value) => (Some(value), None),
                        Err(error) => (None, Some(error)),
                    }
                }
                _ => (
                    None,
                    Some(format!("{namespace}.{method} is not implemented")),
                ),
            }
        }
    };

    let target = CHANNELS.with(|slot| {
        slot.borrow()
            .get(&key)
            .map(|state| (state.port.clone(), state.tag))
    });
    let Some((port, tag)) = target else {
        return;
    };
    let mut body = serde_json::Map::new();
    body.insert(
        "reply".to_owned(),
        serde_json::Number::from_f64(id).map_or(serde_json::Value::Null, serde_json::Value::Number),
    );
    match (result, error) {
        (Some(result), None) => {
            body.insert("result".to_owned(), result);
        }
        (None, Some(error)) => {
            body.insert("error".to_owned(), serde_json::Value::String(error));
        }
        _ => {
            body.insert(
                "error".to_owned(),
                serde_json::Value::String("internal channel error".to_owned()),
            );
        }
    }
    send_on_port(key, &port, tag, body);
}

/// Answers one api.call whose reply was deferred past dispatch — currently
/// offscreen.createDocument, which resolves at navigation completion. The
/// body takes the exact shape the shim's reply branch reads. A channel that
/// died meanwhile simply is not replied to, matching the shim's timeout.
pub(super) fn reply_on_channel(key: usize, id: f64, outcome: Result<serde_json::Value, String>) {
    let target = CHANNELS.with(|slot| {
        slot.borrow()
            .get(&key)
            .map(|state| (state.port.clone(), state.tag))
    });
    let Some((port, tag)) = target else {
        return;
    };
    let mut body = serde_json::Map::new();
    body.insert(
        "reply".to_owned(),
        serde_json::Number::from_f64(id).map_or(serde_json::Value::Null, serde_json::Value::Number),
    );
    match outcome {
        Ok(result) => {
            body.insert("result".to_owned(), result);
        }
        Err(message) => {
            body.insert("error".to_owned(), serde_json::Value::String(message));
        }
    }
    send_on_port(key, &port, tag, body);
}

fn handle_port_message(key: usize, message: *mut AnyObject) {
    trace(&format!(
        "handle_port_message key={key} null={}",
        message.is_null()
    ));
    let Some(json) = objc_to_json(message) else {
        trace("handle_port_message: json conversion failed");
        return;
    };
    dispatch_message(key, &json);
}

/// Closes one channel at its own context's request: the shim's worker
/// reports idle after `IDLE_MS` of silence (Lilo's measured shape — closing
/// below Chrome's 30 s lets WebKit's first idle check unload the worker as
/// Chrome would). The close is what lets the broker treat the worker as
/// stopped on this WebKit, where the channel otherwise outlives the worker
/// and sends to it black-hole without error (harness-measured). detach is
/// idempotent, so a disconnect handler firing for the self-initiated close
/// is a harmless no-op.
fn close_channel(key: usize) {
    let port = CHANNELS.with(|slot| slot.borrow().get(&key).map(|state| state.port.clone()));
    if let Some(port) = port {
        trace(&format!("close_channel key={key}"));
        // SAFETY: documented disconnect on a live WKWebExtensionMessagePort;
        // terminating it is exactly what the idle report asks for.
        let _: () = unsafe { msg_send![&*port, disconnect] };
    }
    detach_channel(key);
}

fn detach_channel(key: usize) {
    PENDING_CHANNEL_EVENTS.with(|slot| {
        slot.borrow_mut().remove(&key);
    });
    CHANNELS.with(|slot| {
        if let Some(state) = slot.borrow_mut().remove(&key) {
            CURRENT_WORKER.with(|slot| {
                let mut borrowed = slot.borrow_mut();
                if borrowed.get(&state.extension_id) == Some(&key) {
                    borrowed.remove(&state.extension_id);
                }
            });
            log_channel(serde_json::json!({
                "kind": "disconnect",
                "extensionId": state.extension_id,
                "role": state.role,
            }));
        }
    });
    // Port teardown rides on channel death regardless of role: a page whose
    // channel died is closed, a worker whose channel died is stopped, and
    // Chrome disconnects a stopped worker's ports rather than freezing them.
    super::local_ports::channel_died(key);
}

/// Attaches the magic channel to `port` or installs the refusal behavior for
/// any other host. Returns whether the port is the channel itself. Every
/// host name reaches here only because chrome-route contexts hold the
/// internal nativeMessaging grant; scoped-route contexts never do, so their
/// connectNative stays absent end to end.
pub(super) fn connect_port(port: &AnyObject, context: &AnyObject) {
    let host: Option<Retained<NSString>> = unsafe {
        // SAFETY: `port` is a live WKWebExtensionMessagePort vended by WebKit
        // for the delegate call; applicationIdentifier is its documented
        // nullable NSString property.
        msg_send![port, applicationIdentifier]
    };
    let host = host.map_or_default(|h| h.to_string());

    let key = NEXT_CHANNEL_KEY.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    trace(&format!("connect_port entered host={host} key={key}"));
    log_channel(serde_json::json!({
        "kind": "delegate-connect",
        "host": host,
    }));

    if host != CHANNEL_HOST {
        // A host mybro does not answer: the connection completes but the port
        // disconnects at once, the shape a missing native host has in Chrome
        // (onDisconnect reaches the extension). Real native messaging
        // mediation is M8 and must be consent-gated before it exists.
        // SAFETY: documented disconnect on a live port.
        let _: () = unsafe { msg_send![port, disconnect] };
        return;
    }

    let extension_id: Option<Retained<NSString>> = unsafe {
        // SAFETY: `context` is a live WKWebExtensionContext and
        // uniqueIdentifier its documented NSString property.
        msg_send![context, uniqueIdentifier]
    };
    let extension_id = extension_id.map_or_else(|| "unknown".to_owned(), |id| id.to_string());

    // SAFETY: retaining the port for the lifetime of the channel registration;
    // WebKit vends it autoreleased for the duration of the delegate call.
    let retained_port =
        unsafe { Retained::retain(std::ptr::from_ref::<AnyObject>(port).cast_mut()) };
    let Some(retained_port) = retained_port else {
        return;
    };
    log_channel(serde_json::json!({
        "kind": "connect",
        "extensionId": extension_id,
    }));
    CHANNELS.with(|slot| {
        slot.borrow_mut().insert(
            key,
            ChannelState {
                port: retained_port,
                extension_id,
                tag: None,
                role: None,
                listeners: std::collections::HashSet::new(),
                listeners_reported: false,
                listeners_boot_complete: false,
            },
        );
    });

    let message_block = RcBlock::new(move |message: *mut AnyObject, _error: *mut AnyObject| {
        handle_port_message(key, message);
    });
    let disconnect_block = RcBlock::new(move |_error: *mut AnyObject| {
        detach_channel(key);
    });
    // SAFETY: documented copy properties of WKWebExtensionMessagePort on
    // a live port; the blocks match the documented signatures.
    let _: () = unsafe { msg_send![port, setMessageHandler: &*message_block] };
    // SAFETY: as above.
    let _: () = unsafe { msg_send![port, setDisconnectHandler: &*disconnect_block] };
    // The properties are documented copy: the port now owns its references
    // and the Rust-side RcBlocks release normally at scope end.
}

/// One-shot `sendNativeMessage`: no host is mediated yet, so every call is
/// answered with the documented error shape — nil reply, non-nil error. The
/// reply handler contract requires exactly one call.
pub(super) fn send_one_shot(
    _application_identifier: &AnyObject,
    reply: &block2::Block<dyn Fn(*mut AnyObject, *mut AnyObject)>,
) {
    let error = NSError::new(
        1,
        &NSString::from_str("MyBroWebExtensionNativeMessagingUnimplemented"),
    );
    reply.call((std::ptr::null_mut(), &raw const *error as *mut AnyObject));
}

#[cfg(test)]
mod tests {
    #[test]
    fn channel_host_is_namespaced_to_mybro() {
        assert_eq!(super::CHANNEL_HOST, "app.mybro.channel");
    }

    #[test]
    fn log_prefix_ends_on_a_character_boundary() {
        // Each of these characters is three bytes: a cut at byte 4 falls
        // inside the second one, where slicing by bytes would panic.
        assert_eq!(super::prefix("あいう", 4), "あ");
        assert_eq!(super::prefix("あいう", 2), "");
        assert_eq!(super::prefix("abc", 2), "ab");
        assert_eq!(super::prefix("abc", 10), "abc");
    }
}
