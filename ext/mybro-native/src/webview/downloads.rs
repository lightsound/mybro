//! The custom web view's downloads: WebKit transfers written into the app's
//! data directory and reported in the same shape as the built-in web view's
//! download events.

use std::{
    cell::RefCell,
    collections::HashMap,
    path::{Path, PathBuf},
    rc::Rc,
};

use nsh_platform_apple::web_download;
use nsh_platform_macos::ComponentContext;
use objc2::{
    DefinedClass as _, MainThreadMarker, MainThreadOnly, define_class, msg_send,
    rc::Retained,
    runtime::{AnyObject, NSObject, NSObjectProtocol},
};
use objc2_foundation::{NSData, NSError, NSString, NSURL, NSURLRequest, NSURLResponse, NSUUID};
use serde_json::json;

use super::webkit_types::{WKDownload, WKDownloadExt as _};

/// The downloads of one web view. The delegate is owned here; the delegate's
/// callbacks reach only `State`, never the web view or its handler.
pub(super) struct Downloads {
    state: Rc<State>,
    delegate: Retained<MyBroDownloadDelegate>,
}

struct State {
    cx: ComponentContext,
    /// The app data directory the TS wrapper reports (`process.dataDir`);
    /// WebKit's delegate callbacks run outside the engine context that could
    /// otherwise answer it.
    data_dir: RefCell<Option<PathBuf>>,
    active: RefCell<HashMap<usize, Entry>>,
}

#[derive(Clone)]
struct Entry {
    download: Retained<WKDownload>,
    id: String,
    url: String,
    filename: String,
    path: PathBuf,
    offered: bool,
}

impl Downloads {
    pub(super) fn new(mtm: MainThreadMarker, cx: ComponentContext) -> Rc<Self> {
        let state = Rc::new(State {
            cx,
            data_dir: RefCell::new(nsh_core::data_dir()),
            active: RefCell::new(HashMap::new()),
        });
        let delegate = MyBroDownloadDelegate::new(mtm, Rc::clone(&state));
        Rc::new(Self { state, delegate })
    }

    /// Sets the directory under which `downloads/<id>/<filename>` is made.
    pub(super) fn set_data_dir(&self, dir: Option<&str>) {
        *self.state.data_dir.borrow_mut() = dir.map(PathBuf::from);
    }

    /// Takes `download` as this view's: WebKit asks this transport for its
    /// destination from now on.
    pub(super) fn adopt(&self, download: &AnyObject) {
        let Some(download) = WKDownload::cast(download) else {
            return;
        };
        let key = download_key(download);
        if self.state.active.borrow().contains_key(&key) {
            return;
        }
        download.set_delegate(Some(&self.delegate));
        // Foundation's documented NSUUID API.
        let id = NSUUID::UUID().UUIDString().to_string().to_lowercase();
        let url = download
            .original_request()
            .and_then(|request| request.URL())
            .and_then(|url| url.absoluteString())
            .map_or_default(|string| string.to_string());
        // SAFETY: `download` is a checked WKDownload lent to this transport;
        // the retain claims this transport's own strong reference so the
        // delegate callbacks below find live entry state.
        let Some(download) =
            (unsafe { Retained::retain(std::ptr::from_ref::<WKDownload>(download).cast_mut()) })
        else {
            return;
        };
        self.state.active.borrow_mut().insert(
            key,
            Entry {
                download,
                id,
                url,
                filename: String::new(),
                path: PathBuf::new(),
                offered: false,
            },
        );
    }

    /// Cancels one in-flight transfer by its public event id. The transport
    /// deliberately reports this as a user-visible cancellation: the delegate
    /// is detached first, so WebKit's own cancellation error cannot race in as
    /// a failure after the terminal event.
    pub(super) fn cancel(&self, id: &str) -> bool {
        let key = self
            .state
            .active
            .borrow()
            .iter()
            .find(|(_, entry)| entry.id == id)
            .map(|(key, _)| *key);
        let Some(key) = key else { return false };
        let Some(entry) = self.state.active.borrow_mut().remove(&key) else {
            return false;
        };
        cancel_entry(&entry);
        emit_download(&self.state.cx, &entry, "cancelled", None, None, Some("app"));
        true
    }

    /// The web view is going away: stop every transfer WebKit is writing.
    pub(super) fn cancel_all(&self) {
        let entries = std::mem::take(&mut *self.state.active.borrow_mut());
        for entry in entries.into_values() {
            cancel_entry(&entry);
        }
    }
}

fn cancel_entry(entry: &Entry) {
    let done = block2::RcBlock::new(|_resume: *mut NSData| {});
    // The completion block holds nothing. Clearing the delegate first keeps
    // a cancellation failure from reporting after teardown or a user
    // cancellation.
    entry.download.set_delegate(None);
    entry.download.cancel_transfer(&done);
}

/// The download-transport methods of the generated `WKDownload` type. The
/// delegate setter stays dynamic because this object implements WebKit's
/// delegate informally, while cancellation and the original request use the
/// generated bindings.
trait WKDownloadTransportExt {
    /// The documented `delegate` setter; `None` detaches the delegate, which
    /// the weak property allows.
    fn set_delegate(&self, delegate: Option<&MyBroDownloadDelegate>);

    /// The documented `cancel:` call; `done` is the resume-data completion.
    fn cancel_transfer(&self, done: &block2::DynBlock<dyn Fn(*mut NSData)>);

    /// The documented nullable `originalRequest` property.
    fn original_request(&self) -> Option<Retained<NSURLRequest>>;
}

impl WKDownloadTransportExt for WKDownload {
    fn set_delegate(&self, delegate: Option<&MyBroDownloadDelegate>) {
        let _: () = {
            match delegate {
                // SAFETY: `self` is a checked WKDownload and `setDelegate:` is its
                // documented weak-referencing setter accepting nil; the delegate
                // argument is this transport's live main-thread delegate object.
                Some(delegate) => unsafe { msg_send![self, setDelegate: delegate] },
                // SAFETY: as above, with nil to clear the delegate.
                None => unsafe { msg_send![self, setDelegate: std::ptr::null::<AnyObject>()] },
            }
        };
    }

    fn cancel_transfer(&self, done: &block2::DynBlock<dyn Fn(*mut NSData)>) {
        // SAFETY: `self` is a checked WKDownload, `cancel:` is its documented
        // API taking a copied completion block, and this transport invokes it
        // on the main thread.
        unsafe { self.cancel(Some(done)) }
    }

    fn original_request(&self) -> Option<Retained<NSURLRequest>> {
        // SAFETY: `self` is a checked WKDownload, `originalRequest` is its
        // documented nullable NSURLRequest property, and this transport reads
        // it only on the main thread.
        unsafe { self.originalRequest() }
    }
}

struct DelegateIvars {
    state: Rc<State>,
}

define_class!(
    /// WebKit's `WKDownloadDelegate` for one web view's downloads. WebKit
    /// holds it weakly (the downloads object owns it), and every callback
    /// reaches only the download state.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = DelegateIvars]
    #[name = "MyBroWebDownloadDelegate"]
    struct MyBroDownloadDelegate;

    unsafe impl NSObjectProtocol for MyBroDownloadDelegate {}

    impl MyBroDownloadDelegate {
        /// WebKit has the response and waits for a destination: choose the
        /// app-data `downloads/<id>/<filename>` path the built-in web view's
        /// events promise, then report the started transfer.
        #[unsafe(method(download:decideDestinationUsingResponse:suggestedFilename:completionHandler:))]
        fn decide_destination(
            &self,
            download: &WKDownload,
            response: &NSURLResponse,
            suggested: &NSString,
            done: &block2::Block<dyn Fn(*mut NSURL)>,
        ) {
            let key = download_key(download);
            let decision = {
                let mut active = self.ivars().state.active.borrow_mut();
                let Some(entry) = active.get_mut(&key) else {
                    drop(active);
                    done.call((std::ptr::null_mut(),));
                    return;
                };
                if entry.offered {
                    drop(active);
                    done.call((std::ptr::null_mut(),));
                    return;
                }
                entry.offered = true;
                let url = response
                    .URL()
                    .and_then(|url| url.absoluteString()).map_or_else(|| entry.url.clone(), |url| url.to_string());
                entry.url = url;
                entry.filename = web_download::file_name(&suggested.to_string());
                let data_dir = self.ivars().state.data_dir.borrow().clone();
                destination(entry, data_dir.as_deref())
            };
            match decision {
                Ok((path, file_url)) => {
                    let entry = {
                        let mut active = self.ivars().state.active.borrow_mut();
                        active.get_mut(&key).map(|entry| {
                            entry.path.clone_from(&path);
                            entry.clone()
                        })
                    };
                    if let Some(entry) = entry {
                        emit_download(&self.ivars().state.cx, &entry, "started", None, None, None);
                    }
                    done.call(((&raw const *file_url).cast_mut(),));
                }
                Err(message) => {
                    log::warn!("mybro/webview download cannot start: {message}");
                    let entry = self.ivars().state.active.borrow().get(&key).cloned();
                    if let Some(entry) = entry {
                        emit_download(
                            &self.ivars().state.cx,
                            &entry,
                            "failed",
                            None,
                            Some(message),
                            None,
                        );
                    }
                    done.call((std::ptr::null_mut(),));
                }
            }
        }

        /// WebKit is following an HTTP redirect for the download. The
        /// documented delegate contract answers a `WKDownloadRedirectPolicy`:
        /// Cancel = 0, Allow = 1. Keep downloads confined to web URLs; a
        /// redirect into a custom scheme must never escape this transport.
        #[unsafe(method(download:willPerformHTTPRedirection:newRequest:decisionHandler:))]
        fn redirect(
            &self,
            _download: &WKDownload,
            _response: &NSURLResponse,
            request: &NSURLRequest,
            decide: &block2::Block<dyn Fn(isize)>,
        ) {
            let scheme = request
                .URL()
                .and_then(|url| url.scheme())
                .map_or_default(|scheme| scheme.to_string().to_lowercase());
            let allow = redirect_allows_scheme(&scheme);
            if !allow {
                log::warn!("mybro/webview download redirect cancelled: target is not http/https");
            }
            decide.call((isize::from(allow),));
        }

        /// WebKit finished writing the file: report its size.
        #[unsafe(method(downloadDidFinish:))]
        fn finished(&self, download: &WKDownload) {
            let Some(entry) = self
                .ivars()
                .state
                .active
                .borrow_mut()
                .remove(&download_key(download))
            else {
                return;
            };
            if !entry.offered {
                return;
            }
            match std::fs::metadata(&entry.path) {
                Ok(metadata) => emit_download(
                    &self.ivars().state.cx,
                    &entry,
                    "finished",
                    Some(metadata.len()),
                    None,
                    None,
                ),
                Err(error) => emit_download(
                    &self.ivars().state.cx,
                    &entry,
                    "failed",
                    None,
                    Some(format!(
                        "cannot read the finished download `{}`: {error}",
                        entry.path.display()
                    )),
                    None,
                ),
            }
        }

        /// WebKit stopped before finishing: report why.
        #[unsafe(method(download:didFailWithError:resumeData:))]
        fn failed(&self, download: &WKDownload, error: &NSError, _resume: Option<&NSData>) {
            let Some(entry) = self
                .ivars()
                .state
                .active
                .borrow_mut()
                .remove(&download_key(download))
            else {
                return;
            };
            if !entry.offered {
                return;
            }
            emit_download(
                &self.ivars().state.cx,
                &entry,
                "failed",
                None,
                Some(error.localizedDescription().to_string()),
                None,
            );
        }
    }
);

impl MyBroDownloadDelegate {
    fn new(mtm: MainThreadMarker, state: Rc<State>) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(DelegateIvars { state });
        // SAFETY: NSObject's designated initializer.
        unsafe { msg_send![super(this), init] }
    }
}

/// Whether a redirect target scheme may remain inside the download transport.
fn redirect_allows_scheme(scheme: &str) -> bool {
    matches!(scheme, "https" | "http")
}

/// The destination path and its file URL. WebKit creates the leaf itself, so
/// the parent is made here and an existing leaf is never chosen.
fn destination(
    entry: &Entry,
    data_dir: Option<&Path>,
) -> Result<(PathBuf, Retained<NSURL>), String> {
    let root = data_dir.ok_or_else(|| "the app has no data directory".to_owned())?;
    let dir = root.join("downloads").join(&entry.id);
    std::fs::create_dir_all(&dir)
        .map_err(|error| format!("cannot create `{}`: {error}", dir.display()))?;
    let path = unique_path(&dir, &entry.filename);
    let file_url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
    Ok((path, file_url))
}

/// `dir/<filename>`, or a numbered variant when it exists. The download id's
/// directory is unique already; this is defense against a partial retry.
pub(super) fn unique_path(dir: &Path, filename: &str) -> PathBuf {
    let first = dir.join(filename);
    if !first.exists() {
        return first;
    }
    let (stem, extension) = filename
        .rsplit_once('.')
        .filter(|(stem, extension)| !stem.is_empty() && !extension.is_empty())
        .map(|(stem, extension)| (stem, format!(".{extension}")))
        .unwrap_or((filename, String::new()));
    for n in 2..1000 {
        let candidate = dir.join(format!("{stem}-{n}{extension}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    first
}

fn emit_download(
    cx: &ComponentContext,
    entry: &Entry,
    state: &str,
    bytes: Option<u64>,
    message: Option<String>,
    reason: Option<&str>,
) {
    let mut payload = json!({
        "state": state,
        "id": entry.id,
        "url": entry.url,
        "filename": entry.filename,
        "path": entry.path.to_string_lossy(),
        "source": "transfer",
    });
    if let Some(fields) = payload.as_object_mut() {
        if let Some(bytes) = bytes {
            fields.insert("bytes".to_owned(), bytes.into());
        }
        if let Some(message) = message {
            fields.insert("message".to_owned(), message.into());
        }
        if let Some(reason) = reason {
            fields.insert("reason".to_owned(), reason.into());
        }
    }
    cx.emit("download", payload);
}

fn download_key(download: &WKDownload) -> usize {
    std::ptr::from_ref::<WKDownload>(download) as usize
}

#[cfg(test)]
mod tests {
    use super::redirect_allows_scheme;

    #[test]
    fn download_redirects_allow_only_web_schemes() {
        assert!(redirect_allows_scheme("https"));
        assert!(redirect_allows_scheme("http"));
        assert!(!redirect_allows_scheme("mailto"));
        assert!(!redirect_allows_scheme("file"));
        assert!(!redirect_allows_scheme("javascript"));
        assert!(!redirect_allows_scheme(""));
    }
}
