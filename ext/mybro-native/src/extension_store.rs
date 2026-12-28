//! Native-owned persistence and staged package storage for local extensions.
//!
//! The TypeScript sandbox cannot write these files (`fs/promises` is
//! capability-denied in mybro), so every authoritative byte is written here
//! with `std::fs`: metadata is write-temp/fsync/rename, package bytes live in
//! numbered slots, and inspection copies are private quarantine rather than
//! installed extensions.

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write as _;
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

use crate::ext_package::{self, ManifestPolicy};

pub(crate) const STORE_FORMAT_VERSION: u32 = 1;

/// One file excluded from the installed tree after inspection, disclosed in
/// consent: the publisher-signed hash binds the original bytes, this list is
/// exactly the delta.
#[derive(Clone, Debug, PartialEq, Eq, JsObject)]
pub(crate) struct ExcludedFile {
    pub path: String,
    pub bytes: u64,
}

/// Chrome-compat-only inspection facts. Presence of this field IS the route
/// marker: scoped inspections never carry it.
#[derive(Clone, Debug, PartialEq, Eq, JsObject)]
pub(crate) struct ChromeInspection {
    /// CRX-verified Chrome extension id, 32 letters a-p.
    pub chrome_id: String,
    /// SHA-256 hex of the publisher-signed zip payload consent binds.
    pub zip_sha256: String,
    /// Sourcemap files excluded after inspection.
    pub exclusions: Vec<ExcludedFile>,
    /// Normalization disclosures (file-scheme strips, <`all_urls`> rewrites,
    /// update endpoint removal).
    pub disclosures: Vec<String>,
    /// Human-readable web-accessible-resource exposure summary lines.
    pub war_summary: Vec<String>,
}

/// A validated private staging copy. Its token is the consent binding: the
/// later install consumes this copy and never silently re-reads the user's
/// original path.
#[derive(Clone, Debug, PartialEq, JsObject)]
pub(crate) struct InspectedExtension {
    /// Chrome-compat route facts; absent on the scoped route.
    #[prop(skip_none)]
    pub chrome: Option<ChromeInspection>,
    /// Random single-use inspection token.
    pub token: String,
    /// `"folder"` or `"zip"`.
    pub source_kind: String,
    /// The user-selected path, for display/diagnostics only.
    pub source_path: String,
    /// Manifest extension name.
    pub name: String,
    /// Manifest version.
    pub version: String,
    /// Required extension APIs.
    pub required_permissions: Vec<String>,
    /// Required host patterns, including declarative content-script matches.
    pub required_host_patterns: Vec<String>,
    /// Optional APIs, never granted in this version.
    pub optional_permissions: Vec<String>,
    /// Optional host patterns, never granted in this version.
    pub optional_host_patterns: Vec<String>,
    /// Browser-owned warnings about the package.
    pub warnings: Vec<String>,
    /// Declared surfaces this version of mybro does not present.
    pub unsupported_features: Vec<String>,
    /// Regular files in the package tree.
    pub file_count: u64,
    /// Total uncompressed package bytes.
    pub byte_size: u64,
    /// Deterministic SHA-256 tree hash of the staged bytes.
    pub tree_hash: String,
}

/// One installed extension record. `id` is random once per install record,
/// persisted, and reused by explicit updates; uninstall intentionally ends
/// that identity because its WebKit data is deleted.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsObject)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExtensionRecord {
    /// Stable lowercase UUID of this install record and extension origin host.
    pub id: String,
    /// Manifest extension name at the active slot.
    pub name: String,
    /// Manifest version at the active slot.
    pub version: String,
    /// Whether the extension may load and inject.
    pub enabled: bool,
    /// `"folder"` or `"zip"`, the source kind of the current package bytes.
    pub source_kind: String,
    /// Active numbered package slot.
    pub active_slot: u32,
    /// Required extension APIs granted at the latest consent.
    pub required_permissions: Vec<String>,
    /// Required host patterns granted at the latest consent.
    pub required_host_patterns: Vec<String>,
    /// Optional APIs listed at the latest consent, never granted.
    pub optional_permissions: Vec<String>,
    /// Optional host patterns listed at the latest consent, never granted.
    pub optional_host_patterns: Vec<String>,
    /// Declared extension surfaces this version of mybro does not present.
    /// Required schema field: a record missing it is not a current record at
    /// all, so the whole metadata file reads as corrupt rather than guessing
    /// a value for it. The truthful list is recomputed from the persisted
    /// active package every time the store opens, because the set describes
    /// this browser build, not package bytes frozen at consent time.
    pub unsupported_features: Vec<String>,
    /// Unix seconds when the latest install/update consent was accepted.
    pub consent_timestamp: u64,
    /// Unix seconds of first installation.
    pub installed_at: u64,
    /// Unix seconds of the latest update (initially the install time).
    pub updated_at: u64,
    /// Deterministic SHA-256 tree hash of the active package.
    pub tree_hash: String,
    /// Honest runtime load error, when startup or enable could not load this package.
    #[serde(skip)]
    #[prop(skip_none)]
    pub load_error: Option<String>,
    /// Install route: `"scoped"` (user-selected folder/zip, v1 policy) or
    /// `"chrome"` (verified CRX, Chrome-compat policy). Required schema
    /// field; a record missing it reads as corrupt like any other
    /// schema-incomplete row.
    pub route: String,
    /// CRX-verified Chrome extension id, chrome route only.
    #[serde(default)]
    #[prop(skip_none)]
    pub chrome_id: Option<String>,
    /// SHA-256 of the publisher-signed zip payload, chrome route only.
    #[serde(default)]
    #[prop(skip_none)]
    pub zip_sha256: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExtensionsFile {
    version: u32,
    extensions: Vec<ExtensionRecord>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ControllerFile {
    version: u32,
    identifier: String,
}

/// A staged tree and the exact metadata shown for it.
#[derive(Clone, Debug)]
pub(crate) struct Inspection {
    pub metadata: InspectedExtension,
    pub staged_dir: PathBuf,
}

pub(crate) struct ExtensionStore {
    pub root: PathBuf,
    records: Vec<ExtensionRecord>,
    inspections: HashMap<String, Inspection>,
    metadata_error: Option<String>,
}

pub(crate) fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |duration| duration.as_secs())
}

fn temporary_file_name() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    format!(
        ".tmp-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    )
}

fn atomic_write(path: &Path, bytes: &[u8], mode: u32) -> std::io::Result<()> {
    let parent = path.parent().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "no parent directory")
    })?;
    fs::create_dir_all(parent)?;
    let temp = parent.join(temporary_file_name());
    let write = (|| {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(mode);
        let mut file = options.open(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp, path)?;
        if let Ok(dir) = fs::File::open(parent) {
            dir.sync_all()?;
        }
        Ok::<(), std::io::Error>(())
    })();
    if write.is_err() {
        let _ = fs::remove_file(&temp);
    }
    write
}

fn write_json(path: &Path, value: &impl Serialize) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
    atomic_write(path, &bytes, 0o600).map_err(|e| e.to_string())
}

fn valid_uuid(text: &str) -> bool {
    let parts: Vec<&str> = text.split('-').collect();
    parts.len() == 5
        && parts
            .iter()
            .zip([8usize, 4, 4, 4, 12])
            .all(|(part, len)| part.len() == len && part.bytes().all(|b| b.is_ascii_hexdigit()))
}

pub(crate) fn valid_token(text: &str) -> bool {
    valid_uuid(text) && text.bytes().all(|b| !b.is_ascii_uppercase())
}

impl ExtensionStore {
    pub(crate) fn open(root: PathBuf) -> Result<Self, String> {
        fs::create_dir_all(root.join("staging")).map_err(|e| e.to_string())?;
        fs::create_dir_all(root.join("packages")).map_err(|e| e.to_string())?;
        let path = root.join("extensions.json");
        let mut records = Vec::new();
        let mut metadata_error = None;
        if path.exists() {
            let result = fs::read(&path)
                .map_err(|e| e.to_string())
                .and_then(|bytes| {
                    serde_json::from_slice::<ExtensionsFile>(&bytes).map_err(|e| e.to_string())
                })
                .and_then(|file| {
                    if file.version != STORE_FORMAT_VERSION {
                        return Err(format!(
                            "extensions.json has unsupported version {}",
                            file.version
                        ));
                    }
                    Ok(file.extensions)
                });
            match result {
                Ok(loaded) => records = loaded,
                Err(error) => {
                    metadata_error = Some(format!(
                        "the extension metadata could not be read and will not be overwritten: {error}"
                    ));
                }
            }
        }
        if metadata_error.is_none() {
            // The unsupported-surface list describes the current browser, not
            // package bytes that can be trusted to mean the same thing forever.
            // Recompute it from the persisted active slot at every open.
            // If the package cannot be revalidated, the persisted value is
            // left untouched; startup loading reports that package failure
            // independently instead of inventing declarations here.
            let mut changed = false;
            for record in &mut records {
                let package = root
                    .join("packages")
                    .join(&record.id)
                    .join(format!("slot-{}", record.active_slot));
                if let Ok(policy) = ext_package::validate_tree(&package)
                    && record.unsupported_features != policy.unsupported_features
                {
                    record.unsupported_features = policy.unsupported_features;
                    changed = true;
                }
            }
            if changed {
                write_json(
                    &path,
                    &ExtensionsFile {
                        version: STORE_FORMAT_VERSION,
                        extensions: records.clone(),
                    },
                )?;
            }
        }
        Ok(Self {
            root,
            records,
            inspections: HashMap::new(),
            metadata_error,
        })
    }

    fn ensure_usable(&self) -> Result<(), String> {
        if let Some(error) = &self.metadata_error {
            return Err(error.clone());
        }
        Ok(())
    }

    pub(crate) fn records(&self) -> Result<Vec<ExtensionRecord>, String> {
        self.ensure_usable()?;
        Ok(self.records.clone())
    }

    pub(crate) fn record(&self, id: &str) -> Result<Option<ExtensionRecord>, String> {
        self.ensure_usable()?;
        Ok(self.records.iter().find(|record| record.id == id).cloned())
    }

    pub(crate) fn put_record(&mut self, record: ExtensionRecord) -> Result<(), String> {
        self.ensure_usable()?;
        if let Some(existing) = self
            .records
            .iter_mut()
            .find(|existing| existing.id == record.id)
        {
            *existing = record;
        } else {
            self.records.push(record);
        }
        self.save()
    }

    pub(crate) fn remove_record(&mut self, id: &str) -> Result<Option<ExtensionRecord>, String> {
        self.ensure_usable()?;
        let Some(index) = self.records.iter().position(|record| record.id == id) else {
            return Ok(None);
        };
        let record = self.records.remove(index);
        self.save()?;
        Ok(Some(record))
    }

    pub(crate) fn save(&self) -> Result<(), String> {
        self.ensure_usable()?;
        write_json(
            &self.root.join("extensions.json"),
            &ExtensionsFile {
                version: STORE_FORMAT_VERSION,
                extensions: self.records.clone(),
            },
        )
    }

    pub(crate) fn insert_inspection(&mut self, inspection: Inspection) {
        self.inspections
            .insert(inspection.metadata.token.clone(), inspection);
    }

    pub(crate) fn consume_inspection(&mut self, token: &str) -> Result<Inspection, String> {
        self.inspections.remove(token).ok_or_else(|| {
            "the inspected package is no longer available; inspect it again".to_owned()
        })
    }

    pub(crate) fn discard_inspection(&mut self, token: &str) -> Result<(), String> {
        if !valid_token(token) {
            return Err("invalid inspection token".to_owned());
        }
        if let Some(inspection) = self.inspections.remove(token) {
            ext_package::remove_tree(&inspection.staged_dir).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub(crate) fn package_root(&self, install_id: &str) -> PathBuf {
        self.root.join("packages").join(install_id)
    }

    pub(crate) fn slot_path(&self, install_id: &str, slot: u32) -> PathBuf {
        self.package_root(install_id).join(format!("slot-{slot}"))
    }

    pub(crate) fn active_path(&self, record: &ExtensionRecord) -> PathBuf {
        self.slot_path(&record.id, record.active_slot)
    }

    pub(crate) fn next_slot(&self, install_id: &str, current: u32) -> u32 {
        let highest = fs::read_dir(self.package_root(install_id))
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| {
                entry
                    .file_name()
                    .to_str()?
                    .strip_prefix("slot-")?
                    .parse::<u32>()
                    .ok()
            })
            .max()
            .unwrap_or(0);
        highest.max(current).saturating_add(1)
    }

    /// Sweeping is deliberately conservative: every staging tree is orphan
    /// after a restart, while only the recorded active package slots under
    /// packages are kept.
    pub(crate) fn sweep_orphans(&self) {
        // Corrupt metadata is not evidence that every package is orphaned.
        if self.metadata_error.is_some() {
            return;
        }
        if let Ok(entries) = fs::read_dir(self.root.join("staging")) {
            for entry in entries.flatten() {
                let _ = ext_package::remove_tree(&entry.path());
            }
        }
        let keep: Vec<PathBuf> = self
            .records
            .iter()
            .map(|record| self.active_path(record))
            .collect();
        ext_package::sweep(&self.root.join("packages"), &keep);
    }
}

/// Reads or creates the persistent production controller identifier. The
/// generated value is lowercase because it is also the deterministic host of
/// every extension origin derived from record ids.
pub(crate) fn controller_identifier(
    root: &Path,
    generate: impl FnOnce() -> String,
) -> Result<String, String> {
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let path = root.join("controller.json");
    if path.exists() {
        let bytes = fs::read(&path).map_err(|e| e.to_string())?;
        let file: ControllerFile = serde_json::from_slice(&bytes)
            .map_err(|e| format!("controller.json could not be read: {e}"))?;
        if file.version != STORE_FORMAT_VERSION || !valid_uuid(&file.identifier) {
            return Err("controller.json does not contain a valid version-1 UUID".to_owned());
        }
        let lowercase = file.identifier.to_ascii_lowercase();
        if lowercase != file.identifier {
            write_json(
                &path,
                &ControllerFile {
                    version: STORE_FORMAT_VERSION,
                    identifier: lowercase.clone(),
                },
            )?;
        }
        return Ok(lowercase);
    }
    let identifier = generate().to_ascii_lowercase();
    if !valid_uuid(&identifier) {
        return Err("the generated controller identifier is not a UUID".to_owned());
    }
    write_json(
        &path,
        &ControllerFile {
            version: STORE_FORMAT_VERSION,
            identifier: identifier.clone(),
        },
    )?;
    Ok(identifier)
}

fn rejected_package_extension(path: &Path) -> Option<&'static str> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    match extension.as_str() {
        "crx" => Some(
            "CRX extension packages are not supported; choose an unpacked folder or a .zip file",
        ),
        "xpi" => Some(
            "XPI extension packages are not supported; choose an unpacked folder or a .zip file",
        ),
        "safariextz" => Some("legacy .safariextz extension packages are not supported"),
        _ => None,
    }
}

/// Stages a user-selected package in the store's quarantine area. Nothing in
/// this function installs or loads the package.
pub(crate) fn stage_package(
    root: &Path,
    source: &Path,
    token: &str,
) -> Result<(Inspection, ManifestPolicy), String> {
    if !valid_token(token) {
        return Err("internal error: invalid inspection token".to_owned());
    }
    if source.as_os_str().is_empty() || !source.is_absolute() {
        return Err("choose an extension package by its absolute path".to_owned());
    }
    let metadata = fs::symlink_metadata(source)
        .map_err(|_| "the selected extension package does not exist".to_owned())?;
    let (bytes, source_kind) = if metadata.is_dir() {
        (ext_package::zip_folder(source)?, "folder".to_owned())
    } else if metadata.is_file() {
        if let Some(error) = rejected_package_extension(source) {
            return Err(error.to_owned());
        }
        let is_zip = source
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("zip"));
        if !is_zip {
            return Err(
                "choose an unpacked extension folder or a .zip file containing manifest.json"
                    .to_owned(),
            );
        }
        let length = fs::metadata(source).map_err(|e| e.to_string())?.len();
        if length > ext_package::MAX_ARCHIVE_BYTES {
            return Err("the archive is larger than 64 MB".to_owned());
        }
        let bytes = fs::read(source).map_err(|e| e.to_string())?;
        (bytes, "zip".to_owned())
    } else {
        return Err("choose an unpacked extension folder or a .zip file".to_owned());
    };
    if bytes.len() as u64 > ext_package::MAX_ARCHIVE_BYTES {
        return Err("the archive is larger than 64 MB".to_owned());
    }

    let staged = root.join("staging").join(token);
    if staged.exists() {
        return Err("internal error: inspection token collision".to_owned());
    }
    let unpack_result = ext_package::unpack(&bytes, &staged).and_then(|()| {
        ext_package::validate_tree(&staged)?;
        Ok(())
    });
    if let Err(error) = unpack_result {
        let _ = ext_package::remove_tree(&staged);
        return Err(error);
    }
    let policy = ext_package::validate_tree(&staged)?;
    let tree_hash = ext_package::tree_sha256(&staged).map_err(|e| e.to_string())?;
    let inspection = Inspection {
        metadata: InspectedExtension {
            token: token.to_owned(),
            source_kind,
            source_path: source.to_string_lossy().into_owned(),
            name: policy.name.clone(),
            version: policy.version.clone(),
            required_permissions: policy.required_permissions.clone(),
            required_host_patterns: policy.required_host_patterns.clone(),
            optional_permissions: policy.optional_permissions.clone(),
            optional_host_patterns: policy.optional_host_patterns.clone(),
            warnings: policy.warnings.clone(),
            unsupported_features: policy.unsupported_features.clone(),
            file_count: policy.file_count,
            byte_size: policy.byte_size,
            tree_hash,
            chrome: None,
        },
        staged_dir: staged,
    };
    Ok((inspection, policy))
}

/// Stages a verified CRX package for the Chrome-compat route: verifies the
/// publisher signature, extracts with sourcemap exclusion, normalizes the
/// manifest (disclosed), validates with the chrome-compat policy, and binds
/// consent to the publisher-signed zip hash as well as the staged tree hash.
pub(crate) fn stage_crx_package(
    root: &Path,
    source: &Path,
    token: &str,
) -> Result<(Inspection, ext_package::ChromeManifestPolicy), String> {
    if !valid_token(token) {
        return Err("internal error: invalid inspection token".to_owned());
    }
    if source.as_os_str().is_empty() || !source.is_absolute() {
        return Err("choose an extension package by its absolute path".to_owned());
    }
    let metadata = fs::symlink_metadata(source)
        .map_err(|_| "the selected extension package does not exist".to_owned())?;
    if !metadata.is_file() {
        return Err("choose a .crx extension package file".to_owned());
    }
    if metadata.len() > crate::crx::MAX_CRX_BYTES {
        return Err("the CRX package is larger than 256 MB".to_owned());
    }
    let bytes = fs::read(source).map_err(|e| e.to_string())?;

    let staged = root.join("staging").join(token);
    if staged.exists() {
        return Err("internal error: inspection token collision".to_owned());
    }
    fs::create_dir_all(root.join("staging")).map_err(|e| e.to_string())?;
    let temp = root.join("staging").join(ext_package::temporary_name());
    let outcome =
        crate::crx::extract_verified_crx(&bytes, &temp).and_then(|(verified, extraction)| {
            let mut disclosures = ext_package::normalize_chrome_manifest(&temp)?;
            let mut policy = ext_package::validate_tree_chrome(&temp)?;
            disclosures.extend(crate::ext_prepare::prepare_chrome_tree(&temp)?);
            policy.disclosures = disclosures;
            ext_package::seal_and_place(&temp, &staged)?;
            Ok((verified, extraction, policy))
        });
    let (verified, extraction, policy) = match outcome {
        Ok(done) => done,
        Err(error) => {
            let _ = ext_package::remove_tree(&temp);
            let _ = ext_package::remove_tree(&staged);
            return Err(error);
        }
    };
    let tree_hash = ext_package::tree_sha256(&staged).map_err(|e| e.to_string())?;
    let mut disclosures = policy.disclosures.clone();
    disclosures.push(format!(
        "verified publisher signature: {}-bit RSA key, {} proof(s), extension id {}",
        verified.key_bits, verified.rsa_proofs, verified.extension_id
    ));
    let war_summary = policy
        .war_entries
        .iter()
        .map(|entry| {
            format!(
                "{} exposed to {}",
                entry.resources.join(", "),
                if entry.matches.is_empty() {
                    "all websites".to_owned()
                } else {
                    entry.matches.join(", ")
                }
            )
        })
        .collect();
    let inspection = Inspection {
        metadata: InspectedExtension {
            token: token.to_owned(),
            source_kind: "crx".to_owned(),
            source_path: source.to_string_lossy().into_owned(),
            name: policy.base.name.clone(),
            version: policy.base.version.clone(),
            required_permissions: policy.base.required_permissions.clone(),
            required_host_patterns: policy.base.required_host_patterns.clone(),
            optional_permissions: policy.base.optional_permissions.clone(),
            optional_host_patterns: policy.base.optional_host_patterns.clone(),
            warnings: policy.base.warnings.clone(),
            unsupported_features: policy.base.unsupported_features.clone(),
            file_count: policy.base.file_count,
            byte_size: policy.base.byte_size,
            tree_hash,
            chrome: Some(ChromeInspection {
                chrome_id: verified.extension_id.clone(),
                zip_sha256: verified.zip_sha256,
                exclusions: extraction
                    .excluded
                    .iter()
                    .map(|(path, bytes)| ExcludedFile {
                        path: path.clone(),
                        bytes: *bytes,
                    })
                    .collect(),
                disclosures,
                war_summary,
            }),
        },
        staged_dir: staged,
    };
    Ok((inspection, policy))
}

/// Revalidates the staged tree hash and moves it into its numbered inactive
/// slot. The rename is inside one store filesystem and the slot does not
/// become active in metadata until after a successful load.
pub(crate) fn move_inspection_to_slot(
    store: &ExtensionStore,
    inspection: &Inspection,
    install_id: &str,
    slot: u32,
) -> Result<PathBuf, String> {
    if !valid_token(install_id) {
        return Err("internal error: invalid extension id".to_owned());
    }
    if ext_package::tree_sha256(&inspection.staged_dir).map_err(|e| e.to_string())?
        != inspection.metadata.tree_hash
    {
        let _ = ext_package::remove_tree(&inspection.staged_dir);
        return Err(
            "the extension changed while you were deciding and was not installed".to_owned(),
        );
    }
    let destination = store.slot_path(install_id, slot);
    if destination.exists() {
        return Err("internal error: extension package slot already exists".to_owned());
    }
    fs::create_dir_all(store.package_root(install_id)).map_err(|e| e.to_string())?;
    // As in extraction, macOS refuses to rename a directory whose top is
    // read-only because its `..` entry changes. Unseal only the top for the
    // move, then seal it again at the slot root.
    ext_package::set_mode(&inspection.staged_dir, 0o700).map_err(|e| e.to_string())?;
    fs::rename(&inspection.staged_dir, &destination).map_err(|e| {
        let _ = ext_package::set_mode(&inspection.staged_dir, 0o555);
        e.to_string()
    })?;
    ext_package::set_mode(&destination, 0o555).map_err(|e| e.to_string())?;
    Ok(destination)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(id: &str, slot: u32) -> ExtensionRecord {
        ExtensionRecord {
            id: id.to_owned(),
            name: "Test".to_owned(),
            version: "1.0".to_owned(),
            enabled: true,
            source_kind: "folder".to_owned(),
            active_slot: slot,
            required_permissions: vec!["storage".to_owned()],
            required_host_patterns: vec!["http://127.0.0.1/*".to_owned()],
            optional_permissions: Vec::new(),
            optional_host_patterns: Vec::new(),
            unsupported_features: Vec::new(),
            consent_timestamp: 10,
            installed_at: 10,
            updated_at: 10,
            tree_hash: "hash".to_owned(),
            load_error: None,
            route: "scoped".to_owned(),
            chrome_id: None,
            zip_sha256: None,
        }
    }

    fn fixture_folder(root: &Path) -> PathBuf {
        let folder = root.join("fixture");
        fs::create_dir_all(&folder).unwrap();
        fs::write(
            folder.join("manifest.json"),
            r#"{"manifest_version":3,"name":"Fixture","version":"1.0","permissions":["storage"]}"#,
        )
        .unwrap();
        folder
    }

    #[test]
    fn records_roundtrip_through_atomic_metadata() {
        let root = tempfile::tempdir().unwrap();
        let store_root = root.path().join("Extensions");
        let mut store = ExtensionStore::open(store_root.clone()).unwrap();
        store
            .put_record(record("01234567-89ab-cdef-0123-456789abcdef", 1))
            .unwrap();
        let again = ExtensionStore::open(store_root.clone()).unwrap();
        assert_eq!(again.records().unwrap().len(), 1);
        assert_eq!(
            again.records().unwrap()[0].id,
            "01234567-89ab-cdef-0123-456789abcdef"
        );
        assert!(store_root.join("extensions.json").is_file());
        assert!(
            !fs::read_dir(&store_root)
                .unwrap()
                .flatten()
                .any(|entry| entry.file_name().to_string_lossy().starts_with(".tmp-"))
        );
    }

    #[test]
    fn stale_declarations_are_recomputed_from_the_package_at_open() {
        // the currency path: a current-schema record whose persisted
        // unsupported-feature list no longer matches the installed package
        // is corrected at open, because the truthful list describes this
        // browser build rather than bytes frozen at consent time
        let root = tempfile::tempdir().unwrap();
        let store_root = root.path().join("Extensions");
        let id = "01234567-89ab-cdef-0123-456789abcdef";
        let slot = store_root.join("packages").join(id).join("slot-1");
        fs::create_dir_all(&slot).unwrap();
        fs::write(
            slot.join("manifest.json"),
            r#"{"manifest_version":3,"name":"Stale","version":"1.0","permissions":["storage"],"action":{},"commands":{}}"#,
        )
        .unwrap();
        fs::write(
            store_root.join("extensions.json"),
            format!(
                r#"{{"version":1,"extensions":[{{"id":"{id}","name":"Stale","version":"1.0","enabled":true,"sourceKind":"folder","activeSlot":1,"requiredPermissions":["storage"],"requiredHostPatterns":[],"optionalPermissions":[],"optionalHostPatterns":[],"unsupportedFeatures":[],"consentTimestamp":10,"installedAt":10,"updatedAt":10,"treeHash":"hash","route":"scoped"}}]}}"#
            ),
        )
        .unwrap();

        let store = ExtensionStore::open(store_root.clone()).unwrap();
        let records = store.records().unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(
            records[0].unsupported_features,
            vec![
                "action buttons and popups".to_owned(),
                "extension commands".to_owned()
            ]
        );
        let persisted = fs::read_to_string(store_root.join("extensions.json")).unwrap();
        assert!(persisted.contains("unsupportedFeatures"));
        assert!(persisted.contains("action buttons and popups"));
    }

    #[test]
    fn unrevalidateable_packages_keep_their_persisted_declarations() {
        // when the active slot can no longer be validated there is nothing
        // truthful to recompute, so the persisted list is left exactly as it
        // was; startup loading reports the package failure independently
        let root = tempfile::tempdir().unwrap();
        let store_root = root.path().join("Extensions");
        fs::create_dir_all(&store_root).unwrap();
        let id = "01234567-89ab-cdef-0123-456789abcdef";
        fs::write(
            store_root.join("extensions.json"),
            format!(
                r#"{{"version":1,"extensions":[{{"id":"{id}","name":"Stale","version":"1.0","enabled":true,"sourceKind":"folder","activeSlot":1,"requiredPermissions":["storage"],"requiredHostPatterns":[],"optionalPermissions":[],"optionalHostPatterns":[],"unsupportedFeatures":["bogus surface"],"consentTimestamp":10,"installedAt":10,"updatedAt":10,"treeHash":"hash","route":"scoped"}}]}}"#
            ),
        )
        .unwrap();

        let store = ExtensionStore::open(store_root).unwrap();
        let records = store.records().unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(
            records[0].unsupported_features,
            vec!["bogus surface".to_owned()]
        );
    }

    #[test]
    fn records_missing_current_schema_fields_are_unreadable() {
        // there is no schema migration: a record written before
        // unsupportedFeatures/route existed is not a current record, so the
        // metadata file reads as corrupt — never overwritten, never
        // half-loaded — exactly like any other unreadable payload
        let root = tempfile::tempdir().unwrap();
        let store_root = root.path().join("Extensions");
        let id = "01234567-89ab-cdef-0123-456789abcdef";
        let slot = store_root.join("packages").join(id).join("slot-1");
        fs::create_dir_all(&slot).unwrap();
        fs::write(
            slot.join("manifest.json"),
            r#"{"manifest_version":3,"name":"Legacy","version":"1.0","permissions":["storage"],"action":{},"commands":{}}"#,
        )
        .unwrap();
        let original = format!(
            r#"{{"version":1,"extensions":[{{"id":"{id}","name":"Legacy","version":"1.0","enabled":true,"sourceKind":"folder","activeSlot":1,"requiredPermissions":["storage"],"requiredHostPatterns":[],"optionalPermissions":[],"optionalHostPatterns":[],"consentTimestamp":10,"installedAt":10,"updatedAt":10,"treeHash":"hash"}}]}}"#
        );
        fs::write(store_root.join("extensions.json"), &original).unwrap();

        let store = ExtensionStore::open(store_root.clone()).unwrap();
        assert!(store.records().unwrap_err().contains("could not be read"));
        assert_eq!(
            fs::read_to_string(store_root.join("extensions.json")).unwrap(),
            original
        );
    }

    #[test]
    fn corrupt_metadata_is_not_overwritten() {
        let root = tempfile::tempdir().unwrap();
        let store_root = root.path().join("Extensions");
        fs::create_dir_all(&store_root).unwrap();
        fs::write(store_root.join("extensions.json"), b"not json").unwrap();
        let mut store = ExtensionStore::open(store_root.clone()).unwrap();
        assert!(store.records().unwrap_err().contains("could not be read"));
        assert!(
            store
                .put_record(record("01234567-89ab-cdef-0123-456789abcdef", 1))
                .is_err()
        );
        assert_eq!(
            fs::read_to_string(store_root.join("extensions.json")).unwrap(),
            "not json"
        );
    }

    #[test]
    fn controller_identifier_persists_lowercase_and_refuses_corruption() {
        let root = tempfile::tempdir().unwrap();
        let first = controller_identifier(root.path(), || {
            "A0D63F36-1111-4222-8333-444455556666".to_owned()
        })
        .unwrap();
        assert_eq!(first, "a0d63f36-1111-4222-8333-444455556666");
        let second = controller_identifier(root.path(), || {
            "ffffffff-ffff-ffff-ffff-ffffffffffff".to_owned()
        })
        .unwrap();
        assert_eq!(first, second);
        fs::write(root.path().join("controller.json"), b"bad").unwrap();
        controller_identifier(root.path(), || {
            panic!("a corrupt record must not mint an identifier")
        })
        .unwrap_err();
    }

    #[test]
    fn staging_consumption_hash_binds_and_slot_move_is_complete() {
        let root = tempfile::tempdir().unwrap();
        let store_root = root.path().join("Extensions");
        fs::create_dir_all(store_root.join("staging")).unwrap();
        let source = fixture_folder(root.path());
        let token = "01234567-89ab-cdef-0123-456789abcdef";
        let (inspection, _) = stage_package(&store_root, &source, token).unwrap();
        assert_eq!(inspection.metadata.name, "Fixture");
        let id = "11234567-89ab-cdef-0123-456789abcdef";
        let slot = move_inspection_to_slot(
            &ExtensionStore::open(store_root).unwrap(),
            &inspection,
            id,
            1,
        )
        .unwrap();
        assert!(slot.join("manifest.json").is_file());
        assert!(!inspection.staged_dir.exists());
    }

    #[test]
    fn a_changed_staged_tree_is_not_installed() {
        let root = tempfile::tempdir().unwrap();
        let store_root = root.path().join("Extensions");
        fs::create_dir_all(store_root.join("staging")).unwrap();
        let source = fixture_folder(root.path());
        let token = "01234567-89ab-cdef-0123-456789abcdef";
        let (inspection, _) = stage_package(&store_root, &source, token).unwrap();
        ext_package::set_mode(&inspection.staged_dir, 0o700).unwrap();
        ext_package::set_mode(&inspection.staged_dir.join("manifest.json"), 0o600).unwrap();
        fs::write(inspection.staged_dir.join("manifest.json"), b"{}").unwrap();
        let store = ExtensionStore::open(store_root).unwrap();
        let error = move_inspection_to_slot(
            &store,
            &inspection,
            "11234567-89ab-cdef-0123-456789abcdef",
            1,
        )
        .unwrap_err();
        assert_eq!(
            error,
            "the extension changed while you were deciding and was not installed"
        );
    }

    #[test]
    fn startup_sweep_keeps_only_active_slots() {
        let root = tempfile::tempdir().unwrap();
        let store_root = root.path().join("Extensions");
        let mut store = ExtensionStore::open(store_root.clone()).unwrap();
        let id = "01234567-89ab-cdef-0123-456789abcdef";
        store.put_record(record(id, 2)).unwrap();
        for path in [
            store.slot_path(id, 1),
            store.slot_path(id, 2),
            store.slot_path("orphan", 1),
            store_root.join("staging/leftover"),
        ] {
            fs::create_dir_all(&path).unwrap();
        }
        store.sweep_orphans();
        assert!(!store.slot_path(id, 1).exists());
        assert!(store.slot_path(id, 2).exists());
        assert!(!store.package_root("orphan").exists());
        assert!(!store_root.join("staging/leftover").exists());
    }
    /// End-to-end staging of the real Bitwarden CRX through the chrome-compat
    /// route (env-gated spike artifact).
    #[test]
    fn stages_real_bitwarden_crx_when_present() {
        let Ok(path) = std::env::var("MYBRO_SPIKE_BITWARDEN_CRX") else {
            return;
        };
        let store_root = tempfile::tempdir().unwrap();
        let (inspection, policy) = stage_crx_package(
            store_root.path(),
            Path::new(&path),
            "01234567-89ab-cdef-0123-456789abcdef",
        )
        .unwrap();
        let chrome = inspection.metadata.chrome.clone().unwrap();
        eprintln!(
            "real-stage: name={} version={} id={} disclosures={:?} war={:?} exclusions={} required={} hosts={:?}",
            inspection.metadata.name,
            inspection.metadata.version,
            chrome.chrome_id,
            chrome.disclosures,
            chrome.war_summary,
            chrome.exclusions.len(),
            inspection.metadata.required_permissions.len(),
            inspection.metadata.required_host_patterns,
        );
        assert_eq!(chrome.chrome_id, "nngceckbapebfimnlniiiahkandclblb");
        assert_eq!(chrome.exclusions.len(), 14);
        assert!(
            chrome
                .disclosures
                .iter()
                .any(|d| d.contains("verified publisher signature"))
        );
        assert_eq!(policy.popup_page.as_deref(), Some("popup/index.html"));
    }
}
