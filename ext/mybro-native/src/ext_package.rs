//! Local extension-package validation, copying and tree hashing.
//!
//! This is mybro's security boundary for user-selected folders and zips. It
//! deliberately does not trust WebKit's archive extraction: archives are
//! validated before and while they are written, copied trees are sealed
//! read-only, and the deterministic tree hash later binds the user's consent
//! to the exact bytes that were inspected.

use std::collections::{BTreeSet, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{Cursor, Read as _, Write as _};
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt as _};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use sha2::{Digest as _, Sha256};
use unicode_normalization::UnicodeNormalization as _;
use zip::write::{SimpleFileOptions, ZipWriter};
use zip::{CompressionMethod, ZipArchive};

pub(crate) const MAX_ARCHIVE_BYTES: u64 = 64 << 20;
pub(crate) const MAX_ENTRIES: usize = 4_000;
pub(crate) const MAX_DEPTH: usize = 16;
pub(crate) const MAX_WRITTEN: u64 = 64 << 20;
const MAX_MANIFEST: u64 = 1 << 20;
const MAX_COMPONENT: usize = 255;
pub(crate) const TEMP_PREFIX: &str = ".tmp-";
const SUPPORTED_API_PERMISSIONS: [&str; 3] = ["alarms", "storage", "tabs"];

pub(crate) type Result<T> = std::result::Result<T, String>;

/// A refusal with its reason, in whatever `Result` the caller returns.
pub(crate) fn refuse<T>(why: impl Into<String>) -> Result<T> {
    Err(why.into())
}

/// The manifest facts and v1 policy decision of an already unpacked tree.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ManifestPolicy {
    pub name: String,
    pub version: String,
    pub required_permissions: Vec<String>,
    pub optional_permissions: Vec<String>,
    pub required_host_patterns: Vec<String>,
    pub optional_host_patterns: Vec<String>,
    pub warnings: Vec<String>,
    pub unsupported_features: Vec<String>,
    pub file_count: u64,
    pub byte_size: u64,
}

/// The checked relative path of an archive entry.
fn entry_path(name: &str) -> Result<Option<PathBuf>> {
    let mut parts: Vec<&str> = name.split('/').collect();
    if name.ends_with('/') {
        parts.pop();
    }
    if parts.len() > MAX_DEPTH {
        return refuse("the archive is nested too deeply");
    }
    for part in &parts {
        let bad = part.is_empty()
            || *part == "."
            || *part == ".."
            || part.len() > MAX_COMPONENT
            || part
                .chars()
                .any(|c| c.is_control() || c == '\\' || c == '\0' || c == ':')
            || part.ends_with(['.', ' '])
            || windows_reserved(part);
        if bad {
            return refuse("the archive holds an unsafe file name");
        }
    }
    let path: PathBuf = parts.iter().collect();
    if !path.components().all(|c| matches!(c, Component::Normal(_))) {
        return refuse("the archive holds an unsafe file name");
    }
    Ok(Some(path))
}

fn windows_reserved(part: &str) -> bool {
    let stem = part
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    match stem.as_str() {
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" => true,
        s => s
            .strip_prefix("COM")
            .or_else(|| s.strip_prefix("LPT"))
            .is_some_and(|n| {
                matches!(
                    n,
                    "1" | "2"
                        | "3"
                        | "4"
                        | "5"
                        | "6"
                        | "7"
                        | "8"
                        | "9"
                        | "\u{b9}"
                        | "\u{b2}"
                        | "\u{b3}"
                )
            }),
    }
}

/// How the file system may see a name: case and Unicode form do not tell
/// entries apart on APFS.
fn fold(path: &Path) -> String {
    path.to_string_lossy()
        .nfd()
        .collect::<String>()
        .to_lowercase()
        .nfc()
        .collect()
}

const S_IFMT: u32 = 0o170_000;
const S_IFREG: u32 = 0o100_000;
const S_IFDIR: u32 = 0o040_000;

pub(crate) fn temporary_name() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |duration| duration.as_nanos());
    format!(
        "{TEMP_PREFIX}{}-{}-{}",
        std::process::id(),
        now,
        NEXT.fetch_add(1, Ordering::Relaxed)
    )
}

/// Unpacks already size-capped zip `bytes` into `dest`, which must not exist
/// yet. CRX/XPI packaging is policy-rejected by the caller and CRX magic is
/// rejected here too, even when its payload is zip-like.
pub(crate) fn unpack(bytes: &[u8], dest: &Path) -> Result<()> {
    if bytes.starts_with(b"Cr24") {
        return refuse(
            "CRX extension packages are not supported; choose an unpacked folder or a .zip file",
        );
    }
    if bytes.len() as u64 > MAX_ARCHIVE_BYTES {
        return refuse("the archive is larger than 64 MB");
    }
    let parent = dest.parent().ok_or("no parent directory")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let temp = parent.join(temporary_name());
    let done = extract(bytes, &temp)
        .and_then(|()| check_manifest(&temp))
        .and_then(|()| seal_and_place(&temp, dest));
    if done.is_err() {
        let _ = remove_tree(&temp);
    }
    done
}

/// Seals an extracted tree read-only and moves it into place. macOS refuses
/// to rename a directory without write permission, so the top is unsealed
/// for the rename and sealed again at the destination. On failure the temp
/// tree is the caller's to remove.
pub(crate) fn seal_and_place(temp: &Path, dest: &Path) -> Result<()> {
    seal(temp)
        .and_then(|()| set_mode(temp, 0o700))
        .map_err(|e| e.to_string())?;
    fs::rename(temp, dest).map_err(|e| e.to_string())?;
    set_mode(dest, 0o555).map_err(|e| {
        let _ = remove_tree(dest);
        e.to_string()
    })
}

/// Options to read a file without following a link in the last part of its
/// path (`O_NOFOLLOW`) and without blocking on a FIFO (`O_NONBLOCK`). For a
/// tree mybro unpacked itself, macOS also refuses links anywhere in the
/// path (`O_NOFOLLOW_ANY`).
pub(crate) fn no_follow(own_tree: bool) -> OpenOptions {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    OpenOptionsExt::custom_flags(
        &mut options,
        if own_tree { 0x2000_0000 } else { 0x100 } | 0x4,
    );
    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    let _ = own_tree;
    options
}

/// Opens a regular file without following a link, verifies that it is still
/// the file first inspected, and reads it at most `limit` bytes.
fn read_plain_file(path: &Path, before: &fs::Metadata, limit: u64, root: &Path) -> Result<Vec<u8>> {
    let file = no_follow(true).open(path).map_err(|e| e.to_string())?;
    let held = file.metadata().map_err(|e| e.to_string())?;
    #[cfg(unix)]
    let (same, linked) = {
        use std::os::unix::fs::MetadataExt as _;
        (
            (held.dev(), held.ino()) == (before.dev(), before.ino()),
            held.nlink() > 1,
        )
    };
    #[cfg(not(unix))]
    let (same, linked) = (true, false);
    if linked {
        return refuse("a file in the folder is a hard link; copy the folder and choose the copy");
    }
    let inside = path.starts_with(root);
    if !held.is_file() || !same || !inside {
        return refuse("the folder changed while it was read");
    }
    let mut bytes = Vec::new();
    file.take(limit.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > limit {
        return refuse("the folder is larger than 64 MB");
    }
    Ok(bytes)
}

/// Packs the folder `root` as a zip for `unpack`, which then holds it to the
/// same rules as any archive.
///
/// Hidden entries are left out.
///
/// # Errors
///
/// Refuses a link, a file that changes while it is read and anything over
/// the limits. A failure to read the folder is returned as its message.
pub fn zip_folder(root: &Path) -> Result<Vec<u8>> {
    zip_folder_capped(root, MAX_WRITTEN)
}

/// `zip_folder` with the byte cap the caller's route actually enforces at
/// extraction.
///
/// The chrome route accepts archives far larger than the scoped route's
/// 64 MB (its own cap is 256 MB), so harness packing of real-world chrome
/// packages must not hold the scoped cap. Nothing is weakened — the
/// extraction the package later goes through re-validates everything.
///
/// # Errors
///
/// The refusals of `zip_folder`, with `max_written` as the byte limit.
pub fn zip_folder_capped(root: &Path, max_written: u64) -> Result<Vec<u8>> {
    fn add(
        zip: &mut ZipWriter<Cursor<Vec<u8>>>,
        root: &Path,
        dir: &Path,
        depth: usize,
        count: &mut usize,
        bytes: &mut u64,
        max_written: u64,
    ) -> Result<()> {
        if depth > MAX_DEPTH {
            return refuse("the folder is nested too deeply");
        }
        for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let (path, name) = (
                entry.path(),
                entry.file_name().to_string_lossy().into_owned(),
            );
            if name.starts_with('.') {
                continue;
            }
            let kind = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
            *count += 1;
            if *count > MAX_ENTRIES {
                return refuse("the folder has too many files");
            }
            if kind.is_dir() {
                add(zip, root, &path, depth + 1, count, bytes, max_written)?;
            } else if kind.is_file() {
                let data = read_plain_file(&path, &kind, max_written.saturating_sub(*bytes), root)?;
                *bytes += data.len() as u64;
                let parts: Option<Vec<&str>> = path
                    .strip_prefix(root)
                    .map_err(|e| e.to_string())?
                    .components()
                    .map(|c| c.as_os_str().to_str())
                    .collect();
                let Some(parts) = parts else {
                    return refuse("the folder holds an unsafe file name");
                };
                let relative = parts.join("/");
                zip.start_file(
                    relative,
                    SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
                )
                .map_err(|e| e.to_string())?;
                zip.write_all(&data).map_err(|e| e.to_string())?;
            } else {
                return refuse("the folder has a link or another kind of file");
            }
        }
        Ok(())
    }
    let canonical = fs::canonicalize(root).map_err(|e| e.to_string())?;
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    add(
        &mut zip,
        &canonical,
        &canonical,
        0,
        &mut 0,
        &mut 0,
        max_written,
    )?;
    Ok(zip.finish().map_err(|e| e.to_string())?.into_inner())
}

/// What one archive extraction wrote and what it deliberately left out. The
/// exclusion list only ever carries entries the caller asked to skip by name;
/// on the Chrome-compat route these are sourcemaps disclosed in consent while
/// the publisher-signed hash binds the original bytes.
#[derive(Clone, Debug, Default)]
pub(crate) struct Extraction {
    pub written_files: u64,
    pub written_bytes: u64,
    pub excluded: Vec<(String, u64)>,
}

fn extract(zip_bytes: &[u8], temp: &Path) -> Result<()> {
    extract_with(zip_bytes, temp, MAX_WRITTEN, false).map(|_| ())
}

/// Shared hardened zip extraction. `max_written` caps the bytes written to
/// disk; when `exclude_sourcemaps` is set, entries whose name ends in `.map`
/// are not written at all and are reported instead — the decision is made on
/// the UTF-8 entry name before any decompression happens for that entry.
pub(crate) fn extract_with(
    zip_bytes: &[u8],
    temp: &Path,
    max_written: u64,
    exclude_sourcemaps: bool,
) -> Result<Extraction> {
    let mut archive = ZipArchive::new(Cursor::new(zip_bytes))
        .map_err(|_| "not a valid zip archive".to_owned())?;
    if archive.len() > MAX_ENTRIES {
        return refuse("the archive has too many files");
    }
    archive
        .validate_header_consistency()
        .map_err(|_| "the archive's headers disagree".to_owned())?;
    // Not create_dir_all: extraction must start from a folder that did not
    // exist, so an existing `temp` is refused rather than written into.
    fs::DirBuilder::new()
        .recursive(false)
        .create(temp)
        .map_err(|e| e.to_string())?;
    let mut seen = HashSet::new();
    let mut written = 0u64;
    let mut report = Extraction::default();
    for i in 0..archive.len() {
        let entry = archive
            .by_index_raw(i)
            .map_err(|_| "not a valid zip archive".to_owned())?;
        let name = std::str::from_utf8(entry.name_raw())
            .map_err(|_| "the archive holds a file name that is not UTF-8".to_owned())?
            .to_owned();
        if entry.encrypted() {
            return refuse("the archive is encrypted");
        }
        let kind = entry.unix_mode().map(|m| m & S_IFMT).filter(|k| *k != 0);
        let dir = name.ends_with('/');
        if entry.is_symlink() || kind.is_some_and(|k| k != if dir { S_IFDIR } else { S_IFREG }) {
            return refuse("the archive holds a link or special file");
        }
        let Some(path) = entry_path(&name)? else {
            continue;
        };
        if !seen.insert(fold(&path)) {
            return refuse("the archive holds two files with the same name");
        }
        let target = temp.join(&path);
        if dir {
            fs::create_dir_all(&target).map_err(|e| e.to_string())?;
            continue;
        }
        if !matches!(
            entry.compression(),
            CompressionMethod::Stored | CompressionMethod::Deflated
        ) {
            return refuse("the archive uses an unsupported compression method");
        }
        drop(entry);
        let mut entry = archive
            .by_index(i)
            .map_err(|_| "not a valid zip archive".to_owned())?;
        // Byte-exact on purpose: only the lowercase suffix toolchains emit is a
        // source map, and `.MAP` is kept like any other file.
        if exclude_sourcemaps && name.as_bytes().ends_with(b".map") {
            report.excluded.push((name, entry.size()));
            continue;
        }
        if let Some(dir) = target.parent() {
            fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let mut options = OpenOptions::new();
        #[cfg(unix)]
        options.mode(0o600);
        let mut file = options
            .write(true)
            .create_new(true)
            .open(&target)
            .map_err(|e| e.to_string())?;
        let room = max_written - written;
        let copied = std::io::copy(&mut (&mut entry).take(room + 1), &mut file)
            .map_err(|_| "the archive is damaged".to_owned())?;
        if copied > room {
            return refuse(format!(
                "the archive unpacks to more than {} MB",
                max_written >> 20
            ));
        }
        written += copied;
        report.written_files += 1;
        file.flush().map_err(|e| e.to_string())?;
    }
    report.written_bytes = written;
    Ok(report)
}

pub(crate) fn check_manifest(dir: &Path) -> Result<()> {
    let path = dir.join("manifest.json");
    let meta = fs::symlink_metadata(&path)
        .map_err(|_| "no manifest.json at the top of the archive".to_owned())?;
    if !meta.is_file() || meta.len() > MAX_MANIFEST {
        return refuse("manifest.json is missing or too large");
    }
    Ok(())
}

/// Files `0444`, directories `0555`, children before their parent.
pub(crate) fn seal(dir: &Path) -> std::io::Result<()> {
    for entry in fs::read_dir(dir)? {
        let path = entry?.path();
        if fs::symlink_metadata(&path)?.is_dir() {
            seal(&path)?;
        } else {
            set_mode(&path, 0o444)?;
        }
    }
    set_mode(dir, 0o555)
}

pub(crate) fn set_mode(path: &Path, mode: u32) -> std::io::Result<()> {
    #[cfg(unix)]
    return fs::set_permissions(path, fs::Permissions::from_mode(mode));
    #[cfg(not(unix))]
    {
        let mut permissions = fs::metadata(path)?.permissions();
        permissions.set_readonly(mode & 0o200 == 0);
        fs::set_permissions(path, permissions)
    }
}

/// Deletes a tree whose directories may be read-only.
pub(crate) fn remove_tree(path: &Path) -> std::io::Result<()> {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return Ok(());
    };
    if meta.is_dir() {
        set_mode(path, 0o700)?;
        for entry in fs::read_dir(path)? {
            remove_tree(&entry?.path())?;
        }
        fs::remove_dir(path)
    } else {
        fs::remove_file(path)
    }
}

pub(crate) fn walk(root: &Path, dir: &Path, out: &mut Vec<String>) -> std::io::Result<()> {
    for entry in fs::read_dir(dir)? {
        let path = entry?.path();
        let meta = fs::symlink_metadata(&path)?;
        if meta.is_dir() {
            walk(root, &path, out)?;
        } else if meta.is_file() {
            let rel = path.strip_prefix(root).map_err(std::io::Error::other)?;
            out.push(
                rel.to_str()
                    .ok_or_else(|| std::io::Error::other("a file name is not UTF-8"))?
                    .to_owned(),
            );
        } else {
            return Err(std::io::Error::other(
                "the extension holds a link or special file",
            ));
        }
    }
    Ok(())
}

fn tree_paths(dir: &Path) -> std::io::Result<Vec<String>> {
    let mut paths = Vec::new();
    walk(dir, dir, &mut paths)?;
    paths.sort();
    Ok(paths)
}

/// sha256 over `len(path) ‖ path ‖ len(data) ‖ data` for every file, by
/// sorted relative path.
pub(crate) fn tree_sha256(dir: &Path) -> std::io::Result<String> {
    let mut hash = Sha256::new();
    for rel in tree_paths(dir)? {
        let data = fs::read(dir.join(&rel))?;
        hash.update((rel.len() as u64).to_be_bytes());
        hash.update(rel.as_bytes());
        hash.update((data.len() as u64).to_be_bytes());
        hash.update(&data);
    }
    Ok(crate::crx::hex(&hash.finalize()))
}

fn string_array(manifest: &serde_json::Value, key: &str) -> Result<Vec<String>> {
    let Some(value) = manifest.get(key) else {
        return Ok(Vec::new());
    };
    let Some(items) = value.as_array() else {
        return refuse(format!("manifest.json field \"{key}\" must be an array"));
    };
    let mut out = Vec::new();
    for item in items {
        let Some(text) = item.as_str() else {
            return refuse(format!(
                "manifest.json field \"{key}\" must contain only strings"
            ));
        };
        out.push(text.to_owned());
    }
    Ok(out)
}

fn hostish(permission: &str) -> bool {
    permission == "<all_urls>" || permission.contains("://")
}

fn file_scheme(pattern: &str) -> bool {
    let pattern = pattern.trim_start();
    pattern
        .as_bytes()
        .get(..5)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case(b"file:"))
}

fn validate_match_scheme(pattern: &str) -> Result<()> {
    if file_scheme(pattern) {
        return refuse(
            "file-scheme extension access is not supported; remove file: match patterns",
        );
    }
    if pattern == "<all_urls>" {
        return Ok(());
    }
    let Some((scheme, _)) = pattern.split_once("://") else {
        return Ok(());
    };
    if !matches!(scheme, "http" | "https" | "*") {
        return refuse(format!(
            "match pattern scheme \"{scheme}\" is outside the supported set: http, https, *"
        ));
    }
    Ok(())
}

fn classify_permissions(
    values: &[String],
    required: bool,
    apis: &mut BTreeSet<String>,
    hosts: &mut BTreeSet<String>,
) -> Result<()> {
    for value in values {
        validate_match_scheme(value)?;
        if hostish(value) {
            hosts.insert(value.clone());
            continue;
        }
        if required {
            if value.eq_ignore_ascii_case("nativemessaging") {
                return refuse("nativeMessaging is not supported");
            }
            if !SUPPORTED_API_PERMISSIONS.contains(&value.as_str()) {
                return refuse(format!(
                    "required permission \"{value}\" is outside the supported set: storage, tabs, alarms"
                ));
            }
        }
        apis.insert(value.clone());
    }
    Ok(())
}

fn valid_version(version: &str) -> bool {
    let parts: Vec<&str> = version.split('.').collect();
    !parts.is_empty()
        && parts.len() <= 4
        && parts.iter().all(|part| {
            !part.is_empty()
                && part.bytes().all(|b| b.is_ascii_digit())
                && part.parse::<u32>().is_ok_and(|n| n <= 65_535)
        })
}

fn valid_name(name: &str) -> bool {
    !name.trim().is_empty() && name.len() <= 256 && !name.chars().any(char::is_control)
}

fn resource_path(raw: &str) -> Result<PathBuf> {
    if raw.is_empty()
        || raw.starts_with('/')
        || raw.contains('\\')
        || raw.contains(':')
        || raw.chars().any(char::is_control)
    {
        return refuse(format!(
            "manifest.json references unsafe resource path \"{raw}\""
        ));
    }
    let path = PathBuf::from(raw);
    if !path.components().all(|c| matches!(c, Component::Normal(_))) {
        return refuse(format!(
            "manifest.json references unsafe resource path \"{raw}\""
        ));
    }
    Ok(path)
}

fn require_file(root: &Path, raw: &str) -> Result<()> {
    let relative = resource_path(raw)?;
    let path = root.join(relative);
    let meta = fs::symlink_metadata(&path)
        .map_err(|_| format!("the package references missing file \"{raw}\""))?;
    if !meta.is_file() {
        return refuse(format!("the package references missing file \"{raw}\""));
    }
    Ok(())
}

fn validate_content_scripts(root: &Path, manifest: &serde_json::Value) -> Result<BTreeSet<String>> {
    let mut matches = BTreeSet::new();
    let Some(value) = manifest.get("content_scripts") else {
        return Ok(matches);
    };
    let Some(scripts) = value.as_array() else {
        return refuse("manifest.json field \"content_scripts\" must be an array");
    };
    for script in scripts {
        let Some(script) = script.as_object() else {
            return refuse("manifest.json content-script entries must be objects");
        };
        if script
            .get("world")
            .and_then(|world| world.as_str())
            .is_some_and(|world| world.eq_ignore_ascii_case("main"))
        {
            return refuse("content scripts with world \"MAIN\" are not supported");
        }
        if let Some(value) = script.get("matches") {
            let Some(items) = value.as_array() else {
                return refuse("a content-script \"matches\" entry must be an array");
            };
            for item in items {
                let Some(pattern) = item.as_str() else {
                    return refuse("a content-script \"matches\" entry must contain only strings");
                };
                validate_match_scheme(pattern)?;
                matches.insert(pattern.to_owned());
            }
        }
        for key in ["js", "css"] {
            if let Some(value) = script.get(key) {
                let Some(items) = value.as_array() else {
                    return refuse(format!("a content-script \"{key}\" entry must be an array"));
                };
                for item in items {
                    let Some(path) = item.as_str() else {
                        return refuse(format!(
                            "a content-script \"{key}\" entry must contain only strings"
                        ));
                    };
                    require_file(root, path)?;
                }
            }
        }
    }
    Ok(matches)
}

/// WebKit accepts `preferred_environment` as a string or an array and uses
/// only the first supported entry (`document` or `service_worker`).
fn preferred_background_environment(value: &serde_json::Value) -> Option<&str> {
    if let Some(environment) = value.as_str() {
        return matches!(environment, "document" | "service_worker").then_some(environment);
    }
    value
        .as_array()?
        .iter()
        .filter_map(|environment| environment.as_str())
        .find(|environment| matches!(*environment, "document" | "service_worker"))
}

/// One parsed `web_accessible_resources` entry, kept for consent disclosure
/// and for the browser-owned resource policy that decides which web origins
/// may reach which extension resources.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct WarEntry {
    pub resources: Vec<String>,
    pub matches: Vec<String>,
    pub use_dynamic_url: bool,
}

/// The chrome-compat policy decision of an already unpacked tree: the same
/// facts as the scoped policy plus everything consent must disclose and the
/// runtime must enforce for a Chrome MV3 extension.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ChromeManifestPolicy {
    pub base: ManifestPolicy,
    /// Human-readable normalization facts ("removed file-scheme content
    /// access", ...) — disclosed in consent, never silent.
    pub disclosures: Vec<String>,
    pub war_entries: Vec<WarEntry>,
    pub sandbox_pages: Vec<String>,
    pub extension_pages_csp: Option<String>,
    pub sandbox_csp: Option<String>,
    pub popup_page: Option<String>,
}

fn string_or_array(value: Option<&serde_json::Value>) -> Vec<&str> {
    match value {
        Some(serde_json::Value::String(one)) => vec![one.as_str()],
        Some(serde_json::Value::Array(items)) => items.iter().filter_map(|i| i.as_str()).collect(),
        _ => Vec::new(),
    }
}

/// Rewrites a freshly extracted chrome-compat manifest in place, before
/// hashing and validation. Every change is returned as a disclosure string;
/// nothing is silent. The publisher-signed zip hash recorded at verification
/// time is what consent binds, so these normalizations are exactly the
/// deltas between what the publisher signed and what runs.
///
/// The rewrites, in order:
/// - `file:` match patterns are removed everywhere (content scripts, host
///   permissions, permissions, web-accessible-resource matches): WebKit's
///   `<all_urls>` and file-scheme injection are out of bounds entirely.
/// - `<all_urls>` is rewritten to `http://*/*` + `https://*/*` because in
///   this WebKit it matches file: URLs (measured) while in Chrome it carries
///   file only behind a user toggle mybro does not have.
/// - content-script `world: "MAIN"` downgrades to the isolated default:
///   main-world injection is a standing non-goal on every route.
/// - `update_url` is removed: extension update semantics are browser-owned
///   and not yet implemented; silently carrying a store update endpoint is
///   worse than honestly dropping it.
pub(crate) fn normalize_chrome_manifest(root: &Path) -> Result<Vec<String>> {
    fn rewrite_patterns(values: &mut Vec<String>, disclosures: &mut Vec<String>, where_: &str) {
        let mut out = Vec::new();
        let mut dropped_file = false;
        let mut split_all = false;
        for value in values.drain(..) {
            if file_scheme(&value) {
                dropped_file = true;
                continue;
            }
            if value == "<all_urls>" {
                split_all = true;
                for expanded in ["http://*/*", "https://*/*"] {
                    if !out.iter().any(|v: &String| v == expanded) {
                        out.push(expanded.to_owned());
                    }
                }
                continue;
            }
            if !out.contains(&value) {
                out.push(value);
            }
        }
        if dropped_file {
            disclosures.push(format!("removed file-scheme access in {where_}"));
        }
        if split_all {
            disclosures.push(format!(
                "rewrote <all_urls> as http/https host access in {where_}"
            ));
        }
        *values = out;
    }
    let path = root.join("manifest.json");
    let bytes = fs::read(&path).map_err(|e| e.to_string())?;
    let mut manifest: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|_| "manifest.json is not valid JSON".to_owned())?;
    let Some(object) = manifest.as_object_mut() else {
        return refuse("manifest.json must contain a JSON object");
    };
    let mut disclosures = Vec::new();

    for key in [
        "permissions",
        "optional_permissions",
        "host_permissions",
        "optional_host_permissions",
    ] {
        let Some(value) = object.get_mut(key) else {
            continue;
        };
        let Some(items) = value.as_array_mut() else {
            continue;
        };
        let mut patterns: Vec<String> = items
            .iter()
            .filter_map(|i| i.as_str().map(str::to_owned))
            .collect();
        let mut inner = Vec::new();
        rewrite_patterns(&mut patterns, &mut inner, key);
        if !inner.is_empty() {
            *items = patterns
                .into_iter()
                .map(serde_json::Value::String)
                .collect();
            disclosures.extend(inner);
        }
    }

    if let Some(serde_json::Value::Array(scripts)) = object.get_mut("content_scripts") {
        let before = scripts.len();
        let mut main_world = 0usize;
        scripts.retain_mut(|script| {
            let Some(script) = script.as_object_mut() else {
                return true;
            };
            if script
                .get("world")
                .and_then(|world| world.as_str())
                .is_some_and(|world| world.eq_ignore_ascii_case("main"))
            {
                script.remove("world");
                main_world += 1;
            }
            let mut keep = true;
            if let Some(serde_json::Value::Array(items)) = script.get_mut("matches") {
                let mut patterns: Vec<String> = items
                    .iter()
                    .filter_map(|i| i.as_str().map(str::to_owned))
                    .collect();
                let mut inner = Vec::new();
                rewrite_patterns(&mut patterns, &mut inner, "content scripts");
                if !inner.is_empty() {
                    *items = patterns
                        .iter()
                        .cloned()
                        .map(serde_json::Value::String)
                        .collect();
                    disclosures.extend(inner);
                }
                if patterns.is_empty() {
                    keep = false;
                }
            }
            keep
        });
        if main_world > 0 {
            disclosures.push(format!(
                "downgraded {main_world} content script(s) from the page's main world to the isolated world"
            ));
        }
        let dropped = before - scripts.len();
        if dropped > 0 {
            disclosures.push(format!(
                "dropped {dropped} content script(s) left without any usable match pattern"
            ));
        }
    }

    if let Some(serde_json::Value::Array(entries)) = object.get_mut("web_accessible_resources") {
        for entry in entries.iter_mut() {
            let Some(entry) = entry.as_object_mut() else {
                continue;
            };
            if let Some(serde_json::Value::Array(items)) = entry.get_mut("matches") {
                let mut patterns: Vec<String> = items
                    .iter()
                    .filter_map(|i| i.as_str().map(str::to_owned))
                    .collect();
                let mut inner = Vec::new();
                rewrite_patterns(&mut patterns, &mut inner, "web-accessible resources");
                if !inner.is_empty() {
                    *items = patterns
                        .into_iter()
                        .map(serde_json::Value::String)
                        .collect();
                    disclosures.extend(inner);
                }
            }
        }
    }

    if object.remove("update_url").is_some() {
        disclosures.push(
            "removed the store update endpoint; extension updates are browser-owned".to_owned(),
        );
    }

    if !disclosures.is_empty() {
        let rewritten = serde_json::to_string_pretty(&manifest).map_err(|e| e.to_string())?;
        fs::write(&path, rewritten).map_err(|e| e.to_string())?;
    }
    disclosures.sort();
    disclosures.dedup();
    Ok(disclosures)
}

fn validate_war(
    root: &Path,
    object: &serde_json::Map<String, serde_json::Value>,
) -> Result<Vec<WarEntry>> {
    let Some(value) = object.get("web_accessible_resources") else {
        return Ok(Vec::new());
    };
    let Some(entries) = value.as_array() else {
        return refuse("manifest.json field \"web_accessible_resources\" must be an array");
    };
    if entries.len() > 20 {
        return refuse("web_accessible_resources declares too many entries");
    }
    let mut out = Vec::new();
    let mut resource_count = 0usize;
    for entry in entries {
        let Some(entry) = entry.as_object() else {
            return refuse("web_accessible_resources entries must be objects");
        };
        let mut resources = Vec::new();
        for raw in string_or_array(entry.get("resources")) {
            if raw.len() > 512 {
                return refuse("a web-accessible resource path is unreasonably long");
            }
            // Globs are allowed only as a single trailing `*` or `/*`; the
            // non-glob prefix must still be a safe resource path.
            let literal = raw.strip_suffix('*').unwrap_or(raw);
            resource_path(literal.trim_end_matches('/'))?;
            if !raw.contains('*') {
                require_file(root, raw)?;
            }
            resources.push(raw.to_owned());
            resource_count += 1;
            if resource_count > 200 {
                return refuse("web_accessible_resources declares too many resources");
            }
        }
        if resources.is_empty() {
            return refuse("a web_accessible_resources entry declares no resources");
        }
        let matches: Vec<String> = string_or_array(entry.get("matches"))
            .into_iter()
            .map(str::to_owned)
            .collect();
        out.push(WarEntry {
            resources,
            matches,
            use_dynamic_url: entry
                .get("use_dynamic_url")
                .and_then(nsh_core::JsonValue::as_bool)
                .unwrap_or(false),
        });
    }
    Ok(out)
}

/// Validates the manifest of a chrome-compat tree after normalization.
///
/// Unlike the scoped route there is no permission allowlist: the consent
/// screen discloses the full requested set and the browser-owned grant layer
/// decides what is enforceable. What remains fail-closed here is structural:
/// `externally_connectable` (a messaging surface mybro does not implement),
/// document-form backgrounds, missing referenced files, malformed entries.
///
/// # Errors
///
/// Returns the refusal as the message the consent screen shows: an
/// unreadable or malformed `manifest.json`, an unsupported manifest version,
/// or one of the structural cases above.
pub fn validate_tree_chrome(root: &Path) -> Result<ChromeManifestPolicy> {
    // The chrome route classifies without an allowlist: anything hostlike is
    // a host pattern, everything else an API permission, all disclosed.
    fn classify_lenient(
        values: &[String],
        required: bool,
        apis: &mut BTreeSet<String>,
        hosts: &mut BTreeSet<String>,
    ) {
        for value in values {
            if hostish(value) {
                hosts.insert(value.clone());
            } else {
                apis.insert(value.clone());
            }
        }
        let _ = required;
    }
    let manifest_path = root.join("manifest.json");
    let meta = fs::symlink_metadata(&manifest_path)
        .map_err(|_| "manifest.json is missing or too large".to_owned())?;
    if !meta.is_file() || meta.len() > MAX_MANIFEST {
        return refuse("manifest.json is missing or too large");
    }
    let bytes = fs::read(&manifest_path).map_err(|e| e.to_string())?;
    let manifest: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|_| "manifest.json is not valid JSON".to_owned())?;
    let object = manifest
        .as_object()
        .ok_or_else(|| "manifest.json must contain a JSON object".to_owned())?;
    match object
        .get("manifest_version")
        .and_then(nsh_core::JsonValue::as_u64)
    {
        Some(3) => {}
        Some(2) => {
            return refuse("Manifest V2 extensions are not supported; use a Manifest V3 package");
        }
        _ => return refuse("manifest.json states no supported manifest_version"),
    }
    let name = object
        .get("name")
        .and_then(|v| v.as_str())
        .filter(|name| valid_name(name))
        .ok_or_else(|| "manifest.json has a missing or invalid extension name".to_owned())?
        .to_owned();
    let version = object
        .get("version")
        .and_then(|v| v.as_str())
        .filter(|version| valid_version(version))
        .ok_or_else(|| "manifest.json has a missing or invalid extension version".to_owned())?
        .to_owned();

    if object.contains_key("externally_connectable") {
        return refuse("externally_connectable is not supported");
    }

    let mut required_apis = BTreeSet::new();
    let mut optional_apis = BTreeSet::new();
    let mut required_hosts = BTreeSet::new();
    let mut optional_hosts = BTreeSet::new();
    classify_lenient(
        &string_array(&manifest, "permissions")?,
        true,
        &mut required_apis,
        &mut required_hosts,
    );
    classify_lenient(
        &string_array(&manifest, "optional_permissions")?,
        false,
        &mut optional_apis,
        &mut optional_hosts,
    );
    classify_lenient(
        &string_array(&manifest, "host_permissions")?,
        true,
        &mut required_apis,
        &mut required_hosts,
    );
    classify_lenient(
        &string_array(&manifest, "optional_host_permissions")?,
        false,
        &mut optional_apis,
        &mut optional_hosts,
    );
    let content_matches = validate_content_scripts(root, &manifest)?;
    required_hosts.extend(content_matches);

    if let Some(background) = object
        .get("background")
        .and_then(|background| background.as_object())
    {
        let document_form = background.contains_key("page")
            || background.contains_key("scripts")
            || background
                .get("preferred_environment")
                .and_then(preferred_background_environment)
                == Some("document");
        if document_form {
            return refuse(
                "document-form backgrounds are not supported; use background.service_worker",
            );
        }
        if let Some(service_worker) = background.get("service_worker") {
            let Some(service_worker) = service_worker.as_str() else {
                return refuse("manifest.json background.service_worker must be a string");
            };
            require_file(root, service_worker)?;
        }
    }

    let war_entries = validate_war(root, object)?;

    let mut sandbox_pages = Vec::new();
    if let Some(sandbox) = object.get("sandbox").and_then(|v| v.as_object()) {
        for page in string_or_array(sandbox.get("pages")) {
            require_file(root, page)?;
            sandbox_pages.push(page.to_owned());
        }
    }

    let csp = object
        .get("content_security_policy")
        .and_then(|v| v.as_object());
    let extension_pages_csp = csp
        .and_then(|csp| csp.get("extension_pages"))
        .and_then(|v| v.as_str())
        .map(str::to_owned);
    let sandbox_csp = csp
        .and_then(|csp| csp.get("sandbox"))
        .and_then(|v| v.as_str())
        .map(str::to_owned);

    let popup_page = object
        .get("action")
        .and_then(|action| action.as_object())
        .and_then(|action| action.get("default_popup"))
        .and_then(|popup| popup.as_str())
        .map(str::to_owned);
    if let Some(popup) = &popup_page {
        require_file(root, popup)?;
    }

    let mut file_count = 0u64;
    let mut byte_size = 0u64;
    for rel in tree_paths(root).map_err(|e| e.to_string())? {
        let meta = fs::symlink_metadata(root.join(&rel)).map_err(|e| e.to_string())?;
        file_count += 1;
        byte_size += meta.len();
    }

    Ok(ChromeManifestPolicy {
        base: ManifestPolicy {
            name,
            version,
            required_permissions: required_apis.into_iter().collect(),
            optional_permissions: optional_apis.into_iter().collect(),
            required_host_patterns: required_hosts.into_iter().collect(),
            optional_host_patterns: optional_hosts.into_iter().collect(),
            warnings: Vec::new(),
            unsupported_features: Vec::new(),
            file_count,
            byte_size,
        },
        disclosures: Vec::new(),
        war_entries,
        sandbox_pages,
        extension_pages_csp,
        sandbox_csp,
        popup_page,
    })
}

/// Validates the manifest and v1 feature policy of an already unpacked tree,
/// including every declared resource reference mybro promises to check.
pub(crate) fn validate_tree(root: &Path) -> Result<ManifestPolicy> {
    let manifest_path = root.join("manifest.json");
    let meta = fs::symlink_metadata(&manifest_path)
        .map_err(|_| "manifest.json is missing or too large".to_owned())?;
    if !meta.is_file() || meta.len() > MAX_MANIFEST {
        return refuse("manifest.json is missing or too large");
    }
    let bytes = fs::read(&manifest_path).map_err(|e| e.to_string())?;
    let manifest: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|_| "manifest.json is not valid JSON".to_owned())?;
    let object = manifest
        .as_object()
        .ok_or_else(|| "manifest.json must contain a JSON object".to_owned())?;
    match object
        .get("manifest_version")
        .and_then(nsh_core::JsonValue::as_u64)
    {
        Some(3) => {}
        Some(2) => {
            return refuse("Manifest V2 extensions are not supported; use a Manifest V3 package");
        }
        _ => return refuse("manifest.json states no supported manifest_version"),
    }
    let name = object
        .get("name")
        .and_then(|v| v.as_str())
        .filter(|name| valid_name(name))
        .ok_or_else(|| "manifest.json has a missing or invalid extension name".to_owned())?
        .to_owned();
    let version = object
        .get("version")
        .and_then(|v| v.as_str())
        .filter(|version| valid_version(version))
        .ok_or_else(|| "manifest.json has a missing or invalid extension version".to_owned())?
        .to_owned();

    if object.contains_key("externally_connectable") {
        return refuse("externally_connectable is not supported");
    }
    if object.contains_key("web_accessible_resources") {
        return refuse("web_accessible_resources is not supported");
    }

    let mut required_apis = BTreeSet::new();
    let mut optional_apis = BTreeSet::new();
    let mut required_hosts = BTreeSet::new();
    let mut optional_hosts = BTreeSet::new();
    classify_permissions(
        &string_array(&manifest, "permissions")?,
        true,
        &mut required_apis,
        &mut required_hosts,
    )?;
    classify_permissions(
        &string_array(&manifest, "optional_permissions")?,
        false,
        &mut optional_apis,
        &mut optional_hosts,
    )?;
    classify_permissions(
        &string_array(&manifest, "host_permissions")?,
        true,
        &mut required_apis,
        &mut required_hosts,
    )?;
    classify_permissions(
        &string_array(&manifest, "optional_host_permissions")?,
        false,
        &mut optional_apis,
        &mut optional_hosts,
    )?;
    let content_matches = validate_content_scripts(root, &manifest)?;
    required_hosts.extend(content_matches);

    if let Some(background) = object
        .get("background")
        .and_then(|background| background.as_object())
    {
        let document_form = background.contains_key("page")
            || background.contains_key("scripts")
            || background
                .get("preferred_environment")
                .and_then(preferred_background_environment)
                == Some("document");
        if document_form {
            return refuse(
                "document-form backgrounds are not supported; use background.service_worker",
            );
        }
        if let Some(service_worker) = background.get("service_worker") {
            let Some(service_worker) = service_worker.as_str() else {
                return refuse("manifest.json background.service_worker must be a string");
            };
            require_file(root, service_worker)?;
        }
    }

    let mut warnings = Vec::new();
    let mut unsupported = Vec::new();
    if object.get("action").is_some() || object.get("browser_action").is_some() {
        unsupported.push("action buttons and popups".to_owned());
    }
    if object.get("options_page").is_some() || object.get("options_ui").is_some() {
        unsupported.push("options pages".to_owned());
    }
    if object.get("chrome_url_overrides").is_some() {
        unsupported.push("new-tab page overrides".to_owned());
    }
    if object.get("commands").is_some() {
        unsupported.push("extension commands".to_owned());
    }
    if object.get("declarative_net_request").is_some() {
        unsupported.push("declarative content-modification rules".to_owned());
    }
    if !unsupported.is_empty() {
        warnings.push(
            "This package declares extension surfaces MyBro does not present in this version."
                .to_owned(),
        );
    }

    let mut file_count = 0u64;
    let mut byte_size = 0u64;
    for rel in tree_paths(root).map_err(|e| e.to_string())? {
        let meta = fs::symlink_metadata(root.join(&rel)).map_err(|e| e.to_string())?;
        file_count += 1;
        byte_size += meta.len();
    }

    Ok(ManifestPolicy {
        name,
        version,
        required_permissions: required_apis.into_iter().collect(),
        optional_permissions: optional_apis.into_iter().collect(),
        required_host_patterns: required_hosts.into_iter().collect(),
        optional_host_patterns: optional_hosts.into_iter().collect(),
        warnings,
        unsupported_features: unsupported,
        file_count,
        byte_size,
    })
}

/// Deletes temporary directories and every package slot under `root` that no
/// path in `keep` lies in. A referenced active slot is never swept.
pub(crate) fn sweep(root: &Path, keep: &[PathBuf]) {
    fn level(dir: &Path, depth: usize, keep: &[PathBuf]) {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let temp = entry.file_name().to_string_lossy().starts_with(TEMP_PREFIX);
            if temp || !keep.iter().any(|k| k.starts_with(&path)) {
                let _ = remove_tree(&path);
            } else if depth < 1 {
                level(&path, depth + 1, keep);
            }
        }
    }
    level(root, 0, keep);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn archive(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        for (name, data) in files {
            if name.ends_with('/') {
                zip.add_directory(*name, SimpleFileOptions::default())
                    .unwrap();
            } else {
                zip.start_file(
                    *name,
                    SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
                )
                .unwrap();
                zip.write_all(data).unwrap();
            }
        }
        zip.finish().unwrap().into_inner()
    }

    const MANIFEST: (&str, &[u8]) = (
        "manifest.json",
        br#"{"manifest_version":3,"name":"x","version":"1"}"#,
    );

    fn try_unpack(bytes: &[u8]) -> (tempfile::TempDir, Result<()>) {
        let root = tempfile::tempdir().unwrap();
        let result = unpack(bytes, &root.path().join("out"));
        (root, result)
    }

    fn refused(files: &[(&str, &[u8])]) -> String {
        let (root, result) = try_unpack(&archive(files));
        let error = result.expect_err(&format!("{files:?} was accepted"));
        assert_eq!(
            fs::read_dir(root.path()).unwrap().count(),
            0,
            "a temporary directory was left behind"
        );
        error
    }

    fn write_manifest(dir: &Path, manifest: &str) {
        fs::write(dir.join("manifest.json"), manifest).unwrap();
    }

    fn valid_tree(manifest: &str) -> (tempfile::TempDir, Result<ManifestPolicy>) {
        let root = tempfile::tempdir().unwrap();
        write_manifest(root.path(), manifest);
        let result = validate_tree(root.path());
        (root, result)
    }

    fn manifest_with_name(name: &str) -> String {
        serde_json::json!({
            "manifest_version": 3,
            "name": name,
            "version": "1",
        })
        .to_string()
    }

    fn manifest_with_service_worker(path: &str) -> String {
        serde_json::json!({
            "manifest_version": 3,
            "name": "x",
            "version": "1",
            "background": {"service_worker": path},
        })
        .to_string()
    }

    /// A byte cap as the length of a buffer.
    fn cap(bytes: u64) -> usize {
        usize::try_from(bytes).unwrap()
    }

    fn padded_manifest(byte_len: usize) -> String {
        let base = r#"{"manifest_version":3,"name":"x","version":"1"}"#;
        assert!(byte_len >= base.len());
        let mut manifest = base.to_owned();
        manifest.push_str(&" ".repeat(byte_len - manifest.len()));
        manifest
    }

    fn archive_with_entry_count(count: usize) -> Vec<u8> {
        assert!(count > 0);
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        zip.start_file(
            "manifest.json",
            SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
        )
        .unwrap();
        zip.write_all(MANIFEST.1).unwrap();
        for index in 1..count {
            zip.start_file(
                format!("file{index}.js"),
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
            )
            .unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    fn compressed_zero_archive(zero_len: usize) -> Vec<u8> {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        zip.start_file(
            "manifest.json",
            SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
        )
        .unwrap();
        zip.write_all(MANIFEST.1).unwrap();
        zip.start_file(
            "zeros.bin",
            SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
        )
        .unwrap();
        let chunk = vec![0u8; 64 * 1024];
        let mut remaining = zero_len;
        while remaining > 0 {
            let take = remaining.min(chunk.len());
            zip.write_all(&chunk[..take]).unwrap();
            remaining -= take;
        }
        zip.finish().unwrap().into_inner()
    }

    fn sparse_file(path: &Path, len: u64) {
        let file = fs::File::create(path).unwrap();
        file.set_len(len).unwrap();
    }

    #[test]
    fn unpacks_read_only_and_hashes_the_same_tree_alike() {
        let bytes = archive(&[MANIFEST, ("js/", b""), ("js/bg.js", b"1")]);
        let (root, result) = try_unpack(&bytes);
        result.unwrap();
        let out = root.path().join("out");
        #[cfg(unix)]
        assert_eq!(
            fs::metadata(out.join("js/bg.js"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o444
        );
        #[cfg(unix)]
        assert_eq!(
            fs::metadata(out.join("js")).unwrap().permissions().mode() & 0o777,
            0o555
        );
        #[cfg(unix)]
        assert_eq!(
            fs::metadata(&out).unwrap().permissions().mode() & 0o777,
            0o555
        );
        let (again, result) = try_unpack(&bytes);
        result.unwrap();
        assert_eq!(
            tree_sha256(&out).unwrap(),
            tree_sha256(&again.path().join("out")).unwrap()
        );
        remove_tree(&out).unwrap();
        assert!(!out.exists());
    }

    #[cfg(unix)]
    #[test]
    fn set_mode_applies_exact_permission_bits_for_representative_modes() {
        let root = tempfile::tempdir().unwrap();
        for (index, mode) in [0o444, 0o555, 0o600, 0o700, 0o755].into_iter().enumerate() {
            let path = root.path().join(format!("mode{index}"));
            fs::write(&path, b"").unwrap();
            set_mode(&path, mode).unwrap();
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                mode,
                "{mode:o}"
            );
        }
    }

    #[test]
    fn refuses_unsafe_names() {
        for (name, error) in [
            ("../evil.js", "the archive holds an unsafe file name"),
            ("a/../../evil.js", "the archive holds an unsafe file name"),
            ("a/./b.js", "the archive holds an unsafe file name"),
            ("/abs.js", "the archive holds an unsafe file name"),
            ("a//b.js", "the archive holds an unsafe file name"),
            ("a\\b.js", "the archive holds an unsafe file name"),
            ("C:evil.js", "the archive holds an unsafe file name"),
            ("a.js:stream", "the archive holds an unsafe file name"),
            ("a\u{1}b.js", "the archive holds an unsafe file name"),
            ("CON", "the archive holds an unsafe file name"),
            ("nul.js", "the archive holds an unsafe file name"),
            ("a/Com1.txt", "the archive holds an unsafe file name"),
            ("lpt9", "the archive holds an unsafe file name"),
            ("aux.tar.gz", "the archive holds an unsafe file name"),
            ("a./b.js", "the archive holds an unsafe file name"),
            ("b.js.", "the archive holds an unsafe file name"),
            ("c.js ", "the archive holds an unsafe file name"),
        ] {
            assert_eq!(refused(&[MANIFEST, (name, b"")]), error, "{name}");
        }
        let long = "x".repeat(256);
        assert_eq!(
            refused(&[MANIFEST, (&long, b"")]),
            "the archive holds an unsafe file name"
        );
        let deep = "d/".repeat(17).trim_end_matches('/').to_owned();
        assert_eq!(
            refused(&[MANIFEST, (&deep, b"")]),
            "the archive is nested too deeply"
        );
    }

    #[test]
    fn entry_path_accepts_exact_depth_and_component_boundaries() {
        let max_component = "x".repeat(MAX_COMPONENT);
        assert_eq!(
            entry_path(&max_component).unwrap().unwrap(),
            PathBuf::from(&max_component)
        );

        let exact_deep = format!("{}f.js", "d/".repeat(MAX_DEPTH - 1));
        assert_eq!(exact_deep.split('/').count(), MAX_DEPTH);
        assert_eq!(
            entry_path(&exact_deep)
                .unwrap()
                .unwrap()
                .components()
                .count(),
            MAX_DEPTH
        );

        let over_component = "x".repeat(MAX_COMPONENT + 1);
        assert_eq!(
            entry_path(&over_component).unwrap_err(),
            "the archive holds an unsafe file name"
        );
        let over_deep = format!("{}f.js", "d/".repeat(MAX_DEPTH));
        assert_eq!(over_deep.split('/').count(), MAX_DEPTH + 1);
        assert_eq!(
            entry_path(&over_deep).unwrap_err(),
            "the archive is nested too deeply"
        );
    }

    #[test]
    fn entry_path_rejects_each_unsafe_component_independently() {
        for name in [
            "",
            ".",
            "..",
            "a//b.js",
            "/abs.js",
            "a/./b.js",
            "a/../b.js",
            "a\\b.js",
            "a:b.js",
            "a\u{1}b.js",
            "a\u{0}b.js",
            "a./b.js",
            "a /b.js",
            "CON",
            "lpt1",
        ] {
            assert_eq!(
                entry_path(name).unwrap_err(),
                "the archive holds an unsafe file name",
                "{name:?}"
            );
        }
        assert_eq!(
            entry_path("good/nested.js").unwrap().unwrap(),
            PathBuf::from("good/nested.js")
        );
    }

    #[test]
    fn temporary_names_are_prefixed_and_unique() {
        let first = temporary_name();
        let second = temporary_name();
        assert!(first.starts_with(TEMP_PREFIX));
        assert!(second.starts_with(TEMP_PREFIX));
        assert_ne!(first, second);
    }

    #[test]
    fn refuses_duplicate_and_colliding_names() {
        assert_eq!(
            refused(&[MANIFEST, ("A.js", b""), ("a.js", b"")]),
            "the archive holds two files with the same name"
        );
        assert_eq!(
            refused(&[MANIFEST, ("caf\u{e9}.js", b""), ("cafe\u{301}.js", b"")]),
            "the archive holds two files with the same name"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_with_a_symlink_is_refused() {
        let folder = tempfile::tempdir().unwrap();
        fs::write(folder.path().join("manifest.json"), MANIFEST.1).unwrap();
        std::os::unix::fs::symlink("/etc/passwd", folder.path().join("link")).unwrap();
        assert_eq!(
            zip_folder(folder.path()).unwrap_err(),
            "the folder has a link or another kind of file"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_with_a_hard_linked_file_is_refused() {
        let (folder, outside) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        fs::write(folder.path().join("manifest.json"), MANIFEST.1).unwrap();
        fs::write(outside.path().join("secret"), b"x").unwrap();
        fs::hard_link(outside.path().join("secret"), folder.path().join("data.js")).unwrap();
        assert_eq!(
            zip_folder(folder.path()).unwrap_err(),
            "a file in the folder is a hard link; copy the folder and choose the copy"
        );
    }

    #[test]
    fn a_folder_unpacks_like_its_zip_and_leaves_hidden_entries_out() {
        let folder = tempfile::tempdir().unwrap();
        fs::write(folder.path().join("manifest.json"), MANIFEST.1).unwrap();
        fs::create_dir_all(folder.path().join("_locales/en")).unwrap();
        fs::write(folder.path().join("_locales/en/messages.json"), b"{}").unwrap();
        fs::create_dir_all(folder.path().join(".git")).unwrap();
        fs::write(folder.path().join(".DS_Store"), b"x").unwrap();
        let (from_folder, from_zip) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let zipped = zip_folder(folder.path()).unwrap();
        unpack(&zipped, &from_folder.path().join("out")).unwrap();
        unpack(
            &archive(&[MANIFEST, ("_locales/en/messages.json", b"{}")]),
            &from_zip.path().join("out"),
        )
        .unwrap();
        assert_eq!(
            tree_sha256(&from_folder.path().join("out")).unwrap(),
            tree_sha256(&from_zip.path().join("out")).unwrap()
        );
        assert!(!from_folder.path().join("out/.git").exists());
    }

    #[test]
    fn crx_magic_is_rejected_even_when_zip_like() {
        let zip = archive(&[MANIFEST]);
        let crx = [
            b"Cr24".as_slice(),
            &3u32.to_le_bytes(),
            &0u32.to_le_bytes(),
            &zip,
        ]
        .concat();
        assert_eq!(
            try_unpack(&crx).1.unwrap_err(),
            "CRX extension packages are not supported; choose an unpacked folder or a .zip file"
        );
    }

    #[test]
    fn the_manifest_must_be_at_the_root() {
        assert_eq!(
            refused(&[("sub/manifest.json", MANIFEST.1)]),
            "no manifest.json at the top of the archive"
        );
    }

    #[test]
    fn archive_byte_cap_boundary_is_exact() {
        let exact_error = {
            let bytes = vec![0_u8; cap(MAX_ARCHIVE_BYTES)];
            try_unpack(&bytes).1.unwrap_err()
        };
        assert_eq!(exact_error, "not a valid zip archive");

        let over_error = {
            let bytes = vec![0_u8; cap(MAX_ARCHIVE_BYTES) + 1];
            try_unpack(&bytes).1.unwrap_err()
        };
        assert_eq!(over_error, "the archive is larger than 64 MB");
    }

    #[test]
    fn unpack_accepts_exactly_max_entries_and_rejects_one_more() {
        let exact = archive_with_entry_count(MAX_ENTRIES);
        let (root, result) = try_unpack(&exact);
        result.unwrap();
        remove_tree(&root.path().join("out")).unwrap();

        let over = archive_with_entry_count(MAX_ENTRIES + 1);
        assert_eq!(
            try_unpack(&over).1.unwrap_err(),
            "the archive has too many files"
        );
    }

    #[test]
    fn unpack_accepts_exact_archive_depth_and_rejects_one_more() {
        let exact_deep = format!("{}f.js", "d/".repeat(MAX_DEPTH - 1));
        let bytes = archive(&[MANIFEST, (exact_deep.as_str(), b"")]);
        let (root, result) = try_unpack(&bytes);
        result.unwrap();
        remove_tree(&root.path().join("out")).unwrap();

        let over_deep = format!("{}f.js", "d/".repeat(MAX_DEPTH));
        assert_eq!(
            refused(&[MANIFEST, (over_deep.as_str(), b"")]),
            "the archive is nested too deeply"
        );
    }

    #[test]
    fn validate_tree_manifest_size_boundary_is_exact() {
        let exact = padded_manifest(cap(MAX_MANIFEST));
        let (_root, result) = valid_tree(&exact);
        result.unwrap();

        let over = padded_manifest(cap(MAX_MANIFEST) + 1);
        let (_root, result) = valid_tree(&over);
        assert_eq!(result.unwrap_err(), "manifest.json is missing or too large");
    }

    #[test]
    fn unpack_manifest_size_boundary_is_exact() {
        let exact = padded_manifest(cap(MAX_MANIFEST));
        let bytes = archive(&[("manifest.json", exact.as_bytes())]);
        let (root, result) = try_unpack(&bytes);
        result.unwrap();
        remove_tree(&root.path().join("out")).unwrap();

        let over = padded_manifest(cap(MAX_MANIFEST) + 1);
        let bytes = archive(&[("manifest.json", over.as_bytes())]);
        assert_eq!(
            try_unpack(&bytes).1.unwrap_err(),
            "manifest.json is missing or too large"
        );
    }

    #[test]
    fn extract_accepts_exact_written_cap_and_rejects_one_byte_over() {
        let zero_len = cap(MAX_WRITTEN) - MANIFEST.1.len();
        let exact = compressed_zero_archive(zero_len);
        let (root, result) = try_unpack(&exact);
        result.unwrap();
        remove_tree(&root.path().join("out")).unwrap();

        let over = compressed_zero_archive(zero_len + 1);
        let (root, result) = try_unpack(&over);
        assert_eq!(
            result.unwrap_err(),
            "the archive unpacks to more than 64 MB"
        );
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);
    }

    #[test]
    fn zip_folder_accepts_exact_entry_cap_and_rejects_one_more() {
        let folder = tempfile::tempdir().unwrap();
        for index in 0..MAX_ENTRIES {
            fs::write(folder.path().join(format!("file{index}.js")), b"").unwrap();
        }
        zip_folder(folder.path()).unwrap();

        fs::write(folder.path().join("one-more.js"), b"").unwrap();
        assert_eq!(
            zip_folder(folder.path()).unwrap_err(),
            "the folder has too many files"
        );
    }

    #[test]
    fn zip_folder_depth_boundary_is_exact() {
        let folder = tempfile::tempdir().unwrap();
        let mut deepest = folder.path().to_path_buf();
        for depth in 0..MAX_DEPTH {
            deepest = deepest.join(format!("d{depth}"));
        }
        fs::create_dir_all(&deepest).unwrap();
        zip_folder(folder.path()).unwrap();

        fs::create_dir_all(deepest.join("over")).unwrap();
        assert_eq!(
            zip_folder(folder.path()).unwrap_err(),
            "the folder is nested too deeply"
        );
    }

    #[test]
    fn zip_folder_written_size_boundary_is_exact_and_cumulative() {
        let folder = tempfile::tempdir().unwrap();
        let first = folder.path().join("first.bin");
        let second = folder.path().join("second.bin");
        sparse_file(&first, 1);
        sparse_file(&second, MAX_WRITTEN - 1);
        let zipped = zip_folder(folder.path()).unwrap();
        assert!(zipped.len() as u64 >= MAX_WRITTEN);
        drop(zipped);

        sparse_file(&second, MAX_WRITTEN);
        assert_eq!(
            zip_folder(folder.path()).unwrap_err(),
            "the folder is larger than 64 MB"
        );
    }

    #[test]
    fn validate_tree_rejects_mv2_missing_invalid_and_bad_identity() {
        let (_root, result) = valid_tree(r#"{"manifest_version":2,"name":"x","version":"1"}"#);
        assert_eq!(
            result.unwrap_err(),
            "Manifest V2 extensions are not supported; use a Manifest V3 package"
        );
        let (_root, result) = valid_tree(r#"{"manifest_version":1,"name":"x","version":"1"}"#);
        assert_eq!(
            result.unwrap_err(),
            "manifest.json states no supported manifest_version"
        );
        let (_root, result) = valid_tree(r#"{"manifest_version":3,"version":"1"}"#);
        assert_eq!(
            result.unwrap_err(),
            "manifest.json has a missing or invalid extension name"
        );
        let (_root, result) = valid_tree(r#"{"manifest_version":3,"name":"x","version":"alpha"}"#);
        assert_eq!(
            result.unwrap_err(),
            "manifest.json has a missing or invalid extension version"
        );
    }

    #[test]
    fn validate_tree_rejects_names_empty_after_trimming() {
        for name in ["", "   "] {
            let manifest = manifest_with_name(name);
            let (_root, result) = valid_tree(&manifest);
            assert_eq!(
                result.unwrap_err(),
                "manifest.json has a missing or invalid extension name",
                "{name:?}"
            );
        }
    }

    #[test]
    fn validate_tree_enforces_the_name_length_boundary() {
        let exact = "x".repeat(256);
        let manifest = manifest_with_name(&exact);
        let (_root, result) = valid_tree(&manifest);
        assert_eq!(result.unwrap().name, exact);

        let over = "x".repeat(257);
        let manifest = manifest_with_name(&over);
        let (_root, result) = valid_tree(&manifest);
        assert_eq!(
            result.unwrap_err(),
            "manifest.json has a missing or invalid extension name"
        );
    }

    #[test]
    fn validate_tree_rejects_control_characters_in_names() {
        for name in ["a\u{0}b", "a\u{1}b", "a\u{7f}b", "a\nb"] {
            let manifest = manifest_with_name(name);
            let (_root, result) = valid_tree(&manifest);
            assert_eq!(
                result.unwrap_err(),
                "manifest.json has a missing or invalid extension name",
                "{name:?}"
            );
        }
    }

    fn service_worker_validation_error(raw: &str) -> String {
        let root = tempfile::tempdir().unwrap();
        write_manifest(root.path(), &manifest_with_service_worker(raw));
        validate_tree(root.path()).unwrap_err()
    }

    fn unsafe_resource_error(raw: &str) -> String {
        format!("manifest.json references unsafe resource path \"{raw}\"")
    }

    #[test]
    fn resource_path_rejects_empty() {
        assert_eq!(
            service_worker_validation_error(""),
            unsafe_resource_error("")
        );
    }

    #[test]
    fn resource_path_rejects_a_leading_slash() {
        let raw = "/tmp/bg.js";
        assert_eq!(
            service_worker_validation_error(raw),
            unsafe_resource_error(raw)
        );
    }

    #[test]
    fn resource_path_rejects_backslashes() {
        let raw = "nested\\bg.js";
        assert_eq!(
            service_worker_validation_error(raw),
            unsafe_resource_error(raw)
        );
    }

    #[test]
    fn resource_path_rejects_colons() {
        let raw = "nested:bg.js";
        assert_eq!(
            service_worker_validation_error(raw),
            unsafe_resource_error(raw)
        );
    }

    #[test]
    fn resource_path_rejects_control_characters() {
        let raw = "nested\u{1}bg.js";
        assert_eq!(
            service_worker_validation_error(raw),
            unsafe_resource_error(raw)
        );
    }

    #[test]
    fn resource_path_accepts_a_nested_normal_path() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join("nested")).unwrap();
        fs::write(root.path().join("nested/bg.js"), b"").unwrap();
        write_manifest(root.path(), &manifest_with_service_worker("nested/bg.js"));
        validate_tree(root.path()).unwrap();
    }

    #[test]
    fn valid_version_boundaries_are_exact() {
        for valid in ["1", "1.2.3.4", "65535", "1.65535.0.0"] {
            assert!(valid_version(valid), "{valid}");
        }
        for invalid in ["", "1.", ".1", "1..2", "1.2.3.4.5", "x", "65536"] {
            assert!(!valid_version(invalid), "{invalid}");
        }
    }

    #[test]
    fn validate_tree_rejects_policy_violations_exactly() {
        let cases = [
            (
                r#"{"manifest_version":3,"name":"x","version":"1","permissions":["nativeMessaging"]}"#,
                "nativeMessaging is not supported",
            ),
            (
                r#"{"manifest_version":3,"name":"x","version":"1","permissions":["history"]}"#,
                "required permission \"history\" is outside the supported set: storage, tabs, alarms",
            ),
            (
                r#"{"manifest_version":3,"name":"x","version":"1","host_permissions":["file:///*"]}"#,
                "file-scheme extension access is not supported; remove file: match patterns",
            ),
            (
                r#"{"manifest_version":3,"name":"x","version":"1","content_scripts":[{"matches":["http://a/*"],"world":"MAIN","js":["c.js"]}]}"#,
                "content scripts with world \"MAIN\" are not supported",
            ),
        ];
        for (manifest, error) in cases {
            let (_root, result) = valid_tree(manifest);
            assert_eq!(result.unwrap_err(), error);
        }
    }

    #[test]
    fn validate_tree_rejects_security_operative_manifest_keys() {
        let cases = [
            (
                r#"{"manifest_version":3,"name":"x","version":"1","externally_connectable":{"matches":["https://a.test/*"]}}"#,
                "externally_connectable is not supported",
            ),
            (
                r#"{"manifest_version":3,"name":"x","version":"1","externally_connectable":null}"#,
                "externally_connectable is not supported",
            ),
            (
                r#"{"manifest_version":3,"name":"x","version":"1","web_accessible_resources":[{"resources":["a.js"],"matches":["https://a.test/*"]}]}"#,
                "web_accessible_resources is not supported",
            ),
            (
                r#"{"manifest_version":3,"name":"x","version":"1","web_accessible_resources":null}"#,
                "web_accessible_resources is not supported",
            ),
        ];
        for (manifest, error) in cases {
            let (_root, result) = valid_tree(manifest);
            assert_eq!(result.unwrap_err(), error);
        }
    }

    #[test]
    fn validate_tree_rejects_document_form_backgrounds() {
        let error = "document-form backgrounds are not supported; use background.service_worker";
        let cases = [
            r#"{"manifest_version":3,"name":"x","version":"1","background":{"page":"page.html"}}"#,
            r#"{"manifest_version":3,"name":"x","version":"1","background":{"scripts":["bg.js"]}}"#,
            r#"{"manifest_version":3,"name":"x","version":"1","background":{"service_worker":"bg.js","scripts":["generated.js"],"preferred_environment":"service_worker"}}"#,
            r#"{"manifest_version":3,"name":"x","version":"1","background":{"service_worker":"bg.js","preferred_environment":"document"}}"#,
            r#"{"manifest_version":3,"name":"x","version":"1","background":{"service_worker":"bg.js","preferred_environment":["document","service_worker"]}}"#,
            r#"{"manifest_version":3,"name":"x","version":"1","background":{"service_worker":"bg.js","preferred_environment":["unsupported","document"]}}"#,
        ];
        for manifest in cases {
            let (_root, result) = valid_tree(manifest);
            assert_eq!(result.unwrap_err(), error);
        }
    }

    #[test]
    fn validate_tree_accepts_service_worker_backgrounds() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("bg.js"), b"").unwrap();
        let manifests = [
            r#"{"manifest_version":3,"name":"x","version":"1","background":{"service_worker":"bg.js"}}"#,
            r#"{"manifest_version":3,"name":"x","version":"1","background":{"service_worker":"bg.js","preferred_environment":"service_worker"}}"#,
            r#"{"manifest_version":3,"name":"x","version":"1","background":{"service_worker":"bg.js","preferred_environment":["service_worker","document"]}}"#,
        ];
        for manifest in manifests {
            write_manifest(root.path(), manifest);
            validate_tree(root.path()).unwrap();
        }
    }

    #[test]
    fn validate_tree_rejects_non_web_match_schemes_in_permission_fields() {
        let fields = [
            "permissions",
            "optional_permissions",
            "host_permissions",
            "optional_host_permissions",
        ];
        let cases = [
            (
                "file:///*",
                "file-scheme extension access is not supported; remove file: match patterns",
            ),
            (
                "webkit-extension://*/*",
                "match pattern scheme \"webkit-extension\" is outside the supported set: http, https, *",
            ),
            (
                "ftp://a.test/*",
                "match pattern scheme \"ftp\" is outside the supported set: http, https, *",
            ),
            (
                "ws://a.test/*",
                "match pattern scheme \"ws\" is outside the supported set: http, https, *",
            ),
        ];
        for field in fields {
            for (pattern, error) in cases {
                let manifest = format!(
                    r#"{{"manifest_version":3,"name":"x","version":"1","{field}":["{pattern}"]}}"#
                );
                let (_root, result) = valid_tree(&manifest);
                assert_eq!(result.unwrap_err(), error, "{field} accepted {pattern}");
            }
        }
    }

    #[test]
    fn validate_tree_rejects_non_web_match_schemes_in_content_scripts() {
        let cases = [
            (
                "file:///*",
                "file-scheme extension access is not supported; remove file: match patterns",
            ),
            (
                "webkit-extension://*/*",
                "match pattern scheme \"webkit-extension\" is outside the supported set: http, https, *",
            ),
            (
                "ftp://a.test/*",
                "match pattern scheme \"ftp\" is outside the supported set: http, https, *",
            ),
            (
                "ws://a.test/*",
                "match pattern scheme \"ws\" is outside the supported set: http, https, *",
            ),
            (
                "ééé://a.test/*",
                "match pattern scheme \"ééé\" is outside the supported set: http, https, *",
            ),
        ];
        for (pattern, error) in cases {
            let manifest = format!(
                r#"{{"manifest_version":3,"name":"x","version":"1","content_scripts":[{{"matches":["{pattern}"]}}]}}"#
            );
            let (_root, result) = valid_tree(&manifest);
            assert_eq!(
                result.unwrap_err(),
                error,
                "content script accepted {pattern}"
            );
        }
    }

    #[test]
    fn validate_tree_accepts_web_and_wildcard_match_patterns() {
        let root = tempfile::tempdir().unwrap();
        write_manifest(
            root.path(),
            r#"{"manifest_version":3,"name":"x","version":"1","host_permissions":["<all_urls>","http://required.test/*","https://required.test/*","*://required.test/*"],"optional_host_permissions":["<all_urls>","http://optional.test/*","https://optional.test/*","*://optional.test/*"],"content_scripts":[{"matches":["<all_urls>","http://content.test/*","https://content.test/*","*://content.test/*"],"js":["c.js"]}]}"#,
        );
        fs::write(root.path().join("c.js"), b"").unwrap();
        let policy = validate_tree(root.path()).unwrap();
        assert_eq!(
            policy.required_host_patterns,
            [
                "*://content.test/*",
                "*://required.test/*",
                "<all_urls>",
                "http://content.test/*",
                "http://required.test/*",
                "https://content.test/*",
                "https://required.test/*"
            ]
        );
        assert_eq!(
            policy.optional_host_patterns,
            [
                "*://optional.test/*",
                "<all_urls>",
                "http://optional.test/*",
                "https://optional.test/*"
            ]
        );
    }

    #[test]
    fn validate_tree_requires_declared_resources() {
        let root = tempfile::tempdir().unwrap();
        write_manifest(
            root.path(),
            r#"{"manifest_version":3,"name":"x","version":"1","background":{"service_worker":"missing.js"}}"#,
        );
        assert_eq!(
            validate_tree(root.path()).unwrap_err(),
            "the package references missing file \"missing.js\""
        );
        write_manifest(
            root.path(),
            r#"{"manifest_version":3,"name":"x","version":"1","content_scripts":[{"matches":["http://a/*"],"js":["c.js"],"css":["missing.css"]}]}"#,
        );
        fs::write(root.path().join("c.js"), b"").unwrap();
        assert_eq!(
            validate_tree(root.path()).unwrap_err(),
            "the package references missing file \"missing.css\""
        );
    }

    #[test]
    fn validate_tree_separates_required_and_optional_access() {
        let root = tempfile::tempdir().unwrap();
        write_manifest(
            root.path(),
            r#"{"manifest_version":3,"name":"x","version":"1.2","permissions":["storage","tabs"],"host_permissions":["https://a.test/*"],"optional_permissions":["alarms","history"],"optional_host_permissions":["https://optional.test/*"],"content_scripts":[{"matches":["http://content.test/*"],"js":["c.js"]}]}"#,
        );
        fs::write(root.path().join("c.js"), b"").unwrap();
        let policy = validate_tree(root.path()).unwrap();
        assert_eq!(policy.required_permissions, ["storage", "tabs"]);
        assert_eq!(
            policy.required_host_patterns,
            ["http://content.test/*", "https://a.test/*"]
        );
        assert_eq!(policy.optional_permissions, ["alarms", "history"]);
        assert_eq!(policy.optional_host_patterns, ["https://optional.test/*"]);
        assert_eq!(policy.file_count, 2);
    }

    #[test]
    fn validate_tree_reports_exact_file_and_byte_counts() {
        let root = tempfile::tempdir().unwrap();
        let manifest = r#"{"manifest_version":3,"name":"x","version":"1"}"#;
        write_manifest(root.path(), manifest);
        fs::write(root.path().join("three.bin"), b"abc").unwrap();
        fs::create_dir_all(root.path().join("nested")).unwrap();
        fs::write(root.path().join("nested/five.bin"), b"abcde").unwrap();
        let policy = validate_tree(root.path()).unwrap();
        assert_eq!(policy.file_count, 3);
        assert_eq!(policy.byte_size, manifest.len() as u64 + 3 + 5);
    }

    #[test]
    fn hashes_tell_apart_where_a_path_ends() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        fs::write(a.path().join("ab"), b"c").unwrap();
        fs::write(b.path().join("a"), b"bc").unwrap();
        assert_ne!(
            tree_sha256(a.path()).unwrap(),
            tree_sha256(b.path()).unwrap()
        );
    }
    fn chrome_tree(files: &[(&str, &str)]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for (name, content) in files {
            let path = dir.path().join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, content).unwrap();
        }
        dir
    }

    const CHROME_MANIFEST: &str = r#"{
        "manifest_version": 3,
        "name": "Bitwarden-like",
        "version": "2026.11.2",
        "permissions": ["activeTab","alarms","clipboardRead","clipboardWrite","contextMenus","idle","offscreen","scripting","sidePanel","storage","tabs","unlimitedStorage","webNavigation","webRequest","webRequestAuthProvider","notifications"],
        "optional_permissions": ["nativeMessaging","privacy"],
        "host_permissions": ["https://*/*","http://*/*"],
        "background": {"service_worker": "background.js"},
        "content_scripts": [
            {"matches": ["*://*/*","file:///*"], "js": ["content/a.js"], "run_at": "document_start"}
        ],
        "web_accessible_resources": [
            {"resources": ["overlay/menu.html","popup/fonts/*"], "matches": ["<all_urls>"], "use_dynamic_url": true}
        ],
        "sandbox": {"pages": ["overlay/menu.html"]},
        "content_security_policy": {"extension_pages": "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'", "sandbox": "sandbox allow-scripts; script-src 'self'"},
        "action": {"default_popup": "popup/index.html"},
        "update_url": "https://clients2.google.com/service/update2/crx"
    }"#;

    fn chrome_files() -> Vec<(&'static str, &'static str)> {
        vec![
            ("manifest.json", CHROME_MANIFEST),
            ("background.js", ""),
            ("content/a.js", ""),
            ("overlay/menu.html", ""),
            ("popup/index.html", ""),
        ]
    }

    #[test]
    fn chrome_normalization_strips_file_scheme_all_urls_and_update_url() {
        let dir = chrome_tree(&chrome_files());
        let disclosures = normalize_chrome_manifest(dir.path()).unwrap();
        assert!(disclosures.iter().any(|d| d.contains("file-scheme")));
        assert!(disclosures.iter().any(|d| d.contains("<all_urls>")));
        assert!(disclosures.iter().any(|d| d.contains("update endpoint")));
        let rewritten: serde_json::Value =
            serde_json::from_slice(&fs::read(dir.path().join("manifest.json")).unwrap()).unwrap();
        let cs = &rewritten["content_scripts"][0]["matches"];
        assert_eq!(cs.as_array().unwrap().len(), 1);
        assert_eq!(cs[0].as_str().unwrap(), "*://*/*");
        assert!(rewritten.get("update_url").is_none());
        let war_matches = rewritten["web_accessible_resources"][0]["matches"]
            .as_array()
            .unwrap();
        let rendered: Vec<&str> = war_matches.iter().filter_map(|m| m.as_str()).collect();
        assert!(rendered.contains(&"http://*/*"));
        assert!(rendered.contains(&"https://*/*"));
        assert!(!rendered.contains(&"<all_urls>"));
    }

    #[test]
    fn chrome_validation_accepts_bitwarden_shape_and_parses_war_sandbox_csp() {
        let dir = chrome_tree(&chrome_files());
        normalize_chrome_manifest(dir.path()).unwrap();
        let policy = validate_tree_chrome(dir.path()).unwrap();
        assert_eq!(policy.base.required_permissions.len(), 16);
        assert!(
            !policy
                .base
                .required_permissions
                .contains(&"nativeMessaging".to_owned())
        );
        assert!(
            policy
                .base
                .optional_permissions
                .contains(&"nativeMessaging".to_owned())
        );
        assert!(
            policy
                .base
                .required_host_patterns
                .contains(&"https://*/*".to_owned())
        );
        assert_eq!(policy.war_entries.len(), 1);
        assert_eq!(
            policy.war_entries[0].resources,
            vec!["overlay/menu.html", "popup/fonts/*"]
        );
        assert!(policy.war_entries[0].use_dynamic_url);
        assert_eq!(policy.sandbox_pages, vec!["overlay/menu.html"]);
        assert!(
            policy
                .extension_pages_csp
                .unwrap()
                .contains("wasm-unsafe-eval")
        );
        assert_eq!(policy.popup_page.as_deref(), Some("popup/index.html"));
    }

    #[test]
    fn chrome_validation_still_refuses_externally_connectable() {
        let dir = chrome_tree(&chrome_files());
        let manifest: serde_json::Value = serde_json::from_str(CHROME_MANIFEST).unwrap();
        let mut object = manifest.as_object().unwrap().clone();
        object.insert(
            "externally_connectable".into(),
            serde_json::json!({"matches": []}),
        );
        fs::write(
            dir.path().join("manifest.json"),
            serde_json::to_string(&serde_json::Value::Object(object)).unwrap(),
        )
        .unwrap();
        assert_eq!(
            validate_tree_chrome(dir.path()).unwrap_err(),
            "externally_connectable is not supported"
        );
    }

    #[test]
    fn chrome_normalization_drops_content_script_left_without_matches() {
        let dir = chrome_tree(&[
            (
                "manifest.json",
                r#"{"manifest_version":3,"name":"x","version":"1","content_scripts":[{"matches":["file:///*"],"js":["a.js"]}]}"#,
            ),
            ("a.js", ""),
        ]);
        let disclosures = normalize_chrome_manifest(dir.path()).unwrap();
        assert!(
            disclosures
                .iter()
                .any(|d| d.contains("dropped 1 content script"))
        );
        let rewritten: serde_json::Value =
            serde_json::from_slice(&fs::read(dir.path().join("manifest.json")).unwrap()).unwrap();
        assert_eq!(rewritten["content_scripts"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn chrome_normalization_downgrades_main_world() {
        let dir = chrome_tree(&[
            (
                "manifest.json",
                r#"{"manifest_version":3,"name":"x","version":"1","content_scripts":[{"matches":["*://*/*"],"js":["a.js"],"world":"MAIN"}]}"#,
            ),
            ("a.js", ""),
        ]);
        let disclosures = normalize_chrome_manifest(dir.path()).unwrap();
        assert!(disclosures.iter().any(|d| d.contains("isolated world")));
        let rewritten: serde_json::Value =
            serde_json::from_slice(&fs::read(dir.path().join("manifest.json")).unwrap()).unwrap();
        assert!(rewritten["content_scripts"][0].get("world").is_none());
    }

    /// End-to-end chrome-compat validation of the real extracted Bitwarden
    /// tree (spike artifact, env-gated, never committed).
    #[test]
    fn chrome_real_bitwarden_tree_validates_when_present() {
        let Ok(path) = std::env::var("MYBRO_SPIKE_BITWARDEN_TREE") else {
            return;
        };
        let source = PathBuf::from(path);
        // work on a copy: normalization rewrites the manifest in place
        let copy = tempfile::tempdir().unwrap();
        let mut paths = Vec::new();
        walk(&source, &source, &mut paths).unwrap();
        for rel in paths {
            let target = copy.path().join(&rel);
            fs::create_dir_all(target.parent().unwrap()).unwrap();
            fs::copy(source.join(&rel), target).unwrap();
        }
        let disclosures = normalize_chrome_manifest(copy.path()).unwrap();
        eprintln!("real-normalize disclosures: {disclosures:?}");
        let policy = validate_tree_chrome(copy.path()).unwrap();
        eprintln!(
            "real-validate: required={} optional={} hosts={:?} war={} sandbox={:?} popup={:?} files={} bytes={}",
            policy.base.required_permissions.len(),
            policy.base.optional_permissions.len(),
            policy.base.required_host_patterns,
            policy.war_entries.len(),
            policy.sandbox_pages,
            policy.popup_page,
            policy.base.file_count,
            policy.base.byte_size,
        );
        assert_eq!(policy.base.required_permissions.len(), 16);
        assert_eq!(policy.popup_page.as_deref(), Some("popup/index.html"));
        assert_eq!(policy.sandbox_pages.len(), 2);
        assert_eq!(policy.war_entries.len(), 1);
    }
}
