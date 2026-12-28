//! Saving the displayed page as a PDF through WebKit's documented
//! `createPDFWithConfiguration:completionHandler:`.

use std::{
    cell::Cell,
    path::{Path, PathBuf},
};

use nsh_platform_apple::web_download;
use nsh_platform_macos::ComponentContext;
use objc2::{msg_send, rc::Retained, runtime::AnyObject};
use objc2_foundation::{NSData, NSDataWritingOptions, NSError, NSString, NSURL, NSUUID};
use serde_json::json;

use super::{downloads::unique_path, web_url};

/// What one save command knew when it was issued. A later navigation must not
/// rewrite the name or reported origin of the PDF the user asked for here.
struct Target {
    id: String,
    url: String,
    title: String,
    filename: String,
    data_dir: Option<PathBuf>,
}

fn target(web: &AnyObject, data_dir: Option<&str>) -> Target {
    let (title, host) = {
        // SAFETY: WKWebView's documented title and URL getters, and NSURL's
        // documented host getter.
        let title: Option<Retained<NSString>> = unsafe { msg_send![web, title] };
        // SAFETY: as above.
        let url: Option<Retained<NSURL>> = unsafe { msg_send![web, URL] };
        let host = url
            .as_ref()
            .and_then(|url| url.host())
            .map_or_default(|host| host.to_string());
        (title.map_or_default(|title| title.to_string()), host)
    };
    // Foundation's documented NSUUID API.
    let id = NSUUID::UUID().UUIDString().to_string().to_lowercase();
    let filename = pdf_file_name(&title, &host);
    Target {
        id,
        url: web_url(web),
        title,
        filename,
        data_dir: data_dir.map(PathBuf::from),
    }
}

/// The PDF file name for a page title and host. The chosen title/host is only
/// a base name: it is sanitized before `.pdf` is added, then the whole file
/// name passes through the shared download sanitizer for its 200-byte cap.
fn pdf_file_name(title: &str, host: &str) -> String {
    let base = if title.trim().is_empty() {
        if host.trim().is_empty() { "page" } else { host }
    } else {
        title
    };
    // A page controls its title and can make it arbitrarily long. Cap the
    // input before sanitizing it; the final pass still makes the exact
    // 200-byte decision on UTF-8 boundaries. Sanitizing the base separately
    // keeps a dot-only title from swallowing the leading dot of `.pdf`.
    let base: String = base.chars().take(240).collect();
    let base = web_download::file_name(&base);
    if base.to_ascii_lowercase().ends_with(".pdf") {
        base
    } else {
        web_download::file_name(&format!("{base}.pdf"))
    }
}

/// `<dataDir>/downloads/<id>/<filename>`, the same layout as a download.
fn destination(target: &Target) -> Result<(PathBuf, Retained<NSURL>), String> {
    let root = target
        .data_dir
        .clone()
        .ok_or_else(|| "the app has no data directory".to_owned())?;
    let dir = root.join("downloads").join(&target.id);
    std::fs::create_dir_all(&dir)
        .map_err(|error| format!("cannot create `{}`: {error}", dir.display()))?;
    let path = unique_path(&dir, &target.filename);
    let file_url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
    Ok((path, file_url))
}

fn emit_failed(cx: &ComponentContext, target: &Target, message: &str) {
    cx.emit(
        "pdfSaveFailed",
        json!({
            "id": target.id,
            "url": target.url,
            "title": target.title,
            "filename": target.filename,
            "message": message,
        }),
    );
}

fn emit_saved(cx: &ComponentContext, target: &Target, path: &Path, bytes: usize) {
    cx.emit(
        "pdfSaved",
        json!({
            "id": target.id,
            "url": target.url,
            "title": target.title,
            "filename": target.filename,
            "path": path.to_string_lossy(),
            "bytes": bytes,
        }),
    );
}

fn error_description(error: *mut NSError) -> String {
    if error.is_null() {
        return "WebKit returned no PDF data".to_owned();
    }
    // SAFETY: WebKit's completion contract says a non-null error pointer is a
    // live NSError for the duration of the callback.
    unsafe { &*error }.localizedDescription().to_string()
}

fn finish_save(cx: &ComponentContext, target: &Target, data: *mut NSData, error: *mut NSError) {
    if !error.is_null() {
        emit_failed(cx, target, &error_description(error));
        return;
    }
    if data.is_null() {
        emit_failed(cx, target, "WebKit returned no PDF data");
        return;
    }
    // SAFETY: WebKit's completion contract says a non-null data pointer is a
    // live NSData for the duration of the callback. It is immutable NSData,
    // so its bytes cannot change while they are inspected or written here.
    let data = unsafe { &*data };
    if data.is_empty() {
        emit_failed(cx, target, "WebKit returned empty PDF data");
        return;
    }
    // The documented API promises a valid PDF document. Check its magic before
    // creating the destination so a violating implementation never leaves a
    // mislabeled file behind.
    // SAFETY: `data` is immutable NSData, live for the callback as above, so
    // nothing changes its bytes while the slice is read.
    if !unsafe { data.as_bytes_unchecked() }.starts_with(b"%PDF-") {
        emit_failed(cx, target, "WebKit returned data that is not a PDF");
        return;
    }
    let (path, file_url) = match destination(target) {
        Ok(destination) => destination,
        Err(message) => {
            emit_failed(cx, target, &message);
            return;
        }
    };
    // NSDataWritingAtomic is Foundation's documented temp-file-and-rename
    // write: a failure cannot leave part of the PDF at the destination.
    if let Err(error) = data.writeToURL_options_error(&file_url, NSDataWritingOptions::Atomic) {
        emit_failed(
            cx,
            target,
            &format!(
                "cannot write `{}`: {}",
                path.display(),
                error.localizedDescription()
            ),
        );
        return;
    }
    emit_saved(cx, target, &path, data.len());
}

/// Starts one PDF capture of the page currently displayed in `web`. The
/// completion reports exactly one success or failure event, even if a WebKit
/// regression ever invoked the block again.
pub(super) fn save_pdf(web: &AnyObject, cx: &ComponentContext, data_dir: Option<&str>) {
    let target = target(web, data_dir);
    let cx = cx.clone();
    let reported = Cell::new(false);
    let done = block2::RcBlock::new(move |data: *mut NSData, error: *mut NSError| {
        if reported.replace(true) {
            log::error!("mybro/webview: ignored repeated createPDF completion");
            return;
        }
        finish_save(&cx, &target, data, error);
    });
    // SAFETY: WebKit's documented createPDFWithConfiguration:completionHandler:
    // (macOS 11+). Nil configuration means the bounds of the currently
    // displayed web page, as the header documents.
    unsafe {
        let _: () = msg_send![
            web,
            createPDFWithConfiguration: std::ptr::null::<AnyObject>(),
            completionHandler: &*done
        ];
    }
}

#[cfg(test)]
mod tests {
    use super::pdf_file_name;

    #[test]
    fn pdf_names_prefer_title_then_host_then_page() {
        assert_eq!(
            pdf_file_name("Example Page", "example.com"),
            "Example Page.pdf"
        );
        assert_eq!(pdf_file_name("", "example.com"), "example.com.pdf");
        assert_eq!(pdf_file_name("  ", "example.com"), "example.com.pdf");
        assert_eq!(pdf_file_name("", ""), "page.pdf");
    }

    #[test]
    fn pdf_names_use_download_sanitization() {
        assert_eq!(pdf_file_name("../a/b:", "example.com"), "b.pdf");
        assert_eq!(pdf_file_name("...hidden", "example.com"), "hidden.pdf");
        assert_eq!(pdf_file_name("...", "example.com"), "download.pdf");
        assert_eq!(pdf_file_name("already.pdf", "example.com"), "already.pdf");
        assert_eq!(pdf_file_name("a\u{202e}b", "example.com"), "ab.pdf");
    }

    #[test]
    fn pdf_names_stay_within_download_name_limit() {
        let name = pdf_file_name(&"a".repeat(500), "example.com");
        assert!(name.len() <= 200, "{} bytes", name.len());
        assert_eq!(
            std::path::Path::new(&name).extension(),
            Some("pdf".as_ref()),
            "{name}"
        );
    }
}
