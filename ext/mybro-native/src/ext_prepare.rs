//! Chrome-route shim preparation: the browser-owned transformation that
//! injects mybro's compatibility shim into a normalized extension tree
//! before sealing. Runs after validation, mechanically: worker wrapper and
//! prelude beside the vendor service worker (so relative chunk resolution
//! keeps working, following Lilo's measured preparer design), shim entries
//! prepended to content-script js arrays, and script tags inserted into
//! every HTML page. Every mutation is disclosed.

use std::fs;
use std::path::{Path, PathBuf};

use sha2::{Digest as _, Sha256};

const SHIM_CORE: &str = include_str!("../shim/mybro-shim-core.js");
const SHIM_WORKER: &str = include_str!("../shim/mybro-shim-worker.js");
const SHIM_PAGE: &str = include_str!("../shim/mybro-shim-page.js");
const SHIM_CONTENT: &str = include_str!("../shim/mybro-shim-content.js");

const SHIM_DIR: &str = "_mybro";
const CORE_FILE: &str = "mybro-shim-core.js";
const PAGE_FILE: &str = "mybro-shim-page.js";
const CONTENT_FILE: &str = "mybro-shim-content.js";
const WORKER_FILE: &str = "mybro-shim-worker.js";
const WRAPPER_FILE: &str = "mybro-background-wrapper.js";

type Result<T> = std::result::Result<T, String>;

fn write_checked(path: &Path, bytes: &[u8]) -> Result<()> {
    if path.exists() {
        return Err(format!(
            "the extension already carries {}: refusing to overwrite extension content",
            path.display()
        ));
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(path, bytes).map_err(|e| e.to_string())
}

fn overwrite_checked(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(path, bytes).map_err(|e| e.to_string())
}

fn normalized_extension_path(raw: &str) -> Result<String> {
    let mut path = raw;
    if let Some(stripped) = path.strip_prefix("./") {
        path = stripped;
    }
    while let Some(stripped) = path.strip_prefix('/') {
        path = stripped;
    }
    if path.is_empty()
        || path.split('/').any(|part| part == ".." || part.is_empty())
        || path.contains('\\')
    {
        return Err(format!("unsafe extension path in manifest: {raw}"));
    }
    Ok(path.to_owned())
}

/// The shim files live beside the vendor worker so importScripts resolves
/// against the directory the vendor worker's own relative chunks expect.
fn prepare_background(
    root: &Path,
    background: &mut serde_json::Map<String, serde_json::Value>,
) -> Result<Option<String>> {
    let Some(service_worker) = background
        .get("service_worker")
        .and_then(|value| value.as_str())
        .map(str::to_owned)
    else {
        return Ok(None);
    };
    if background
        .get("type")
        .and_then(|value| value.as_str())
        .is_some_and(|kind| kind == "module")
    {
        return Err(
            "module-type background service workers are not supported on the chrome route yet"
                .to_owned(),
        );
    }
    let worker_path = normalized_extension_path(&service_worker)?;
    let worker_file = root.join(&worker_path);
    if !worker_file.is_file() {
        return Err(format!(
            "the background service worker {worker_path} is missing"
        ));
    }
    let worker_dir = Path::new(&worker_path)
        .parent()
        .map_or_default(Path::to_path_buf);
    let basename = Path::new(&worker_path)
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| "the service worker path is not valid utf-8".to_owned())?;

    let core_target = root.join(&worker_dir).join(CORE_FILE);
    let worker_shim_target = root.join(&worker_dir).join(WORKER_FILE);
    let wrapper_target = root.join(&worker_dir).join(WRAPPER_FILE);
    write_checked(&core_target, SHIM_CORE.as_bytes())?;
    write_checked(&worker_shim_target, SHIM_WORKER.as_bytes())?;

    let basename_literal = serde_json::to_string(basename).map_err(|e| e.to_string())?;
    // The shim's failure must never silently take the vendor worker down
    // with it: a throwing importScripts is caught so the vendor worker still
    // evaluates, and the error text survives on globalThis for measurement —
    // the probe beacons it, turning worker silence into evidence.
    let wrapper = format!(
        "try {{\n  importScripts('{CORE_FILE}', '{WORKER_FILE}');\n}} catch (shimError) {{\n  globalThis.__mybroShimError = String(shimError && shimError.stack || shimError);\n}}\ntry {{\n  importScripts({basename_literal});\n}} finally {{\n  if (globalThis.__mybroWorkerReady) globalThis.__mybroWorkerReady();\n}}\n"
    );
    write_checked(&wrapper_target, wrapper.as_bytes())?;

    // WebKit never refetches the imported scripts of an unchanged registration
    // URL, so the registered path carries a token of everything the worker
    // evaluates: a changed shim or vendor worker yields a fresh install.
    let mut hasher = Sha256::new();
    hasher.update(wrapper.as_bytes());
    hasher.update(SHIM_CORE.as_bytes());
    hasher.update(SHIM_WORKER.as_bytes());
    hasher.update(fs::read(&worker_file).map_err(|e| e.to_string())?);
    let mut token = crate::crx::hex(&hasher.finalize());
    token.truncate(8);

    let wrapper_relative = if worker_dir.as_os_str().is_empty() {
        WRAPPER_FILE.to_owned()
    } else {
        format!("{}/{WRAPPER_FILE}", worker_dir.display())
    };
    background.insert(
        "service_worker".to_owned(),
        serde_json::Value::String(format!("{wrapper_relative}?mybro={token}")),
    );
    background.insert(
        "mybro_original_service_worker".to_owned(),
        serde_json::Value::String(worker_path),
    );
    Ok(Some(
        "injected the compatibility shim into the background service worker".to_owned(),
    ))
}

fn prepare_content_scripts(scripts: &mut [serde_json::Value]) {
    let core_entry = format!("{SHIM_DIR}/{CORE_FILE}");
    let content_entry = format!("{SHIM_DIR}/{CONTENT_FILE}");
    for script in scripts.iter_mut() {
        let Some(script) = script.as_object_mut() else {
            continue;
        };
        if script
            .get("world")
            .and_then(|world| world.as_str())
            .is_some_and(|world| world.eq_ignore_ascii_case("main"))
        {
            // MAIN-world entries stay unshimmed: the shim must never be
            // visible to page scripts. chrome-route normalization already
            // downgraded these to isolated, so this is defense in depth.
            continue;
        }
        let Some(serde_json::Value::Array(js)) = script.get_mut("js") else {
            continue;
        };
        let files: Vec<String> = js
            .iter()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect();
        if files.is_empty() {
            continue;
        }
        // WebKit runs a file once per listing while Chrome runs it once per
        // document (Lilo's WEBKIT-GAPS 100): first occurrence wins.
        let mut deduped: Vec<String> = Vec::new();
        for file in files {
            if !deduped.contains(&file) {
                deduped.push(file);
            }
        }
        let original = deduped.clone();
        let mut injected = vec![core_entry.clone(), content_entry.clone()];
        for file in deduped {
            if file != core_entry && file != content_entry {
                injected.push(file);
            }
        }
        *js = injected
            .into_iter()
            .map(serde_json::Value::String)
            .collect();
        script.insert(
            "mybro_original_js".to_owned(),
            serde_json::Value::Array(
                original
                    .into_iter()
                    .map(serde_json::Value::String)
                    .collect(),
            ),
        );
    }
}

/// Inserts the page shim as the first element of <head> so it executes
/// before any extension script. Relative paths are used so no assumption
/// about root-absolute resolution inside extension origins is needed.
fn shim_tags_for(depth: usize) -> String {
    let prefix = "../".repeat(depth);
    format!(
        "<script src=\"{prefix}{SHIM_DIR}/{CORE_FILE}\"></script><script src=\"{prefix}{SHIM_DIR}/{PAGE_FILE}\"></script>"
    )
}

fn rewrite_html_pages(root: &Path) -> Result<usize> {
    let mut pages = Vec::new();
    collect_html(root, &mut pages)?;
    let mut rewritten = 0usize;
    for page in pages {
        let bytes = fs::read(&page).map_err(|e| e.to_string())?;
        let Ok(text) = String::from_utf8(bytes) else {
            continue;
        };
        if text.contains(CORE_FILE) {
            continue;
        }
        let depth = page
            .strip_prefix(root)
            .map_or(0, |rel| rel.components().count().saturating_sub(1));
        let tags = shim_tags_for(depth);
        // ASCII lowercasing keeps every byte in place, so an offset found in
        // the copy is the same offset in the page. Full lowercasing does not:
        // some characters change length.
        let lower = text.to_ascii_lowercase();
        let after_tag = |tag: &str| {
            let start = lower.find(tag)?;
            let close = lower.get(start..)?.find('>')?;
            Some(start + close + 1)
        };
        let insertion = if lower.contains("<head") {
            after_tag("<head")
        } else if lower.contains("<html") {
            after_tag("<html")
        } else {
            Some(0)
        };
        let Some((before, after)) = insertion.and_then(|at| text.split_at_checked(at)) else {
            continue;
        };
        let mut updated = String::with_capacity(text.len() + tags.len());
        updated.push_str(before);
        updated.push_str(&tags);
        updated.push_str(after);
        overwrite_checked(&page, updated.as_bytes())?;
        rewritten += 1;
    }
    Ok(rewritten)
}

fn collect_html(dir: &Path, out: &mut Vec<PathBuf>) -> Result<()> {
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        let metadata = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if metadata.is_symlink() {
            continue;
        }
        if metadata.is_dir() {
            collect_html(&path, out)?;
        } else if path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("html"))
        {
            out.push(path);
        }
    }
    Ok(())
}

/// Prepares a validated chrome-route tree in place. Refuses to touch a tree
/// that already carries mybro paths: preparation runs once per extraction.
pub(crate) fn prepare_chrome_tree(root: &Path) -> Result<Vec<String>> {
    let shim_root = root.join(SHIM_DIR);
    write_checked(&shim_root.join(CORE_FILE), SHIM_CORE.as_bytes())?;
    write_checked(&shim_root.join(PAGE_FILE), SHIM_PAGE.as_bytes())?;
    write_checked(&shim_root.join(CONTENT_FILE), SHIM_CONTENT.as_bytes())?;

    let manifest_path = root.join("manifest.json");
    let bytes = fs::read(&manifest_path).map_err(|e| e.to_string())?;
    let mut manifest: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|_| "manifest.json is not valid JSON".to_owned())?;
    let Some(object) = manifest.as_object_mut() else {
        return Err("manifest.json must contain a JSON object".to_owned());
    };

    let mut disclosures = vec![
        "injected the mybro compatibility shim into extension pages and content scripts".to_owned(),
    ];

    if let Some(serde_json::Value::Object(background)) = object.get_mut("background")
        && let Some(disclosure) = prepare_background(root, background)?
    {
        disclosures.push(disclosure);
    }
    if let Some(serde_json::Value::Array(scripts)) = object.get_mut("content_scripts") {
        prepare_content_scripts(scripts);
    }

    let rewritten = rewrite_html_pages(root)?;
    disclosures.push(format!(
        "injected the page shim into {rewritten} HTML page(s)"
    ));

    let serialized = serde_json::to_string_pretty(&manifest).map_err(|e| e.to_string())?;
    fs::write(&manifest_path, serialized).map_err(|e| e.to_string())?;
    Ok(disclosures)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree(files: &[(&str, &str)]) -> tempfile::TempDir {
        let root = tempfile::tempdir().unwrap();
        for (name, content) in files {
            let path = root.path().join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, content).unwrap();
        }
        root
    }

    fn manifest(root: &Path) -> serde_json::Value {
        serde_json::from_slice(&fs::read(root.join("manifest.json")).unwrap()).unwrap()
    }

    const BASE_MANIFEST: &str = r#"{
        "manifest_version": 3,
        "name": "x",
        "version": "1",
        "background": {"service_worker": "background.js"},
        "content_scripts": [
            {"matches": ["https://*/*"], "js": ["content/a.js", "content/a.js", "content/b.js"], "run_at": "document_start"}
        ]
    }"#;

    #[test]
    fn wraps_classic_worker_with_token_and_records_original() {
        let root = tree(&[
            ("manifest.json", BASE_MANIFEST),
            ("background.js", "console.log('vendor')"),
            ("content/a.js", "a"),
            ("content/b.js", "b"),
        ]);
        let disclosures = prepare_chrome_tree(root.path()).unwrap();
        let manifest = manifest(root.path());
        let background = manifest["background"].as_object().unwrap();
        let service_worker = background["service_worker"].as_str().unwrap();
        assert!(
            service_worker.starts_with("mybro-background-wrapper.js?mybro="),
            "unexpected service_worker: {service_worker}"
        );
        assert_eq!(
            background["mybro_original_service_worker"]
                .as_str()
                .unwrap(),
            "background.js"
        );
        let wrapper = fs::read_to_string(root.path().join("mybro-background-wrapper.js")).unwrap();
        assert!(
            wrapper.starts_with(
                "try {\n  importScripts('mybro-shim-core.js', 'mybro-shim-worker.js');"
            )
        );
        assert!(wrapper.contains("globalThis.__mybroShimError"));
        assert!(wrapper.contains("importScripts(\"background.js\")"));
        assert!(root.path().join("mybro-shim-core.js").is_file());
        assert!(root.path().join("mybro-shim-worker.js").is_file());
        assert!(
            disclosures
                .iter()
                .any(|d| d.contains("background service worker"))
        );
    }

    #[test]
    fn prepends_shims_to_content_scripts_and_dedupes() {
        let root = tree(&[
            ("manifest.json", BASE_MANIFEST),
            ("background.js", "w"),
            ("content/a.js", "a"),
            ("content/b.js", "b"),
        ]);
        prepare_chrome_tree(root.path()).unwrap();
        let manifest = manifest(root.path());
        let js = manifest["content_scripts"][0]["js"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        assert_eq!(
            js,
            vec![
                "_mybro/mybro-shim-core.js",
                "_mybro/mybro-shim-content.js",
                "content/a.js",
                "content/b.js"
            ],
            "shim files first, duplicates removed"
        );
        let original = manifest["content_scripts"][0]["mybro_original_js"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        assert_eq!(original, vec!["content/a.js", "content/b.js"]);
        assert!(root.path().join("_mybro/mybro-shim-core.js").is_file());
        assert!(root.path().join("_mybro/mybro-shim-content.js").is_file());
    }

    #[test]
    fn leaves_main_world_entries_unshimmed() {
        let root = tree(&[
            (
                "manifest.json",
                r#"{"manifest_version":3,"name":"x","version":"1",
                    "content_scripts":[{"matches":["https://*/*"],"js":["main.js"],"world":"MAIN"}]}"#,
            ),
            ("main.js", "m"),
        ]);
        prepare_chrome_tree(root.path()).unwrap();
        let manifest = manifest(root.path());
        let js = manifest["content_scripts"][0]["js"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        assert_eq!(js, vec!["main.js"]);
    }

    #[test]
    fn rewrites_html_pages_head_first_with_relative_depth() {
        let root = tree(&[
            (
                "manifest.json",
                r#"{"manifest_version":3,"name":"x","version":"1"}"#,
            ),
            (
                "popup/index.html",
                "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><script src=\"app.js\"></script></head><body></body></html>",
            ),
            (
                "deep/nested/page.html",
                "<html><head></head><body>x</body></html>",
            ),
        ]);
        prepare_chrome_tree(root.path()).unwrap();
        let popup = fs::read_to_string(root.path().join("popup/index.html")).unwrap();
        let head_end = popup.find('>').unwrap(); // first > ends <html>... find head close instead
        let core_pos = popup.find("_mybro/mybro-shim-core.js").unwrap();
        let app_pos = popup.find("app.js").unwrap();
        assert!(
            core_pos < app_pos,
            "shim must execute before extension scripts"
        );
        assert!(popup.contains("<script src=\"../_mybro/mybro-shim-core.js\"></script>"));
        assert!(popup.contains("<script src=\"../_mybro/mybro-shim-page.js\"></script>"));
        let _ = head_end;
        let nested = fs::read_to_string(root.path().join("deep/nested/page.html")).unwrap();
        assert!(nested.contains("<script src=\"../../_mybro/mybro-shim-core.js\"></script>"));
    }

    #[test]
    fn html_rewrite_keeps_its_place_after_a_character_that_grows_in_lowercase() {
        // U+0130 is two bytes and its lowercase is three, so an offset taken
        // from a fully lowercased copy lands one byte late in the page.
        let root = tree(&[
            (
                "manifest.json",
                r#"{"manifest_version":3,"name":"x","version":"1"}"#,
            ),
            (
                "page.html",
                "<!-- \u{130} --><html><head></head><body>x</body></html>",
            ),
        ]);
        prepare_chrome_tree(root.path()).unwrap();
        let page = fs::read_to_string(root.path().join("page.html")).unwrap();
        assert!(
            page.starts_with(
                "<!-- \u{130} --><html><head><script src=\"_mybro/mybro-shim-core.js\"></script>"
            ),
            "unexpected page: {page}"
        );
    }

    #[test]
    fn html_rewrite_is_idempotent_per_file() {
        let root = tree(&[
            (
                "manifest.json",
                r#"{"manifest_version":3,"name":"x","version":"1"}"#,
            ),
            ("page.html", "<html><head></head><body>x</body></html>"),
        ]);
        prepare_chrome_tree(root.path()).unwrap();
        let once = fs::read_to_string(root.path().join("page.html")).unwrap();
        // A second preparation refuses because _mybro exists; rewrite_html_pages alone is idempotent.
        let twice = rewrite_html_pages(root.path()).unwrap();
        assert_eq!(twice, 0);
        assert_eq!(
            fs::read_to_string(root.path().join("page.html")).unwrap(),
            once
        );
    }

    #[test]
    fn refuses_module_workers() {
        let root = tree(&[
            (
                "manifest.json",
                r#"{"manifest_version":3,"name":"x","version":"1","background":{"service_worker":"sw.js","type":"module"}}"#,
            ),
            ("sw.js", "w"),
        ]);
        let error = prepare_chrome_tree(root.path()).unwrap_err();
        assert!(error.contains("module-type"), "unexpected error: {error}");
    }

    #[test]
    fn refuses_to_overwrite_existing_shim_paths() {
        let root = tree(&[
            (
                "manifest.json",
                r#"{"manifest_version":3,"name":"x","version":"1"}"#,
            ),
            ("_mybro/mybro-shim-core.js", "smuggled"),
        ]);
        let error = prepare_chrome_tree(root.path()).unwrap_err();
        assert!(
            error.contains("refusing to overwrite"),
            "unexpected error: {error}"
        );
    }

    #[test]
    fn shim_assets_are_nonempty_and_self_contained() {
        for source in [SHIM_CORE, SHIM_WORKER, SHIM_PAGE, SHIM_CONTENT] {
            assert!(source.len() > 100);
            assert!(
                !source.contains("import "),
                "shims must be dependency-free classic scripts"
            );
        }
        assert!(SHIM_CORE.contains("app.mybro.channel"));
        assert!(SHIM_CORE.contains("Symbol.dispose"));
    }
}
