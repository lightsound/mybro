//! Process-wide preparation of mybro's WebKit content-rule lists.
//!
//! Two independent layers exist:
//!
//! * the bundled layer, compiled from the JSON embedded at build time and
//!   always available, even when no update ever ran;
//! * the downloaded layer, activated by TypeScript after a user-initiated
//!   update wrote a converted ruleset into the app's cache, or on later
//!   launches from that cache.
//!
//! WebKit compiles each JSON once per ruleset identifier and keeps it in
//! `WKContentRuleListStore`; web views then attach the immutable compiled
//! objects. Both layers must be quiescent before the first webview is
//! created so the first navigation never races compilation.
//!
//! Failure asymmetry is deliberate: a failed activation of a new downloaded
//! ruleset restores the previously working compiled list, so an update can
//! never remove protection that was in place.

use std::thread::LocalKey;

use std::{
    cell::RefCell,
    pin::Pin,
    sync::{Arc, Mutex, OnceLock, PoisonError},
    task::{Context, Poll, Waker},
};

use dispatch2::DispatchQueue;
use nsh_core::prelude::module;
use objc2::{MainThreadMarker, rc::Retained};
use objc2_foundation::{NSError, NSString};

use sha2::{Digest as _, Sha256};

use super::webkit_types::{
    WKContentRuleList, WKContentRuleListStore, WKContentRuleListStoreExt as _,
};
use super::{filter_convert, webkit};

const RULES_JSON: &str = include_str!("../../content-blocking-rules.json");
const RULESET_ID_PREFIX: &str = "app.mybro.content-blocking.v1";
const DOWNLOADED_ID_PREFIX: &str = "app.mybro.content-blocking.v2";

/// Generated rules JSON is capped by construction (75 000 rules); anything
/// larger is not input this pipeline produced.
const MAX_GENERATED_JSON_BYTES: usize = 48 * 1024 * 1024;

type ReadyJob = Box<dyn FnOnce()>;

// A compiled rule list is an immutable token: it exposes no mutable API and
// is only retained here long enough to hand back to main-thread WebKit
// callers.
struct SendableContentRuleList {
    list: Retained<WKContentRuleList>,
}

impl SendableContentRuleList {
    const fn new(list: Retained<WKContentRuleList>) -> Self {
        Self { list }
    }

    /// Recovers the retained object. The marker is the proof that access
    /// happens on the main thread.
    fn into_main_thread(self, _mtm: MainThreadMarker) -> Retained<WKContentRuleList> {
        self.list
    }
}

// SAFETY: the object is an immutable WebKit rule-list token; no mutable API
// is exposed or called, no object access occurs off the main thread,
// retain/release is thread-safe, and the only extraction path requires a
// MainThreadMarker proof.
unsafe impl Send for SendableContentRuleList {}

enum Prepared {
    Idle,
    Waiting(Vec<ReadyJob>),
    Ready(Option<Retained<WKContentRuleList>>),
}

struct Layer {
    prepared: Prepared,
    /// The identifier of the in-flight or ready ruleset.
    identifier: Option<String>,
    /// The last working compiled downloaded list, kept across a re-activation
    /// so a compile failure restores rather than removes protection.
    fallback: Option<(String, Retained<WKContentRuleList>)>,
    /// Incremented on every activation start; completions apply only while
    /// their generation is still current.
    generation: u64,
}

impl Layer {
    const fn new() -> Self {
        Self {
            prepared: Prepared::Idle,
            identifier: None,
            fallback: None,
            generation: 0,
        }
    }
}

thread_local! {
    static BUNDLED: RefCell<Layer> = const { RefCell::new(Layer::new()) };
    static DOWNLOADED: RefCell<Layer> = const { RefCell::new(Layer::new()) };
}

fn bundled_ruleset_identifier() -> String {
    static HASH: OnceLock<u64> = OnceLock::new();
    let hash = *HASH.get_or_init(|| fnv1a64(RULES_JSON.as_bytes()));
    format!("{RULESET_ID_PREFIX}.{hash:016x}")
}

fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

/// Starts bundled lookup/compilation as early as possible. Idempotent: a
/// layer already waiting on or ready with the bundled identifier is left
/// alone. All WebKit objects remain on the main queue even when registration
/// happened elsewhere.
pub(crate) fn prepare() {
    if MainThreadMarker::new().is_none() {
        DispatchQueue::main().exec_async(prepare);
        return;
    }
    start_layer(
        &BUNDLED,
        bundled_ruleset_identifier(),
        RULES_JSON.to_owned(),
        Vec::new(),
    );
}

/// Whether both layers have reached a quiescent state: the bundled layer
/// resolved, and no downloaded activation is in flight. Web view creation
/// waits for this so the first navigation has a deterministic protection
/// decision instead of racing the store.
pub(crate) fn resolved() -> bool {
    let bundled_ready =
        BUNDLED.with(|layer| matches!(&layer.borrow().prepared, Prepared::Ready(_)));
    let downloaded_waiting =
        DOWNLOADED.with(|layer| matches!(&layer.borrow().prepared, Prepared::Waiting(_)));
    bundled_ready && !downloaded_waiting
}

/// The compiled lists that are ready right now: bundled first, then the
/// downloaded ruleset. Exception ordering inside the downloaded list keeps
/// its semantics self-contained; the bundled list has no exceptions.
pub(crate) fn lists() -> Vec<Retained<WKContentRuleList>> {
    let mut out = Vec::new();
    for key in [&BUNDLED, &DOWNLOADED] {
        key.with(|layer| {
            if let Prepared::Ready(Some(list)) = &layer.borrow().prepared {
                out.push(list.clone());
            }
        });
    }
    out
}

/// Calls `job` once both layers are quiescent.
pub(crate) fn with_ready(job: impl FnOnce() + 'static) {
    // Bundled preparation is started here as a fallback too; normally
    // prewarm already started it before any component exists.
    prepare();
    let job: ReadyJob = Box::new(job);
    let job = std::rc::Rc::new(RefCell::new(Some(job)));
    let run = move || {
        if let Some(job) = job.borrow_mut().take() {
            job();
        }
    };
    when_layer_ready(&BUNDLED, move || {
        // The downloaded layer is only checked once the bundled answer is
        // in: activations in flight by then are seen. TypeScript cache
        // activation is part of bootstrap, which strictly precedes component
        // creation, so no activation can begin after this check for the
        // first webview.
        if DOWNLOADED.with(|layer| matches!(&layer.borrow().prepared, Prepared::Waiting(_))) {
            when_layer_ready(&DOWNLOADED, run);
        } else {
            run();
        }
    });
}

/// Queues `job` behind the layer's current preparation. An idle or ready
/// layer is already quiescent, so the job runs inline.
fn when_layer_ready(key: &'static LocalKey<RefCell<Layer>>, job: impl FnOnce() + 'static) {
    let mut job = Some(job);
    key.with(|layer| {
        let mut layer = layer.borrow_mut();
        if let Prepared::Waiting(jobs) = &mut layer.prepared
            && let Some(job) = job.take()
        {
            jobs.push(Box::new(job));
        }
    });
    // Not queued because the layer was idle or ready: already quiescent.
    if let Some(job) = job.take() {
        job();
    }
}

/// Starts a lookup-or-compile for one layer. Idempotent for the identifier
/// already waiting or active. A ready compiled list is remembered as the
/// fallback before replacement, so a failed recompile restores it instead of
/// dropping protection.
fn start_layer(
    key: &'static LocalKey<RefCell<Layer>>,
    identifier: String,
    json: String,
    jobs: Vec<ReadyJob>,
) {
    enum Begin {
        Compile(u64),
        RunJobsNow,
        Nothing,
    }
    let begin = key.with(|layer| {
        let mut layer = layer.borrow_mut();
        let same = layer.identifier.as_deref() == Some(identifier.as_str());
        match &mut layer.prepared {
            Prepared::Ready(_) if same => return Begin::RunJobsNow,
            Prepared::Waiting(waiting) if same => {
                waiting.extend(jobs);
                return Begin::Nothing;
            }
            Prepared::Idle | Prepared::Waiting(_) | Prepared::Ready(_) => {}
        }
        layer.generation += 1;
        let generation = layer.generation;
        if let (Prepared::Ready(Some(list)), Some(previous)) = (&layer.prepared, &layer.identifier)
        {
            layer.fallback = Some((previous.clone(), list.clone()));
        }
        let mut all_jobs = jobs;
        if let Prepared::Waiting(mut waiting) =
            std::mem::replace(&mut layer.prepared, Prepared::Idle)
        {
            // Jobs orphaned by a replaced activation still complete: their
            // waiters observe the new state and decide accordingly.
            all_jobs.append(&mut waiting);
        }
        layer.prepared = Prepared::Waiting(all_jobs);
        layer.identifier = Some(identifier.clone());
        Begin::Compile(generation)
    });
    match begin {
        Begin::Compile(generation) => lookup_or_compile(key, identifier, json, generation),
        // RunJobsNow only arises for callers that pre-checked activity and
        // therefore passed no jobs (prepare, whose job list is empty, and
        // activation, which handles the already-active case before calling).
        Begin::RunJobsNow | Begin::Nothing => {}
    }
}

fn finish_layer(
    key: &'static LocalKey<RefCell<Layer>>,
    generation: u64,
    result: Option<Retained<WKContentRuleList>>,
) {
    let previous = key.with(|layer| {
        let mut layer = layer.borrow_mut();
        if layer.generation != generation {
            return None;
        }
        if result.is_none() {
            // Compile or lookup failure: restore the last working downloaded
            // list when one exists. The failed ruleset never becomes active.
            if let Some((identifier, list)) = layer.fallback.take() {
                log::warn!(
                    "mybro/webview: downloaded content rules failed; keeping previous ruleset"
                );
                layer.identifier = Some(identifier);
                return Some(std::mem::replace(
                    &mut layer.prepared,
                    Prepared::Ready(Some(list)),
                ));
            }
        } else {
            layer.fallback = None;
        }
        Some(std::mem::replace(
            &mut layer.prepared,
            Prepared::Ready(result),
        ))
    });
    let Some(Prepared::Waiting(jobs)) = previous else {
        return;
    };
    for job in jobs {
        job();
    }
}

fn finish_layer_on_main(
    key: &'static LocalKey<RefCell<Layer>>,
    generation: u64,
    result: Option<Retained<WKContentRuleList>>,
) {
    if MainThreadMarker::new().is_some() {
        finish_layer(key, generation, result);
        return;
    }
    let result = result.map(SendableContentRuleList::new);
    DispatchQueue::main().exec_async(move || {
        dispatch2::run_on_main(move |mtm| {
            finish_layer(
                key,
                generation,
                result.map(|list| list.into_main_thread(mtm)),
            );
        });
    });
}

fn lookup_or_compile(
    key: &'static LocalKey<RefCell<Layer>>,
    identifier: String,
    json: String,
    generation: u64,
) {
    if !webkit() {
        finish_layer(key, generation, None);
        return;
    }
    let Some(store) = WKContentRuleListStore::default_store() else {
        log::warn!("mybro/webview: content blocking degraded: no WKContentRuleListStore");
        finish_layer(key, generation, None);
        return;
    };
    let wanted = NSString::from_str(&identifier);
    let found = block2::RcBlock::new(move |list: *mut WKContentRuleList, _error: *mut NSError| {
        // SAFETY: WebKit passes a live WKContentRuleList or null for the
        // duration of its completion callback.
        if let Some(list) = unsafe { Retained::retain(list) } {
            finish_layer_on_main(key, generation, Some(list));
            return;
        }
        // A lookup miss is expected the first time a ruleset is seen.
        // Compilation is started on main explicitly rather than assuming
        // which queue WebKit used for this completion block.
        let json = json.clone();
        let identifier = identifier.clone();
        DispatchQueue::main().exec_async(move || {
            start_compile(key, &identifier, &json, generation);
        });
    });
    store.lookup_list(&wanted, &found);
}

fn start_compile(
    key: &'static LocalKey<RefCell<Layer>>,
    identifier: &str,
    json: &str,
    generation: u64,
) {
    let Some(store) = WKContentRuleListStore::default_store() else {
        finish_layer(key, generation, None);
        return;
    };
    let wanted = NSString::from_str(identifier);
    let json = NSString::from_str(json);
    let compiled =
        block2::RcBlock::new(move |list: *mut WKContentRuleList, error: *mut NSError| {
            // SAFETY: WebKit passes a live WKContentRuleList or null for the
            // duration of its completion callback; error is NSError.
            if let Some(list) = unsafe { Retained::retain(list) } {
                finish_layer_on_main(key, generation, Some(list));
            } else {
                let description = error_description(error);
                DispatchQueue::main().exec_async(move || {
                    log::warn!("mybro/webview: content-rule compilation failed: {description}");
                    finish_layer(key, generation, None);
                });
            }
        });
    // The identifier carries the ruleset content hash, so an intact cached
    // compiled list is reused while changed rules compile separately.
    store.compile_list(&wanted, &json, &compiled);
}

fn error_description(error: *mut NSError) -> String {
    if error.is_null() {
        return "unknown content-rule-list compilation error".to_owned();
    }
    // SAFETY: the completion contract passes an NSError or null; the pointer
    // is live for the callback's duration and only borrowed here.
    unsafe { &*error }.localizedDescription().to_string()
}

// ---------------- downloaded activation future ----------------

struct ActivationShared {
    result: Option<bool>,
    waker: Option<Waker>,
}

/// The future a module call awaits while WebKit lookup/compilation runs on
/// the main thread.
pub(crate) struct Activation {
    shared: Arc<Mutex<ActivationShared>>,
}

impl Future for Activation {
    type Output = bool;
    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<bool> {
        // The pair of fields is written under one lock, so it is whole even
        // when a panic poisoned it.
        let mut shared = self.shared.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(result) = shared.result {
            return Poll::Ready(result);
        }
        shared.waker = Some(cx.waker().clone());
        Poll::Pending
    }
}

fn activation_pair() -> (Activation, Arc<dyn Fn(bool) + Send + Sync + 'static>) {
    let shared = Arc::new(Mutex::new(ActivationShared {
        result: None,
        waker: None,
    }));
    let completer_shared = Arc::clone(&shared);
    let completer: Arc<dyn Fn(bool) + Send + Sync> = Arc::new(move |result: bool| {
        let waker = {
            let mut shared = completer_shared
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if shared.result.is_some() {
                return;
            }
            shared.result = Some(result);
            shared.waker.take()
        };
        if let Some(waker) = waker {
            waker.wake();
        }
    });
    (Activation { shared }, completer)
}

/// Whether the layer currently holds the compiled list for `identifier`.
fn layer_active_with(key: &'static LocalKey<RefCell<Layer>>, identifier: &str) -> bool {
    key.with(|layer| {
        let layer = layer.borrow();
        matches!(&layer.prepared, Prepared::Ready(Some(_)))
            && layer.identifier.as_deref() == Some(identifier)
    })
}

/// Activates a converted ruleset as the downloaded layer. Resolves true when
/// WebKit produced a compiled list for it. A failed activation restores any
/// previously working downloaded ruleset inside the layer machinery, so
/// existing protection is never removed here.
pub(crate) fn activate_downloaded(json: String, fingerprint: String) -> Activation {
    let (activation, completer) = activation_pair();
    DispatchQueue::main().exec_async(move || {
        enum State {
            Active,
            Waiting,
            Fresh,
        }
        let identifier = format!("{DOWNLOADED_ID_PREFIX}.{fingerprint}");
        let state = DOWNLOADED.with(|layer| {
            let layer = layer.borrow();
            let same = layer.identifier.as_deref() == Some(identifier.as_str());
            match &layer.prepared {
                Prepared::Ready(Some(_)) if same => State::Active,
                Prepared::Waiting(_) if same => State::Waiting,
                Prepared::Idle | Prepared::Waiting(_) | Prepared::Ready(_) => State::Fresh,
            }
        });
        match state {
            State::Active => completer(true),
            State::Waiting => {
                when_layer_ready(&DOWNLOADED, move || {
                    completer(layer_active_with(&DOWNLOADED, &identifier));
                });
            }
            State::Fresh => {
                let job_identifier = identifier.clone();
                start_layer(
                    &DOWNLOADED,
                    identifier,
                    json,
                    vec![Box::new(move || {
                        completer(layer_active_with(&DOWNLOADED, &job_identifier));
                    })],
                );
            }
        }
    });
    activation
}

// ---------------- NSH module ----------------

/// Downloaded content-blocking ruleset cache, conversion and activation.
///
/// Every filesystem operation of the ruleset cache lives here rather than
/// in TypeScript: NSH's capability sandbox grants no `fs` write root to the
/// app, while this native code is part of the app itself. All inputs that
/// become paths are validated against their exact shapes, and every write is
/// a write-then-rename pair inside the target directory, so a reader never
/// observes a partial file.
#[module]
pub(crate) struct ContentBlocking;

/// Filter source lists are small text files; the declared source is under
/// 2 MiB and anything beyond this cannot be legitimate input.
const MAX_SOURCE_BYTES: usize = 4 * 1024 * 1024;

/// Cache metadata is a small JSON object; this bounds corrupted-input reads.
const MAX_METADATA_BYTES: u64 = 64 * 1024;

fn sha256_hex(bytes: &[u8]) -> String {
    crate::crx::hex(&Sha256::digest(bytes))
}

fn validate_sha256_hex(sha: &str) -> Result<(), String> {
    if sha.len() == 64 && sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err("hash is not sha256 hex".to_owned())
    }
}

fn validate_fingerprint(fingerprint: &str) -> Result<(), String> {
    // `<converter version>.<64 lowercase hex>` — the converter version joined
    // to the source hash. Anything else must never reach a filesystem path.
    let prefix = format!("{}.", filter_convert::CONVERTER_VERSION);
    let Some(hex) = fingerprint.strip_prefix(prefix.as_str()) else {
        return Err("fingerprint has no converter version".to_owned());
    };
    validate_sha256_hex(hex).map_err(|_| "fingerprint hash is invalid".to_owned())
}

fn validate_cache_dir(cache_dir: &str) -> Result<(), String> {
    if cache_dir.is_empty() || cache_dir.contains('\0') || !cache_dir.starts_with('/') {
        Err("invalid cache directory".to_owned())
    } else {
        Ok(())
    }
}

fn validate_file_name(name: &str, suffix: &str) -> Result<(), String> {
    let stem = name.strip_suffix(suffix).unwrap_or(name);
    let valid = !stem.is_empty()
        && stem.len() <= 80
        && stem
            .bytes()
            .all(|b| b.is_ascii_hexdigit() || b == b'.' || b == b'v' || b == b'c')
        && !stem.contains("..");
    if valid && name.ends_with(suffix) {
        Ok(())
    } else {
        Err("invalid cache file name".to_owned())
    }
}

fn atomic_write(path: &str, data: &[u8]) -> Result<(), String> {
    let tmp_path = format!("{path}.tmp");
    // Write-then-rename inside one directory: a reader never sees a partial
    // file, and an interrupted write leaves at worst an orphan nothing
    // references.
    std::fs::write(&tmp_path, data).map_err(|error| format!("write: {error}"))?;
    if let Ok(file) = std::fs::File::open(&tmp_path) {
        let _ = file.sync_all();
    }
    std::fs::rename(&tmp_path, path).map_err(|error| format!("rename: {error}"))?;
    Ok(())
}

#[module]
impl ContentBlocking {
    /// Writes a downloaded filter-list source into the cache, returning its
    /// sha256 hex. The write is content-addressed (`sources/<sha>.txt`) and
    /// atomic; an identical re-download is a no-op.
    pub(crate) async fn write_source(cache_dir: String, text: String) -> Result<String, String> {
        validate_cache_dir(&cache_dir)?;
        if text.len() > MAX_SOURCE_BYTES {
            return Err(format!("source too large: {} bytes", text.len()));
        }
        if !text.starts_with("[Adblock Plus") {
            return Err("source is not an Adblock Plus filter list".to_owned());
        }
        let sha = sha256_hex(text.as_bytes());
        let sources_dir = format!("{cache_dir}/sources");
        std::fs::create_dir_all(&sources_dir).map_err(|error| format!("sources dir: {error}"))?;
        let path = format!("{sources_dir}/{sha}.txt");
        if !std::path::Path::new(&path).exists() {
            atomic_write(&path, text.as_bytes())?;
        }
        Ok(sha)
    }

    /// Converts `sources/<sha>.txt` inside the cache directory into WebKit
    /// content-rule JSON, writes `rules/<fingerprint>.json` atomically, and
    /// resolves with the conversion statistics as a JSON string. Rejects on
    /// malformed input or filesystem failure; nothing outside the cache
    /// directory is touched.
    pub(crate) async fn convert_file(
        cache_dir: String,
        source_sha256: String,
    ) -> Result<String, String> {
        convert_file_impl(&cache_dir, &source_sha256)
    }

    /// Activates the downloaded layer from the cache. The rules file is read
    /// here, size-bounded and verified against the sha256 the metadata
    /// recorded at update time: a corrupted cache file rejects rather than
    /// compiling wrong rules. Resolves false when WebKit rejected the
    /// ruleset; the previously active downloaded ruleset stays in effect in
    /// that case.
    pub(crate) async fn activate(
        cache_dir: String,
        fingerprint: String,
        rules_sha256: String,
    ) -> Result<bool, String> {
        validate_cache_dir(&cache_dir)?;
        validate_fingerprint(&fingerprint)?;
        validate_sha256_hex(&rules_sha256)?;
        let path = format!("{cache_dir}/rules/{fingerprint}.json");
        let bytes =
            std::fs::read(&path).map_err(|error| format!("rules file unreadable: {error}"))?;
        if bytes.len() > MAX_GENERATED_JSON_BYTES {
            return Err(format!("rules file too large: {} bytes", bytes.len()));
        }
        if sha256_hex(&bytes) != rules_sha256 {
            return Err("rules file hash mismatch".to_owned());
        }
        let json = String::from_utf8(bytes).map_err(|_| "rules file is not UTF-8".to_owned())?;
        if !json.starts_with('[') {
            return Err("rules file is not a JSON array".to_owned());
        }
        Ok(activate_downloaded(json, fingerprint).await)
    }

    /// Reads the active-ruleset metadata JSON, or null when no update ever
    /// completed. Corruption is TypeScript's concern: this only bounds the
    /// read and returns the raw text.
    pub(crate) async fn read_metadata(cache_dir: String) -> Result<Option<String>, String> {
        validate_cache_dir(&cache_dir)?;
        let path = format!("{cache_dir}/active.json");
        let Ok(metadata) = std::fs::metadata(&path) else {
            return Ok(None);
        };
        if !metadata.is_file() || metadata.len() > MAX_METADATA_BYTES {
            return Ok(None);
        }
        match std::fs::read_to_string(&path) {
            Ok(text) => Ok(Some(text)),
            Err(_) => Ok(None),
        }
    }

    /// Atomically writes the active-ruleset metadata JSON. This is the commit
    /// point of an update: only after it lands does a later launch activate
    /// the new ruleset.
    pub(crate) async fn write_metadata(cache_dir: String, json: String) -> Result<(), String> {
        validate_cache_dir(&cache_dir)?;
        if json.len() as u64 > MAX_METADATA_BYTES || !json.starts_with('{') {
            return Err("invalid metadata".to_owned());
        }
        std::fs::create_dir_all(cache_dir.as_str())
            .map_err(|error| format!("cache dir: {error}"))?;
        atomic_write(&format!("{cache_dir}/active.json"), json.as_bytes())
    }

    /// Removes cache files no metadata references: interrupted writes
    /// (`.tmp`), superseded sources and superseded rulesets. The two keep
    /// names are validated as plain file names so nothing outside the cache
    /// layout is ever touched.
    pub(crate) async fn cleanup(
        cache_dir: String,
        keep_source: String,
        keep_rules: String,
    ) -> Result<(), String> {
        validate_cache_dir(&cache_dir)?;
        validate_file_name(&keep_source, ".txt")?;
        validate_file_name(&keep_rules, ".json")?;
        for (subdir, suffix, keep) in [
            ("sources", ".txt", keep_source.as_str()),
            ("rules", ".json", keep_rules.as_str()),
        ] {
            let dir = format!("{cache_dir}/{subdir}");
            let Ok(entries) = std::fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if name == keep || !name.ends_with(suffix) {
                    continue;
                }
                // Only plain files inside the layout are removed, never
                // directories or symlinks leading out of it.
                if entry.file_type().is_ok_and(|kind| kind.is_file()) {
                    let _ = std::fs::remove_file(entry.path());
                }
            }
        }
        Ok(())
    }
}

fn convert_file_impl(cache_dir: &str, source_sha256: &str) -> Result<String, String> {
    validate_cache_dir(cache_dir)?;
    validate_sha256_hex(source_sha256)?;
    let source_path = format!("{cache_dir}/sources/{source_sha256}.txt");
    let source = std::fs::read_to_string(&source_path)
        .map_err(|error| format!("source unreadable: {error}"))?;
    if source.len() > MAX_SOURCE_BYTES {
        return Err(format!("source too large: {} bytes", source.len()));
    }
    let conversion = filter_convert::convert_filter_list(&source)?;
    let fingerprint = format!("{}.{}", filter_convert::CONVERTER_VERSION, source_sha256);

    let rules_dir = format!("{cache_dir}/rules");
    std::fs::create_dir_all(&rules_dir).map_err(|error| format!("rules dir: {error}"))?;
    let final_path = format!("{rules_dir}/{fingerprint}.json");
    atomic_write(&final_path, conversion.json.as_bytes())?;

    let skipped = serde_json::Map::from_iter(
        conversion
            .skipped
            .iter()
            .map(|(k, v)| (k.clone(), serde_json::Value::from(*v as u64))),
    );
    let stats = serde_json::json!({
        "converter": filter_convert::CONVERTER_VERSION,
        "fingerprint": fingerprint,
        "rulesPath": final_path,
        "rulesBytes": conversion.json.len(),
        "rulesSha256": sha256_hex(conversion.json.as_bytes()),
        "inputLines": conversion.input_lines,
        "networkLines": conversion.network_lines,
        "blockSourceRules": conversion.block_source_rules,
        "exceptionSourceRules": conversion.exception_source_rules,
        "outputRules": conversion.output_rules,
        "skipped": skipped,
    });
    Ok(stats.to_string())
}

#[cfg(test)]
mod tests {
    use super::{bundled_ruleset_identifier, fnv1a64};

    #[test]
    fn ruleset_identifier_is_stable_and_content_scoped() {
        assert_eq!(fnv1a64(b""), 0xcbf2_9ce4_8422_2325);
        assert_eq!(bundled_ruleset_identifier(), bundled_ruleset_identifier());
        assert!(bundled_ruleset_identifier().starts_with("app.mybro.content-blocking.v1."));
    }
}
