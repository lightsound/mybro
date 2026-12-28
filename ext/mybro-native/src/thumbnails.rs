//! Sleep-wake thumbnail files: the narrow filesystem API behind the
//! viewport's wake placeholder, plus the process-local capture generation
//! registry the webview snapshot pipeline shares with it.
//!
//! Every filesystem operation of the thumbnail store lives here rather than
//! in TypeScript: NSH's capability sandbox grants no `fs` write root to the
//! app, while this native code is part of the app itself. All inputs that
//! become paths are validated against their exact shapes — tab ids are ASCII
//! alphanumerics and dashes only, so no traversal or separator can enter a
//! file name — and every write is a unique-temp-then-rename pair inside the
//! target directory, so a reader never observes a partial file.
//!
//! The capture generation registry answers the stale-completion race: a
//! snapshot whose completion arrives after a newer capture started, or after
//! the tab's file was removed (close), must never write. Generations are
//! process-local and monotonic per tab id; `remove` invalidates in-flight
//! captures by advancing the generation past whatever they carry.

use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Mutex, PoisonError},
};

use nsh_core::prelude::module;
use objc2_foundation::{NSData, NSDataBase64EncodingOptions, NSUUID};

/// Thumbnails are UI placeholders, not archives: a capture larger than this
/// is an implementation surprise and is dropped rather than stored. A
/// 480-point-wide JPEG at quality 0.6 of an ordinary page is tens of
/// kilobytes; the bound only guards against pathological encodes.
pub(crate) const MAX_THUMBNAIL_BYTES: usize = 256 * 1024;

static GENERATIONS: Mutex<BTreeMap<String, u64>> = Mutex::new(BTreeMap::new());

/// Advances the capture generation of one tab and answers it. Every new
/// capture invalidates the ones still in flight for the same tab.
pub(crate) fn next_capture_generation(tab_id: &str) -> u64 {
    // A poisoned lock is taken anyway: every write to the table is a single
    // insert or remove, so it is whole even after a panic.
    let mut generations = GENERATIONS.lock().unwrap_or_else(PoisonError::into_inner);
    let generation = generations.get(tab_id).copied().unwrap_or(0) + 1;
    generations.insert(tab_id.to_owned(), generation);
    generation
}

/// The generation a capture must still carry to be allowed to write.
pub(crate) fn capture_generation(tab_id: &str) -> u64 {
    GENERATIONS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get(tab_id)
        .copied()
        .unwrap_or(0)
}

/// Invalidates every capture of the tab currently in flight: close removes
/// the file, and a completion that started before close must not recreate it.
pub(crate) fn invalidate_captures(tab_id: &str) {
    next_capture_generation(tab_id);
}

/// Tab ids become file names verbatim, so the alphabet excludes every
/// separator, dot and non-ASCII byte: `<base36 time>-<sequence>` is the only
/// shape the app allocates, and nothing else may reach the filesystem.
pub(crate) fn validate_tab_id(tab_id: &str) -> Result<(), String> {
    let valid = !tab_id.is_empty()
        && tab_id.len() <= 64
        && tab_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-');
    if valid {
        Ok(())
    } else {
        Err("invalid tab id".to_owned())
    }
}

fn validate_data_dir(data_dir: &str) -> Result<(), String> {
    if data_dir.is_empty() || data_dir.contains('\0') || !data_dir.starts_with('/') {
        Err("invalid data directory".to_owned())
    } else {
        Ok(())
    }
}

fn thumbnails_dir(data_dir: &str) -> String {
    format!("{data_dir}/thumbnails")
}

fn thumbnail_path(data_dir: &str, tab_id: &str) -> String {
    format!("{}/{tab_id}.jpg", thumbnails_dir(data_dir))
}

/// The JPEG magic bytes: a capture or file failing this is not what the
/// pipeline writes, so it is dropped (capture) or treated as absent (read).
fn valid_jpeg_bytes(bytes: &[u8]) -> bool {
    bytes.len() >= 4 && bytes.len() <= MAX_THUMBNAIL_BYTES && bytes.starts_with(&[0xff, 0xd8, 0xff])
}

/// Writes one validated thumbnail atomically: a unique sibling temp file,
/// flushed, then renamed over the destination. A crash can leave the temp
/// file behind; cleanup collects it, and the reader never sees it because
/// the final name only appears with complete contents.
pub(crate) fn write_thumbnail(data_dir: &str, tab_id: &str, jpeg: &[u8]) -> Result<(), String> {
    validate_data_dir(data_dir)?;
    validate_tab_id(tab_id)?;
    if !valid_jpeg_bytes(jpeg) {
        return Err(format!(
            "capture is not a bounded JPEG: {} bytes",
            jpeg.len()
        ));
    }
    let dir = thumbnails_dir(data_dir);
    std::fs::create_dir_all(&dir).map_err(|error| format!("thumbnails dir: {error}"))?;
    // Foundation's documented NSUUID API, the same uniqueness source the
    // download layout uses.
    let token = NSUUID::UUID().UUIDString().to_string().to_lowercase();
    let tmp = format!("{dir}/{tab_id}.jpg.tmp-{token}");
    std::fs::write(&tmp, jpeg).map_err(|error| format!("write: {error}"))?;
    if let Ok(file) = std::fs::File::open(&tmp) {
        let _ = file.sync_all();
    }
    let path = thumbnail_path(data_dir, tab_id);
    if let Err(error) = std::fs::rename(&tmp, &path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("rename: {error}"));
    }
    Ok(())
}

fn read_thumbnail(data_dir: &str, tab_id: &str) -> Result<Option<String>, String> {
    validate_data_dir(data_dir)?;
    validate_tab_id(tab_id)?;
    let path = thumbnail_path(data_dir, tab_id);
    let Ok(metadata) = std::fs::metadata(&path) else {
        return Ok(None);
    };
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_THUMBNAIL_BYTES as u64 {
        return Ok(None);
    }
    let Ok(bytes) = std::fs::read(&path) else {
        return Ok(None);
    };
    if !valid_jpeg_bytes(&bytes) {
        // A corrupt or replaced file is the same product condition as no
        // file: the wake placeholder simply does not appear.
        return Ok(None);
    }
    // Foundation's documented base64 encoding: no extra dependency for a
    // bounded one-shot encode.
    let data = NSData::with_bytes(&bytes);
    let encoded = data.base64EncodedStringWithOptions(NSDataBase64EncodingOptions::empty());
    Ok(Some(format!("data:image/jpeg;base64,{encoded}")))
}

fn remove_thumbnail_file(data_dir: &str, tab_id: &str) -> Result<(), String> {
    validate_data_dir(data_dir)?;
    validate_tab_id(tab_id)?;
    let path = thumbnail_path(data_dir, tab_id);
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("remove: {error}")),
    }
}

/// One directory entry of the thumbnail store the cleanup is allowed to
/// remove: a final capture whose tab id is no longer live, or an interrupted
/// temp file. Anything else — foreign names, directories, symlinks — stays.
fn cleanup_candidate(name: &str, keep: &BTreeSet<String>) -> bool {
    if name.contains(".jpg.tmp-") {
        return true;
    }
    let Some(stem) = name.strip_suffix(".jpg") else {
        return false;
    };
    validate_tab_id(stem).is_ok() && !keep.contains(stem)
}

fn cleanup_thumbnails(data_dir: &str, keep: &BTreeSet<String>) -> Result<(), String> {
    validate_data_dir(data_dir)?;
    let dir = thumbnails_dir(data_dir);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !cleanup_candidate(&name, keep) {
            continue;
        }
        // Only plain files inside the layout are removed, never directories
        // or symlinks leading out of it; file_type does not follow symlinks.
        if entry.file_type().is_ok_and(|kind| kind.is_file()) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
    Ok(())
}

/// Sleep-wake thumbnail files under `<dataDir>/thumbnails`.
///
/// This is the narrow file API the wake placeholder reads and tab teardown
/// deletes through, so the renderer never needs a filesystem grant. Every
/// input that becomes a path is validated against its exact shape, reads are
/// size-bounded and magic-checked, and corruption or absence both resolve to
/// null rather than an error: a thumbnail is a best-effort placeholder,
/// never a correctness dependency. There is deliberately no write method —
/// only the native capture pipeline writes thumbnails.
#[module]
pub(crate) struct Thumbnails;

#[module]
impl Thumbnails {
    /// Reads `<tabId>.jpg` as a `data:image/jpeg;base64,` URL, or null when
    /// the file is missing, unreadable, oversized or not a valid JPEG.
    pub(crate) async fn read(data_dir: String, tab_id: String) -> Result<Option<String>, String> {
        read_thumbnail(&data_dir, &tab_id)
    }

    /// Removes one tab's thumbnail and invalidates any capture of it still
    /// in flight, so a completion racing close cannot recreate the file.
    /// Removing what does not exist is a success.
    pub(crate) async fn remove(data_dir: String, tab_id: String) -> Result<(), String> {
        validate_tab_id(&tab_id)?;
        invalidate_captures(&tab_id);
        remove_thumbnail_file(&data_dir, &tab_id)
    }

    /// Removes thumbnail files whose tab id is not in `keep_tab_ids` and
    /// every interrupted temp file. Foreign names, directories and symlinks
    /// are left untouched. A missing store directory is a success.
    pub(crate) async fn cleanup(data_dir: String, keep_tab_ids: Vec<String>) -> Result<(), String> {
        let mut keep = BTreeSet::new();
        for tab_id in &keep_tab_ids {
            validate_tab_id(tab_id)?;
            keep.insert(tab_id.clone());
        }
        cleanup_thumbnails(&data_dir, &keep)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn jpeg() -> Vec<u8> {
        vec![0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]
    }

    #[test]
    fn tab_id_validation_accepts_the_allocated_shape() {
        validate_tab_id("mk2v3x9-1").unwrap();
        validate_tab_id("ABCabc123-99").unwrap();
        validate_tab_id(&"a".repeat(64)).unwrap();
    }

    #[test]
    fn tab_id_validation_rejects_everything_pathlike() {
        for bad in [
            "", "../etc", "a/b", "a\\b", "a.b", "a b", "a\0b", "..", "münchen",
        ] {
            assert!(validate_tab_id(bad).is_err(), "{bad:?} must not validate");
        }
        assert!(
            validate_tab_id(&"a".repeat(65)).is_err(),
            "overlong ids must not validate"
        );
    }

    #[test]
    fn data_dir_validation_requires_an_absolute_clean_root() {
        validate_data_dir("/tmp/data").unwrap();
        assert!(validate_data_dir("").is_err());
        assert!(validate_data_dir("relative/path").is_err());
        assert!(validate_data_dir("/tmp/with\0nul").is_err());
    }

    fn sized_jpeg(len: usize) -> Vec<u8> {
        let mut bytes = jpeg();
        bytes.resize(len, 0);
        bytes
    }

    #[test]
    fn jpeg_validation_bounds_magic_and_size() {
        assert!(valid_jpeg_bytes(&jpeg()));
        assert!(!valid_jpeg_bytes(&[]));
        assert!(!valid_jpeg_bytes(&[0xff, 0xd8]));
        assert!(!valid_jpeg_bytes(&[0xff, 0xd8, 0xff]));
        assert!(!valid_jpeg_bytes(b"%PDF-not-jpeg"));
        // len 4 with magic is the smallest acceptable shape
        assert!(valid_jpeg_bytes(&[0xff, 0xd8, 0xff, 0x00]));
        assert!(valid_jpeg_bytes(&sized_jpeg(MAX_THUMBNAIL_BYTES)));
        assert!(!valid_jpeg_bytes(&sized_jpeg(MAX_THUMBNAIL_BYTES + 1)));
    }

    #[test]
    fn generations_advance_monotonically_per_tab() {
        let tab = "gentest-monotonic";
        let first = next_capture_generation(tab);
        let second = next_capture_generation(tab);
        assert!(second > first);
        assert_eq!(capture_generation(tab), second);
        assert_eq!(capture_generation("gentest-never-seen"), 0);
    }

    #[test]
    fn invalidation_suppresses_in_flight_generations() {
        let tab = "gentest-invalidate";
        let in_flight = next_capture_generation(tab);
        invalidate_captures(tab);
        assert!(capture_generation(tab) > in_flight);
    }

    #[test]
    fn cleanup_candidate_matches_only_store_shapes() {
        let keep = BTreeSet::from(["alive-1".to_owned()]);
        assert!(cleanup_candidate("gone-2.jpg", &keep));
        assert!(!cleanup_candidate("alive-1.jpg", &keep));
        assert!(cleanup_candidate("alive-1.jpg.tmp-abc", &keep));
        assert!(!cleanup_candidate("foreign.txt", &keep));
        assert!(!cleanup_candidate("no-dot-jpg", &keep));
        assert!(!cleanup_candidate(".jpg", &keep));
        assert!(!cleanup_candidate("evil..jpg", &keep));
        assert!(!cleanup_candidate("slash/j.jpg", &keep));
    }

    // A small base64 decoder kept out of the dependency tree for one test
    // assertion: production encoding goes through NSData, and the round-trip
    // test only needs to undo it.
    fn base64_decode(text: &str) -> Vec<u8> {
        let alphabet: Vec<u8> = (b'A'..=b'Z')
            .chain(b'a'..=b'z')
            .chain(b'0'..=b'9')
            .chain(*b"+/")
            .collect();
        let mut out = Vec::new();
        let mut acc = 0u32;
        let mut bits = 0u32;
        for byte in text.bytes() {
            if byte == b'=' {
                break;
            }
            let value = alphabet.iter().position(|b| *b == byte).expect("base64");
            let value = u32::try_from(value).unwrap();
            acc = (acc << 6) | value;
            bits += 6;
            if bits >= 8 {
                bits -= 8;
                out.push(u8::try_from((acc >> bits) & 0xff).unwrap());
            }
        }
        out
    }

    #[test]
    fn write_read_remove_cycle_round_trips_bytes() {
        let root = tempfile::tempdir().expect("tempdir");
        let dir = root.path().to_string_lossy().into_owned();
        let tab = "roundtrip-1";
        write_thumbnail(&dir, tab, &jpeg()).expect("write");
        let read = read_thumbnail(&dir, tab).expect("read");
        let Some(url) = read else {
            panic!("written thumbnail must read back");
        };
        assert!(url.starts_with("data:image/jpeg;base64,"));
        assert_eq!(
            base64_decode(url.trim_start_matches("data:image/jpeg;base64,")),
            jpeg()
        );
        remove_thumbnail_file(&dir, tab).expect("remove");
        assert_eq!(read_thumbnail(&dir, tab).expect("read"), None);
        // removing what is absent is a success, not an error
        remove_thumbnail_file(&dir, tab).expect("remove absent");
    }

    #[test]
    fn write_rejects_non_jpeg_and_bad_ids() {
        let root = tempfile::tempdir().expect("tempdir");
        let dir = root.path().to_string_lossy().into_owned();
        assert!(write_thumbnail(&dir, "ok-1", b"%PDF-1.7 fake").is_err());
        assert!(write_thumbnail(&dir, "../evil", &jpeg()).is_err());
        assert!(write_thumbnail("relative", "ok-1", &jpeg()).is_err());
        assert!(!root.path().join("thumbnails").join("ok-1.jpg").exists());
    }

    #[test]
    fn read_treats_corruption_as_absence() {
        let root = tempfile::tempdir().expect("tempdir");
        let dir = root.path().to_string_lossy().into_owned();
        let store = root.path().join("thumbnails");
        std::fs::create_dir_all(&store).expect("mkdir");
        std::fs::write(store.join("corrupt-1.jpg"), b"not a jpeg at all").expect("seed");
        assert_eq!(read_thumbnail(&dir, "corrupt-1").expect("read"), None);
        // an oversized file is also absent, even with valid magic
        let mut big = vec![0xff, 0xd8, 0xff, 0xe0];
        big.resize(MAX_THUMBNAIL_BYTES + 1, 0);
        std::fs::write(store.join("big-1.jpg"), &big).expect("seed big");
        assert_eq!(read_thumbnail(&dir, "big-1").expect("read"), None);
    }

    #[test]
    fn cleanup_removes_orphans_and_temps_but_keeps_live_and_foreign() {
        let root = tempfile::tempdir().expect("tempdir");
        let dir = root.path().to_string_lossy().into_owned();
        let store = root.path().join("thumbnails");
        std::fs::create_dir_all(&store).expect("mkdir");
        for name in [
            "live-1.jpg",
            "dead-2.jpg",
            "live-1.jpg.tmp-abc",
            "foreign.txt",
            "dead-3.jpg.bak",
        ] {
            std::fs::write(store.join(name), b"x").expect("seed");
        }
        let keep = BTreeSet::from(["live-1".to_owned()]);
        cleanup_thumbnails(&dir, &keep).expect("cleanup");
        assert!(store.join("live-1.jpg").exists());
        assert!(store.join("foreign.txt").exists());
        assert!(store.join("dead-3.jpg.bak").exists());
        assert!(!store.join("dead-2.jpg").exists());
        assert!(!store.join("live-1.jpg.tmp-abc").exists());
    }

    #[test]
    fn cleanup_never_follows_symlinks() {
        let root = tempfile::tempdir().expect("tempdir");
        let dir = root.path().to_string_lossy().into_owned();
        let store = root.path().join("thumbnails");
        std::fs::create_dir_all(&store).expect("mkdir");
        let outside = root.path().join("outside.jpg");
        std::fs::write(&outside, b"x").expect("seed outside");
        std::os::unix::fs::symlink(&outside, store.join("dead-9.jpg")).expect("symlink");
        let keep = BTreeSet::new();
        cleanup_thumbnails(&dir, &keep).expect("cleanup");
        // the symlink is not a plain file: it survives, and so does its target
        store.join("dead-9.jpg").symlink_metadata().unwrap();
        assert!(outside.exists());
    }

    #[test]
    fn cleanup_missing_directory_is_a_success() {
        let root = tempfile::tempdir().expect("tempdir");
        let dir = root.path().to_string_lossy().into_owned();
        cleanup_thumbnails(&dir, &BTreeSet::new()).expect("cleanup of missing dir");
    }
}
