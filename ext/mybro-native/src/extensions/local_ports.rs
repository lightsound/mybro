//! Shim-mediated local ports: the browser-owned broker behind the shim's
//! `chrome.runtime.connect`/`onConnect` replacement, because WebKit's native
//! port layer measurably violates Chrome semantics in ways that corrupt real
//! extensions — the probe reproduced Lilo's gap 43 exactly (a message posted
//! on connect arrives twice), and Lilo additionally measured drop-on-connect
//! (gap 18), spurious disconnects when the worker itself listens (gap 60)
//! and cross-process channel-id collisions (gap 89). The broker implements
//! Chrome's star topology directly: the opener's messages fan out to every
//! receiving end, a receiver's messages go to the opener only, and a port
//! dies when its opener or its last receiver goes. Content-script ports cannot
//! join this channel directly (connectNative is correctly absent there,
//! matching Chrome); the shim therefore bridges them over one native
//! transport port into the same logical port semantics, while the broker
//! continues to own browser-channel transport and worker recovery.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet, VecDeque};
use std::time::{Duration, Instant};

use super::native_channel;

/// Initial demand-driven liveness windows, recorded in trace lines so the
/// harness evidence can tune them. The worst legitimate reply latency measured
/// under popup-open contention is sub-second; two seconds is already outside
/// the healthy shape without being a periodic keepalive.
const WORKER_FRESHNESS: Duration = Duration::from_millis(2_000);
const WORKER_PING_DEADLINE_NS: i64 = 2_000_000_000;
const ZOMBIE_SUPERVISE_NS: i64 = 2_500_000_000;
const POST_KILL_VIEW_POLL_NS: i64 = 50_000_000;
const POST_KILL_VIEW_TIMEOUT: Duration = Duration::from_millis(2_000);
/// Lilo's production 10 s background-load abandonment bound plus one second of
/// channel-arrival margin. A correct replacement worker handshakes inside
/// milliseconds once WebKit finishes evaluation; when the macOS-27.2 process
/// race evaluates it without extension bindings there is never a completion
/// or handshake, so waiting past the boot boundary proves nothing further.
const POST_KILL_VERIFY_NS: i64 = 11_000_000_000;
/// The full context reload closes every extension client and drops worker
/// session state. It is a last-resort escape from a platform process race,
/// not a restart loop: one attempt per extension per minute at most.
const FULL_RECOVERY_COOLDOWN: Duration = Duration::from_secs(60);

#[derive(Clone)]
struct LocalPort {
    /// The opener's channel key; the port dies with it.
    opener: usize,
    /// Channel keys of the receiving ends, opener excluded.
    receivers: HashSet<usize>,
    /// Set while a worker wake or responsiveness probe is in flight for this
    /// port: the opener's messages queue behind the onConnect in the
    /// worker-bound ordered queue, and the worker becomes a receiver when its
    /// channel flushes.
    worker_pending: bool,
}

/// Demand-driven responsiveness state for one worker channel generation. The
/// key is the channel key, so a superseded generation's state dies with the
/// channel sweep and recovery can never restart-loop a replacement.
#[derive(Default)]
struct WorkerResponsiveness {
    /// Latest inbound worker activity. It is a freshness hint, not proof of
    /// current life; only a demand ping's pong causally proves responsiveness.
    last_inbound: Option<Instant>,
    /// The single outstanding demand ping, if any. An event flood shares it.
    ping_token: Option<String>,
    /// Zombie recovery is currently in flight for this generation.
    recovery_active: bool,
    /// The in-place kill has already started; after it a late pong belongs to
    /// the dying generation and must not flush its queue into the corpse.
    kill_started: bool,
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
    static PENDING_WORKER_EVENTS: RefCell<HashMap<String, VecDeque<serde_json::Value>>> = RefCell::new(HashMap::new());
    /// Extensions whose wake retry chain is running: one chain each, so a
    /// second push while one supervises never multiplies timers. Zombie
    /// supervision entries carry their generation key in the token string.
    static WAKE_RETRIES: RefCell<HashSet<String>> = RefCell::new(HashSet::new());
    /// Per-worker-channel responsiveness state. Entries are removed by
    /// channel death/supersede, so a stale timeout can never kill a new
    /// generation merely because it arrived while the old probe was pending.
    static WORKER_RESPONSIVENESS: RefCell<HashMap<usize, WorkerResponsiveness>> = RefCell::new(HashMap::new());
    static WORKER_PING_COUNTER: RefCell<u64> = const { RefCell::new(0) };
    /// Last full-context recovery reload per extension. The reload is the
    /// destructive last resort recorded at `POST_KILL_VERIFY_NS`, so this
    /// cooldown is part of the safety contract rather than a retry policy.
    static LAST_FULL_RECOVERY_RELOAD: RefCell<HashMap<String, Instant>> = RefCell::new(HashMap::new());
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
    boot_complete: bool,
) {
    log_port(&format!(
        "report_listeners key={key} ext={extension_id} role={role:?} events={events:?} boot={boot_complete}"
    ));
    native_channel::set_channel_listeners(key, events, boot_complete);
    // Only a settled worker report survives the channel. Persisting the early
    // boot report would turn "vendor eval has not reached registration yet"
    // into authoritative absence for every later wake decision.
    if role == Some("worker") && boot_complete {
        WORKER_LISTENERS.with(|slot| {
            slot.borrow_mut()
                .insert(extension_id.to_owned(), events.iter().cloned().collect());
        });
    }
}

fn channel_listening(key: usize, event: &str) -> bool {
    native_channel::channel_has_listener(key, event)
}

/// Every inbound worker message is freshness evidence. It is deliberately not
/// sufficient liveness proof forever: the zombie shape is that these messages
/// stop while the outbound port remains open, so operations that need delivery
/// still probe once the freshness window expires.
pub(super) fn note_worker_inbound(key: usize) {
    WORKER_RESPONSIVENESS.with(|slot| {
        slot.borrow_mut().entry(key).or_default().last_inbound = Some(Instant::now());
    });
}

/// The worker shim's answer to the browser-owned demand ping. Any pong on
/// this channel is causal proof that the event loop processed the ping — the
/// token match is diagnostic because a legitimately late pong can arrive after
/// its deadline entry was cleared. A pong after the kill decision belongs to
/// the dying generation and must not flush events into it.
pub(super) fn worker_pong(key: usize, extension_id: &str, token: &str) {
    let state = WORKER_RESPONSIVENESS.with(|slot| {
        let mut states = slot.borrow_mut();
        let health = states.get_mut(&key)?;
        let expected = health.ping_token.clone();
        let kill_started = health.kill_started;
        if !kill_started {
            health.ping_token = None;
            health.recovery_active = false;
        }
        Some((expected, kill_started))
    });
    let Some((expected, kill_started)) = state else {
        log_port(&format!(
            "worker pong key={key} ext={extension_id}: unknown channel"
        ));
        return;
    };
    let matched = expected.as_deref() == Some(token);
    if kill_started {
        log_port(&format!(
            "worker pong key={key} ext={extension_id}: late after kill, not flushing"
        ));
        return;
    }
    log_port(&format!(
        "worker pong key={key} ext={extension_id}: matched={matched}, flushing"
    ));
    native_channel::log_measurement(serde_json::json!({
        "kind": "worker-pong",
        "extensionId": extension_id,
        "key": key,
        "matched": matched,
    }));
    worker_channel_ready(key, extension_id);
}

fn worker_events_queued(extension_id: &str) -> bool {
    PENDING_WORKER_EVENTS.with(|slot| {
        slot.borrow()
            .get(extension_id)
            .is_some_and(|events| !events.is_empty())
    })
}

/// Whether a worker channel is fresh enough to use without first queueing
/// behind a demand probe. A queued event blocks every later send even when the
/// worker becomes fresh again, because overtaking would reorder the stream.
fn worker_sendable_now(extension_id: &str, key: usize) -> bool {
    if worker_events_queued(extension_id) {
        return false;
    }
    WORKER_RESPONSIVENESS.with(|slot| {
        slot.borrow().get(&key).is_some_and(|health| {
            !health.recovery_active
                && !health.kill_started
                && health.ping_token.is_none()
                && health
                    .last_inbound
                    .is_some_and(|at| at.elapsed() <= WORKER_FRESHNESS)
        })
    })
}

fn ping_envelope(token: &str) -> serde_json::Value {
    serde_json::json!({
        "namespace": "mybro",
        "event": "ping",
        "args": [{ "token": token }],
    })
}

/// Starts the single demand probe for one worker generation. There is no
/// wall-clock cadence here: callers reach this only because a connect or event
/// push needs the worker now, and an event flood shares the same outstanding
/// ping rather than multiplying probes.
fn engage_worker_probe(extension_id: &str, key: usize, reason: &str) {
    let token = WORKER_RESPONSIVENESS.with(|slot| {
        let mut states = slot.borrow_mut();
        let health = states.entry(key).or_default();
        if health.kill_started || health.recovery_active || health.ping_token.is_some() {
            None
        } else {
            let next = WORKER_PING_COUNTER.with(|counter| {
                let mut counter = counter.borrow_mut();
                *counter += 1;
                *counter
            });
            let token = format!("worker-probe-{next}");
            health.ping_token = Some(token.clone());
            Some(token)
        }
    });
    let Some(token) = token else {
        return;
    };
    log_port(&format!(
        "worker probe ext={extension_id} key={key} reason={reason} token={token} freshness-ms={} deadline-ms={}",
        WORKER_FRESHNESS.as_millis(),
        WORKER_PING_DEADLINE_NS / 1_000_000,
    ));
    native_channel::log_measurement(serde_json::json!({
        "kind": "worker-probe",
        "extensionId": extension_id,
        "key": key,
        "reason": reason,
        "freshnessMs": WORKER_FRESHNESS.as_millis(),
        "deadlineMs": WORKER_PING_DEADLINE_NS / 1_000_000,
    }));
    if !send_envelope(key, ping_envelope(&token)) {
        log_port(&format!(
            "worker probe ext={extension_id} key={key}: ping channel missing"
        ));
    }
    let extension_for_timer = extension_id.to_owned();
    let token_for_timer = token;
    let _ = dispatch2::DispatchQueue::main().after(
        dispatch2::DispatchTime::NOW.time(WORKER_PING_DEADLINE_NS),
        move || worker_ping_deadline(&extension_for_timer, key, &token_for_timer),
    );
}

fn worker_ping_deadline(extension_id: &str, key: usize, token: &str) {
    let declare = WORKER_RESPONSIVENESS.with(|slot| {
        let mut states = slot.borrow_mut();
        let Some(health) = states.get_mut(&key) else {
            return false;
        };
        if health.ping_token.as_deref() != Some(token) {
            return false;
        }
        health.ping_token = None;
        if health.recovery_active || health.kill_started {
            return false;
        }
        health.recovery_active = true;
        true
    });
    if !declare {
        return;
    }
    log_port(&format!(
        "worker zombie-declared ext={extension_id} key={key}: ping silence deadline-ms={} supervise-ms={}",
        WORKER_PING_DEADLINE_NS / 1_000_000,
        ZOMBIE_SUPERVISE_NS / 1_000_000,
    ));
    native_channel::log_measurement(serde_json::json!({
        "kind": "worker-zombie-declared",
        "extensionId": extension_id,
        "key": key,
        "deadlineMs": WORKER_PING_DEADLINE_NS / 1_000_000,
        "superviseMs": ZOMBIE_SUPERVISE_NS / 1_000_000,
    }));
    // Revival first, always: a suspended-but-alive worker can still hold
    // decrypted vault state, and the broadcast reconnect preserves it. The
    // load/kill restart is reserved for silence after this nudge.
    super::nudge_worker(extension_id, "revive");
    supervise_zombie_wake(extension_id, key);
}

/// Sends to a proven-responsive worker or queues behind a demand probe. The
/// crucial boundary is that channel existence alone is never delivery proof:
/// an unproven channel receives no event payload, so the zombie black-hole
/// cannot eat it before recovery starts.
fn send_or_queue_worker_event(
    extension_id: &str,
    key: usize,
    envelope: serde_json::Value,
    operation: &str,
) -> bool {
    if worker_sendable_now(extension_id, key) {
        if send_envelope(key, envelope.clone()) {
            log_port(&format!("{operation}: live-worker send key={key}"));
            return true;
        }
        log_port(&format!(
            "{operation}: live-worker channel missing key={key}, queueing"
        ));
    }
    enqueue_worker_event(extension_id, envelope);
    engage_worker_probe(extension_id, key, operation);
    log_port(&format!(
        "{operation}: queued behind worker probe key={key}"
    ));
    true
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
pub(super) fn push_worker_event(extension_id: &str, event: &str, args: &serde_json::Value) -> bool {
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
            return send_or_queue_worker_event(
                extension_id,
                key,
                envelope,
                &format!("push_worker_event {event}"),
            );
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
        super::nudge_worker(extension_id, "wake");
        enqueue_worker_event(extension_id, envelope);
        supervise_wake(extension_id);
        log_port(&format!("push_worker_event {event}: nudged+load queued"));
        return true;
    }
    log_port(&format!("push_worker_event {event}: load unavailable"));
    false
}

/// Fixture-only unchecked variant of `push_worker_event`. Production pushes
/// are listener-gated so unrelated extensions are never woken for events they
/// cannot consume; the probe's wedge control is browser-owned test equipment
/// whose listener is registered through the shim's generic event surface,
/// which the extension-facing listener census deliberately does not claim.
/// Delivery still uses the same ordered queue/probe/recovery path.
pub(super) fn push_worker_event_for_fixture(
    extension_id: &str,
    event: &str,
    args: &serde_json::Value,
) -> bool {
    let Some((namespace, name)) = event.split_once('.') else {
        return false;
    };
    let envelope = serde_json::json!({
        "namespace": namespace,
        "event": name,
        "args": args,
    });
    if let Some(key) = live_worker_key(extension_id) {
        return send_or_queue_worker_event(
            extension_id,
            key,
            envelope,
            &format!("fixture push_worker_event {event}"),
        );
    }
    if super::load_background_content(extension_id) {
        super::nudge_worker(extension_id, "wake");
        enqueue_worker_event(extension_id, envelope);
        supervise_wake(extension_id);
        return true;
    }
    false
}

/// One verification per wake, Lilo's ensureResponsive shape scaled to the
/// push path: the nudge reconnects inside ~100 ms when the zombie lives, so
/// 2.5 s of silence means neither it nor the load reached a worker, and the
/// process is wedged in the state WebKit keeps reporting as loaded. Killing
/// the background content process is the one signal that makes WebKit drop
/// it — then the final load starts fresh, in the same context, with session
/// storage surviving. No third chance: a worker that still does not connect
/// keeps its events queued for the next wake, and the harness records the
/// boundary rather than the browser pretending. The in-flight set keeps one
/// verification per wake/generation no matter how many events queue behind it.
fn supervise_wake(extension_id: &str) {
    schedule_supervision(extension_id.to_owned(), extension_id, None);
}

fn supervise_zombie_wake(extension_id: &str, zombie_key: usize) {
    schedule_supervision(
        format!("zombie:{extension_id}:{zombie_key}"),
        extension_id,
        Some(zombie_key),
    );
}

fn schedule_supervision(retry_token: String, extension_id: &str, zombie_key: Option<usize>) {
    let inserted = WAKE_RETRIES.with(|slot| slot.borrow_mut().insert(retry_token.clone()));
    if !inserted {
        return;
    }
    let extension_id = extension_id.to_owned();
    let _ = dispatch2::DispatchQueue::main().after(
        dispatch2::DispatchTime::NOW.time(ZOMBIE_SUPERVISE_NS),
        move || {
            WAKE_RETRIES.with(|slot| {
                slot.borrow_mut().remove(&retry_token);
            });
            supervise_wake_outcome(&extension_id, zombie_key);
        },
    );
}

fn supervise_wake_outcome(extension_id: &str, zombie_key: Option<usize>) {
    let current_worker = live_worker_key(extension_id);
    match zombie_key {
        None => {
            if current_worker.is_some() {
                log_port(&format!(
                    "supervise_wake {extension_id}: worker connected, no kill"
                ));
                return;
            }
        }
        Some(zombie_key) => {
            // The ordinary wake path correctly treats any connected worker as
            // success. Zombie recovery cannot: the corpse itself is connected.
            // Success here means a DIFFERENT generation superseded it, while
            // the same key remaining live is precisely the state to kill.
            if current_worker.is_some_and(|key| key != zombie_key) {
                log_port(&format!(
                    "supervise_wake {extension_id}: zombie generation superseded, no kill"
                ));
                return;
            }
        }
    }
    let still_queued = PENDING_WORKER_EVENTS.with(|slot| {
        slot.borrow()
            .get(extension_id)
            .is_some_and(|events| !events.is_empty())
    });
    if !still_queued {
        log_port(&format!(
            "supervise_wake {extension_id}: queue flushed, no kill"
        ));
        return;
    }
    // Lilo's loadStartedAt guard, translated: a load genuinely in
    // flight is a booting worker, and killing it mid-evaluation
    // segfaults the process — the verification exists only for the
    // wedged zombie, whose load answered inside milliseconds.
    if super::background_load_in_flight(extension_id) {
        // The guard defers the kill; it must not abandon it. A booting load
        // either handshakes — completing its entry — or expires inside ten
        // seconds, so the rescheduled verification is bounded either way.
        log_port(&format!(
            "supervise_wake {extension_id}: load in flight, verification deferred"
        ));
        let retry_token = match zombie_key {
            Some(key) => format!("zombie:{extension_id}:{key}"),
            None => extension_id.to_owned(),
        };
        schedule_supervision(retry_token, extension_id, zombie_key);
        return;
    }
    if let Some(key) = zombie_key {
        WORKER_RESPONSIVENESS.with(|slot| {
            if let Some(health) = slot.borrow_mut().get_mut(&key) {
                health.kill_started = true;
            }
        });
    }
    let killed = super::kill_background_process(extension_id);
    log_port(&format!(
        "supervise_wake {extension_id}: zombie-key={zombie_key:?} kill={killed}, reloading"
    ));
    native_channel::log_measurement(serde_json::json!({
        "kind": "worker-recovery",
        "extensionId": extension_id,
        "zombieKey": zombie_key,
        "kill": killed,
    }));
    if killed {
        schedule_post_kill_load(extension_id, zombie_key, Instant::now());
    } else {
        // No live background view means WebKit has already torn the zombie
        // page down, so the load is not racing its termination callback.
        super::load_background_content(extension_id);
        schedule_post_kill_verification(extension_id, zombie_key, Instant::now());
    }
}

/// WebKit drops a killed background webview only when its process-termination
/// delegate runs. `loadBackgroundContent` called before that moment queues its
/// completion but `loadBackgroundWebViewIfNeeded` returns because the old
/// webview object still exists, leaving the queued completion hung forever.
/// The reload therefore waits for the private background-view accessor to go
/// nil — the same object lifetime WebKit's own load gate consults — bounded so
/// a failed termination cannot become an unbounded timer chain.
fn schedule_post_kill_load(extension_id: &str, zombie_key: Option<usize>, started: Instant) {
    let extension_id = extension_id.to_owned();
    let _ = dispatch2::DispatchQueue::main().after(
        dispatch2::DispatchTime::NOW.time(POST_KILL_VIEW_POLL_NS),
        move || post_kill_load_step(&extension_id, zombie_key, started),
    );
}

fn post_kill_load_step(extension_id: &str, zombie_key: Option<usize>, started: Instant) {
    let current_worker = live_worker_key(extension_id);
    let replacement_connected = match zombie_key {
        Some(zombie_key) => current_worker.is_some_and(|key| key != zombie_key),
        None => current_worker.is_some(),
    };
    if replacement_connected {
        log_port(&format!(
            "post-kill reload {extension_id}: replacement connected, no load"
        ));
        return;
    }
    if super::background_webview(extension_id).is_some() {
        if started.elapsed() < POST_KILL_VIEW_TIMEOUT {
            schedule_post_kill_load(extension_id, zombie_key, started);
        } else {
            log_port(&format!(
                "post-kill reload {extension_id}: background view still present after {}ms, escalating to full-reload verification",
                started.elapsed().as_millis()
            ));
            // The in-place load never started, so there is no booting worker
            // to wait for; the same bounded verification now owns the last
            // resort rather than leaving the extension permanently dead when
            // WebKit's termination callback itself is the piece that failed.
            schedule_post_kill_verification(extension_id, zombie_key, Instant::now());
        }
        return;
    }
    log_port(&format!(
        "post-kill reload {extension_id}: background view cleared after {}ms, loading",
        started.elapsed().as_millis()
    ));
    super::load_background_content(extension_id);
    schedule_post_kill_verification(extension_id, zombie_key, Instant::now());
}

/// Verifies that the post-kill in-place reload produced a new worker. On
/// macOS 27.2 WebKit lacks upstream's
/// `replaceContextConnectionIfNotInServiceWorkerPageProcess`; when any
/// extension client survives in another process, the replacement context
/// connection can be created before the background page re-registers and the
/// worker is evaluated away from that page, without extension bindings. That
/// failure is silent by construction — no load completion, no script error,
/// no handshake — so after the established boot-abandonment boundary the
/// browser stops waiting and uses the only deterministic recovery left:
/// unload and reload the same already-consented extension context. This is
/// intentionally last resort because it closes every extension client and
/// loses worker session state, but it is strictly better than leaving the
/// extension permanently dead.
fn schedule_post_kill_verification(
    extension_id: &str,
    zombie_key: Option<usize>,
    started: Instant,
) {
    let extension_id = extension_id.to_owned();
    let _ = dispatch2::DispatchQueue::main().after(
        dispatch2::DispatchTime::NOW.time(POST_KILL_VERIFY_NS),
        move || verify_post_kill_restart(&extension_id, zombie_key, started),
    );
}

fn verify_post_kill_restart(extension_id: &str, zombie_key: Option<usize>, started: Instant) {
    let current_worker = live_worker_key(extension_id);
    let replacement_connected = match zombie_key {
        Some(zombie_key) => current_worker.is_some_and(|key| key != zombie_key),
        None => current_worker.is_some(),
    };
    if replacement_connected {
        log_port(&format!(
            "post-kill verify {extension_id}: replacement connected, in-place restart held"
        ));
        return;
    }
    let elapsed = started.elapsed();
    if elapsed < Duration::from_nanos(POST_KILL_VERIFY_NS as u64) {
        schedule_post_kill_verification(extension_id, zombie_key, started);
        return;
    }
    let cooldown_remaining = LAST_FULL_RECOVERY_RELOAD.with(|slot| {
        slot.borrow()
            .get(extension_id)
            .and_then(|last| FULL_RECOVERY_COOLDOWN.checked_sub(last.elapsed()))
    });
    if let Some(remaining) = cooldown_remaining {
        log_port(&format!(
            "post-kill verify {extension_id}: full reload cooling down for {}ms; worker left queued/dead",
            remaining.as_millis()
        ));
        native_channel::log_measurement(serde_json::json!({
            "kind": "worker-recovery-full-reload-suppressed",
            "extensionId": extension_id,
            "cooldownRemainingMs": remaining.as_millis(),
        }));
        return;
    }
    LAST_FULL_RECOVERY_RELOAD.with(|slot| {
        slot.borrow_mut()
            .insert(extension_id.to_owned(), Instant::now());
    });
    log_port(&format!(
        "post-kill verify {extension_id}: no replacement after {}ms, full context reload starting",
        elapsed.as_millis()
    ));
    native_channel::log_measurement(serde_json::json!({
        "kind": "worker-recovery-full-reload",
        "extensionId": extension_id,
        "zombieKey": zombie_key,
        "inPlaceWaitMs": elapsed.as_millis(),
    }));
    let extension_id = extension_id.to_owned();
    std::thread::spawn(move || {
        let result = {
            let _lifecycle = super::LIFECYCLE_LOCK
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            super::context_lifecycle::reload_extension_for_recovery(&extension_id)
        };
        match result {
            Ok(()) => {
                log_port(&format!(
                    "post-kill verify {extension_id}: full context reload completed"
                ));
                // The reload does not reliably auto-start the background
                // content: round 6 recorded a run where total silence
                // followed the reload — no handshake, no trace line, the
                // extension dead until some unrelated future event. Whether
                // WebKit auto-starts is not ours to depend on, so the chain
                // triggers the load explicitly and keeps one bounded
                // verification alive instead of abandoning the extension.
                schedule_post_reload_recovery(&extension_id, zombie_key);
            }
            Err(error) => {
                log_port(&format!(
                    "post-kill verify {extension_id}: full context reload failed: {error}"
                ));
                native_channel::log_measurement(serde_json::json!({
                    "kind": "worker-recovery-full-reload-failed",
                    "extensionId": extension_id,
                    "error": error,
                }));
            }
        }
    });
}

/// After the full context reload, the boot is given two bounded chances:
/// an immediate load verified at the usual boundary, then — because the
/// first attempt can itself land inside the wrong-process race window the
/// reload was meant to escape — one re-load and a final verification. The
/// chain never escalates back into a full reload (the cooldown already owns
/// that decision) and never loops: exhaustion is a measured terminal state,
/// and the next organic event re-enters through the ordinary wake ladder.
fn schedule_post_reload_recovery(extension_id: &str, zombie_key: Option<usize>) {
    let extension_id = extension_id.to_owned();
    let _ = dispatch2::DispatchQueue::main().after(dispatch2::DispatchTime::NOW, move || {
        super::load_background_content(&extension_id);
        schedule_post_reload_verification(&extension_id, zombie_key, true);
    });
}

fn schedule_post_reload_verification(
    extension_id: &str,
    zombie_key: Option<usize>,
    retry_left: bool,
) {
    let extension_id = extension_id.to_owned();
    let _ = dispatch2::DispatchQueue::main().after(
        dispatch2::DispatchTime::NOW.time(POST_KILL_VERIFY_NS),
        move || verify_post_reload_boot(&extension_id, zombie_key, retry_left),
    );
}

fn verify_post_reload_boot(extension_id: &str, zombie_key: Option<usize>, retry_left: bool) {
    let current_worker = live_worker_key(extension_id);
    let replacement_connected = match zombie_key {
        Some(zombie_key) => current_worker.is_some_and(|key| key != zombie_key),
        None => current_worker.is_some(),
    };
    if replacement_connected {
        log_port(&format!(
            "post-reload verify {extension_id}: replacement connected, recovery complete"
        ));
        native_channel::log_measurement(serde_json::json!({
            "kind": "worker-recovery-reload-booted",
            "extensionId": extension_id,
        }));
        return;
    }
    if retry_left {
        log_port(&format!(
            "post-reload verify {extension_id}: no worker after first load, retrying once"
        ));
        super::load_background_content(extension_id);
        schedule_post_reload_verification(extension_id, zombie_key, false);
        return;
    }
    log_port(&format!(
        "post-reload verify {extension_id}: no worker after bounded retry, recovery exhausted"
    ));
    native_channel::log_measurement(serde_json::json!({
        "kind": "worker-recovery-exhausted",
        "extensionId": extension_id,
    }));
}

fn enqueue_worker_event(extension_id: &str, envelope: serde_json::Value) {
    PENDING_WORKER_EVENTS.with(|slot| {
        slot.borrow_mut()
            .entry(extension_id.to_owned())
            .or_default()
            .push_back(envelope);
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
    super::note_worker_handshake(extension_id);
    // Ports stay in the pending registry until the whole ordered queue accepts
    // its sends. A stall therefore remains recoverable by the next generation
    // instead of half-committing the port membership while its onConnect is
    // still queued.
    let port_ids = PENDING_WORKER_PORTS.with(|slot| slot.borrow().get(extension_id).cloned());
    if let Some(port_ids) = &port_ids {
        PORTS.with(|slot| {
            let mut ports = slot.borrow_mut();
            for port_id in port_ids {
                if let Some(port) = ports.get_mut(port_id) {
                    port.receivers.insert(key);
                }
            }
        });
    }
    let pending = PENDING_WORKER_EVENTS.with(|slot| slot.borrow_mut().remove(extension_id));
    let Some(mut pending) = pending else {
        if port_ids.is_some() {
            PENDING_WORKER_PORTS.with(|slot| slot.borrow_mut().remove(extension_id));
            if let Some(port_ids) = port_ids {
                PORTS.with(|slot| {
                    let mut ports = slot.borrow_mut();
                    for port_id in port_ids {
                        if let Some(port) = ports.get_mut(&port_id) {
                            port.worker_pending = false;
                        }
                    }
                });
            }
        }
        return;
    };
    log_port(&format!("flushing {} pending worker events", pending.len()));
    while let Some(envelope) = pending.pop_front() {
        if send_envelope(key, envelope.clone()) {
            continue;
        }
        // A flush is not a loss boundary: the channel can disappear exactly
        // while recovery is probing it. Put the unsent suffix back in order so
        // the next wake/probe owns it instead of silently dropping events.
        pending.push_front(envelope);
        let remaining = pending.len();
        PENDING_WORKER_EVENTS.with(|slot| {
            slot.borrow_mut().insert(extension_id.to_owned(), pending);
        });
        log_port(&format!(
            "worker event flush stalled key={key}: {remaining} events requeued"
        ));
        return;
    }
    if port_ids.is_some() {
        PENDING_WORKER_PORTS.with(|slot| slot.borrow_mut().remove(extension_id));
        if let Some(port_ids) = port_ids {
            PORTS.with(|slot| {
                let mut ports = slot.borrow_mut();
                for port_id in port_ids {
                    if let Some(port) = ports.get_mut(&port_id) {
                        port.worker_pending = false;
                    }
                }
            });
        }
    }
}

fn live_worker_key(extension_id: &str) -> Option<usize> {
    // Never a scan of the channel table: zombie generations keep their
    // entries open indefinitely, so any iteration-order pick among the
    // worker-role entries is a coin flip against liveness — measured in the
    // round-7 press-wake run, where the post-kill verification declared "no
    // replacement" while the replacement was actively dispatching messages
    // on a resurrected channel the scan could not even see. Only the newest
    // handshake identifies the live generation.
    native_channel::current_worker_key(extension_id)
}

/// Queues a connect for a worker that cannot take it yet, and remembers
/// the port so the wake's outcome can settle it.
fn hold_for_worker(extension_id: &str, port_id: &str, envelope: serde_json::Value) {
    enqueue_worker_event(extension_id, envelope);
    PENDING_WORKER_PORTS.with(|slot| {
        slot.borrow_mut()
            .entry(extension_id.to_owned())
            .or_default()
            .push(port_id.to_owned());
    });
}

/// The extension's channels, other than the opener's own and every worker's,
/// that take this connect now.
fn connect_receivers(
    opener: usize,
    extension_id: &str,
    receiver_event: &str,
    for_message: bool,
) -> HashSet<usize> {
    let scan: Vec<(usize, bool, bool, bool, bool)> =
        native_channel::channels_of_extension(extension_id)
            .into_iter()
            .map(|key| {
                (
                    key,
                    key == opener,
                    channel_listening(key, receiver_event),
                    // Every worker-role channel is excluded by role, never by
                    // comparison against the current key: superseded worker
                    // generations keep their entries open indefinitely and
                    // their last listener report still claims the receiver
                    // events, so a key comparison alone would deliver
                    // connects into corpses — the measured fixed7 shape,
                    // where a page's connect reached the broker and was
                    // never delivered. The live worker joins as a receiver
                    // through the wake path's own flush, not this scan.
                    native_channel::channel_role(key).as_deref() == Some("worker"),
                    native_channel::channel_listeners_settled(key),
                )
            })
            .collect();
    log_port(&format!(
        "connect scan ext={extension_id} opener={opener} candidates={scan:?}"
    ));
    scan.iter()
        .filter(|(_, is_opener, listening, is_worker, settled)| {
            !is_opener
                && !*is_worker
                // One-shot messages are browser-owned transport, so an
                // extension page whose first listener report is still in
                // flight is an optimistic receiver: if evaluation never
                // registers onMessage, the shim endpoint itself answers
                // "no response". Ordinary connects keep the authoritative
                // positive scan because exposing them to extension code
                // would fabricate an onConnect event.
                && (*listening || (for_message && !*settled))
        })
        .map(|(key, _, _, _, _)| *key)
        .collect()
}

/// Whether the extension's worker is a receiver of this connect, for an
/// opener that is not that worker.
fn worker_expected(extension_id: &str, worker_key: Option<usize>, receiver_event: &str) -> bool {
    if let Some(key) = worker_key {
        if native_channel::channel_listeners_settled(key) {
            channel_listening(key, receiver_event)
        } else {
            log_port(&format!(
                "connect ext={extension_id}: worker listener report unknown key={key}, treating as wake candidate"
            ));
            super::has_background_content(extension_id)
        }
    } else {
        let worker_report = WORKER_LISTENERS.with(|slot| slot.borrow().get(extension_id).cloned());
        match worker_report {
            Some(events) => events.contains(receiver_event),
            None => super::has_background_content(extension_id),
        }
    }
}

/// Handles the shim's runtime.connect: finds the extension's contexts
/// listening to the receiver event (runtime.onConnect for extension ports,
/// runtime.onMessage for the browser-owned one-shot transport), delivers
/// each the onConnect transport event over its channel, and answers the
/// opener's call with whether any receiver exists — Chrome's `Receiving
/// end does not exist` shape otherwise. A worker that reported the receiver
/// event but whose channel is dead is woken through WebKit's
/// loadBackgroundContent, with its events queued until the channel
/// handshake.
pub(super) fn connect(
    opener: usize,
    extension_id: &str,
    port_id: &str,
    name: &str,
    sender_url: Option<&str>,
    for_message: bool,
) -> serde_json::Value {
    let envelope = connect_envelope(port_id, name, extension_id, sender_url);
    // A browser-owned one-shot message rides the port broker for transport,
    // but its receiving end is decided by runtime.onMessage listeners rather
    // than runtime.onConnect listeners. Extension-initiated connects keep
    // the ordinary event unchanged.
    let receiver_event = if for_message {
        "runtime.onMessage"
    } else {
        "runtime.onConnect"
    };
    let worker_key = live_worker_key(extension_id);

    let receivers = connect_receivers(opener, extension_id, receiver_event, for_message);

    // Chrome never loops a runtime message or connect back into the sender's
    // own context. When the opener IS the live worker channel the worker is
    // not a receiver of its own connect — measured in the chrome-fixed4 run:
    // the looped-back delivery made the worker shim overwrite the opener's
    // port object in its port table with the receiver end of the same id, so
    // the offscreen document's correctly routed response dispatched into the
    // receiver-side request listener and the sender's promise never settled;
    // the receiver end's post-response disconnect then tore the whole port
    // down as if the opener itself had disconnected.
    let opener_is_worker = worker_key == Some(opener);
    // Listener state has two different unknowns. A worker that never ran has
    // no extension-level report at all (Lilo's first-run shape), and a freshly
    // handshaken worker can have a channel whose first report is still in the
    // boot pipeline. Neither is a negative answer: the first engages the wake
    // path, the second joins the same queue/probe path instead of being scanned
    // as an authoritative absence. Once THIS channel's report exists it is
    // authoritative for this generation.
    let worker_expected =
        !opener_is_worker && worker_expected(extension_id, worker_key, receiver_event);

    let mut worker_pending = false;
    let mut worker_direct = None;
    if worker_expected {
        if let Some(key) = worker_key {
            if worker_sendable_now(extension_id, key) {
                worker_direct = Some(key);
            } else {
                hold_for_worker(extension_id, port_id, envelope.clone());
                worker_pending = true;
                engage_worker_probe(extension_id, key, "connect");
            }
        } else if super::load_background_content(extension_id) {
            // The same zombie window the push path measures applies to
            // connects: a popup opening seconds after the worker's idle close
            // otherwise wedges exactly the way run 4 measured. Nudge first — a
            // revived worker keeps its memory, which for a connecting user
            // interface is the difference between the vault still unlocked and
            // a cold start.
            super::nudge_worker(extension_id, "wake");
            hold_for_worker(extension_id, port_id, envelope.clone());
            worker_pending = true;
            supervise_wake(extension_id);
        }
    }

    if receivers.is_empty() && worker_direct.is_none() && !worker_pending {
        log_port("connect refused: no receiver");
        return serde_json::json!({ "failed": "Receiving end does not exist" });
    }

    let mut delivered = HashSet::new();
    for key in &receivers {
        if send_envelope(*key, envelope.clone()) {
            delivered.insert(*key);
        }
    }
    if let Some(key) = worker_direct {
        if send_envelope(key, envelope.clone()) {
            delivered.insert(key);
        } else {
            // The channel vanished between the scan and the send. Keep the
            // connect ordered behind recovery exactly as if it had been found
            // unproven in the scan.
            hold_for_worker(extension_id, port_id, envelope);
            delivered.remove(&key);
            worker_pending = true;
            engage_worker_probe(extension_id, key, "connect-send-missing");
        }
    }
    let delivered_count = delivered.len();
    PORTS.with(|slot| {
        slot.borrow_mut().insert(
            port_id.to_owned(),
            LocalPort {
                opener,
                receivers: delivered,
                worker_pending,
            },
        );
    });
    log_port(&format!(
        "port {port_id} open: {delivered_count} immediate receivers, worker wake {worker_pending}"
    ));
    serde_json::json!({
        "ok": true,
        "endpoints": delivered_count + usize::from(worker_pending),
    })
}

/// One open port as it stands now, copied out so that no borrow of the
/// port table is held while its ends are messaged.
fn open_port(port_id: &str) -> Option<LocalPort> {
    PORTS.with(|slot| slot.borrow().get(port_id).cloned())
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
    let Some(LocalPort {
        opener,
        receivers,
        worker_pending,
    }) = open_port(port_id)
    else {
        return;
    };
    let envelope = message_envelope(port_id, message);
    if sender == opener && worker_pending {
        // The pending worker must observe the strict pre-connect ordering,
        // but queueing for it does not starve receivers that are already
        // live: in Chrome's star topology every context is a concurrent
        // endpoint, not a chain behind the worker.
        enqueue_worker_event(extension_id, envelope.clone());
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

/// A context's own `disconnect()`: opener loss ends the port for every
/// receiver; receiver loss ends it for the opener only once the last
/// receiver is gone — Chrome's teardown shape.
pub(super) fn port_disconnect(port_id: &str, initiated_by: usize) {
    let Some(LocalPort {
        opener, receivers, ..
    }) = open_port(port_id)
    else {
        return;
    };
    if initiated_by == opener {
        PORTS.with(|slot| {
            slot.borrow_mut().remove(port_id);
        });
        let envelope = disconnect_envelope(port_id);
        for receiver in &receivers {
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
    WORKER_RESPONSIVENESS.with(|slot| {
        slot.borrow_mut().remove(&dead_key);
    });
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
