//! Navigation-policy helpers of the custom web view: which schemes may
//! render as a top-level document, which file: loads browser chrome has
//! credited and how far a file: page may read, the session-only insecure
//! TLS exception identity, and the shared popup/open-in-new-tab burst
//! budget, plus the small string codecs those decisions and the load and
//! postMessage paths are built from.

use std::{
    cell::RefCell,
    collections::VecDeque,
    rc::Rc,
    time::{Duration, Instant},
};

use nsh_core::JsonValue;
use objc2_foundation::{NSString, NSURL};

use super::webkit_types::{WKNavigationResponse, WKNavigationResponseExt};

/// Normalizes and keys one insecure TLS exception. HTTPS's default port is
/// implicit in the key; non-default ports are included. IPv6 brackets written
/// by URL APIs are removed because protection-space hosts are unbracketed.
pub(super) fn insecure_exception_key(host: &str, port: Option<u16>) -> Option<String> {
    let host = host.trim();
    let host = host
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
        .unwrap_or(host)
        .to_lowercase();
    if host.is_empty()
        || host
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '/' | '?' | '#' | '@'))
    {
        return None;
    }
    Some(match port {
        None | Some(443) => host,
        Some(port) => format!("{host}:{port}"),
    })
}

const WINDOW_CREATION_BURST_LIMIT: usize = 3;
const WINDOW_CREATION_BURST_WINDOW: Duration = Duration::from_secs(10);

fn admit_window_creation_at(recent: &mut VecDeque<Instant>, now: Instant) -> bool {
    while recent
        .front()
        .is_some_and(|at| now.duration_since(*at) >= WINDOW_CREATION_BURST_WINDOW)
    {
        recent.pop_front();
    }
    if recent.len() >= WINDOW_CREATION_BURST_LIMIT {
        return false;
    }
    recent.push_back(now);
    true
}

/// Admits one popup/openInNewTab attempt into the shared per-component burst
/// budget. Attempts, not only successful windows, count: otherwise failure
/// fallback churn would keep the door open indefinitely.
pub(super) fn admit_window_creation(recent: &Rc<RefCell<VecDeque<Instant>>>) -> bool {
    admit_window_creation_at(&mut recent.borrow_mut(), Instant::now())
}

/// Whether a page-bridge message asks TypeScript to create a tab. Only the
/// exact navigation message is counted; context-menu reports are not window
/// creation until the user chooses an action in browser chrome.
pub(super) fn bridge_message_opens_tab(data: &str) -> bool {
    serde_json::from_str::<JsonValue>(data)
        .ok()
        .and_then(|value| value.get("type")?.as_str().map(str::to_owned))
        .as_deref()
        == Some("mybro:open-tab")
}

/// Schemes that must never render as a top-level document. `about:blank`
/// remains allowed because harnesses and WebKit use it as the empty document.
pub(super) fn blocks_top_level_scheme(scheme: &str, url: &str) -> bool {
    matches!(scheme, "data" | "javascript" | "vbscript")
        || (scheme == "about"
            && !url
                .split(['?', '#'])
                .next()
                .unwrap_or(url)
                .eq_ignore_ascii_case("about:blank"))
}

/// `(scheme, url)` when this response belongs to the main frame. Every
/// response-object accessor is an explicit trait invocation: `response` is a
/// single-word generated inherent accessor as well, and method syntax would
/// silently bypass mybro's nullable defense.
pub(super) fn main_frame_response_target(
    response: &WKNavigationResponse,
) -> Option<(String, String)> {
    if !WKNavigationResponseExt::is_for_main_frame(response) {
        return None;
    }
    let inner = WKNavigationResponseExt::response(response)?;
    let url = inner.URL()?;
    let scheme = url.scheme()?.to_string().to_lowercase();
    let absolute = url.absoluteString()?.to_string();
    Some((scheme, absolute))
}

/// The response-policy outcome of a popup. Downloads intentionally have no
/// allow outcome here: popup download adoption is a separate product decision.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum PopupResponseDecision {
    CancelCloseProbe,
    CancelDangerousScheme,
    CancelDownload,
    CancelUnshowable,
    Allow,
}

/// Pure popup response policy. The close probe wins first, then the final
/// response URL revalidates the same dangerous top-level scheme boundary as
/// the navigation action. A showable blob response follows the ordinary
/// allow path: unlike a tab, a popup's initial document is itself commonly a
/// blob, and the popup action policy is the narrow admission boundary for
/// blob navigations. Every unshowable response and every response WebKit
/// classifies as a download/attachment is cancelled instead.
pub(super) fn popup_response_decision(
    close_guarded: bool,
    response_target: Option<(&str, &str)>,
    can_show_mime_type: bool,
    would_download: bool,
) -> PopupResponseDecision {
    if close_guarded {
        return PopupResponseDecision::CancelCloseProbe;
    }
    if let Some((scheme, url)) = response_target
        && blocks_top_level_scheme(scheme, url)
    {
        return PopupResponseDecision::CancelDangerousScheme;
    }
    if would_download {
        return PopupResponseDecision::CancelDownload;
    }
    if !can_show_mime_type {
        return PopupResponseDecision::CancelUnshowable;
    }
    PopupResponseDecision::Allow
}

/// The canonical comparison key of a local file URL. Query and fragment
/// differences do not change which file a browser-chrome load credited.
pub(super) fn file_credit_key(url: &str) -> Option<String> {
    let nsurl = NSURL::URLWithString(&NSString::from_str(url))?;
    let absolute = nsurl.absoluteString()?.to_string();
    if !absolute
        .get(..5)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("file:"))
    {
        return None;
    }
    Some(
        absolute
            .split(['?', '#'])
            .next()
            .unwrap_or(absolute.as_str())
            .to_owned(),
    )
}

/// The path of a local `file://` URL, without query or fragment: `None`
/// for any other URL and for a file on another host.
fn local_file_path(url: &str) -> Option<&str> {
    const SCHEME: &str = "file://";
    if !url
        .get(..SCHEME.len())
        .is_some_and(|s| s.eq_ignore_ascii_case(SCHEME))
    {
        return None;
    }
    let rest = &url[SCHEME.len()..];
    let slash = rest.find('/')?;
    let host = &rest[..slash];
    if !(host.is_empty() || host.eq_ignore_ascii_case("localhost")) {
        return None;
    }
    let path = &rest[slash..];
    Some(path.split(['?', '#']).next().unwrap_or(path))
}

/// Whether `path` has a `.` or `..` segment, written out or percent-encoded.
fn has_dot_segment(path: &str) -> bool {
    percent_decoded(path)
        .split(|&b| b == b'/')
        .any(|segment| segment == b"." || segment == b"..")
}

/// The folder path (`/a/b/`) a `file://` page may read.
pub(super) fn file_read_scope(uri: &str) -> Option<&str> {
    let path = local_file_path(uri)?;
    if has_dot_segment(path) {
        return None;
    }
    let end = path.rfind('/')? + 1;
    (end > 1).then(|| &path[..end])
}

/// `s` with each `%XX` turned into its byte; a `%` not followed by two hex
/// digits stays as it is.
fn percent_decoded(s: &str) -> Vec<u8> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = |b: u8| {
            let digit = (b as char).to_digit(16)?;
            u8::try_from(digit).ok()
        };
        if bytes[i] == b'%'
            && let (Some(h), Some(l)) = (
                bytes.get(i + 1).copied().and_then(hex),
                bytes.get(i + 2).copied().and_then(hex),
            )
        {
            out.push(h * 16 + l);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    out
}

/// A JS string literal for `s`.
pub(super) fn js_string(s: &str) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

#[cfg(test)]
mod tests {
    use super::{
        PopupResponseDecision, WINDOW_CREATION_BURST_WINDOW, admit_window_creation_at,
        blocks_top_level_scheme, bridge_message_opens_tab, file_credit_key, insecure_exception_key,
        popup_response_decision,
    };
    use std::{collections::VecDeque, time::Duration, time::Instant};

    #[test]
    fn window_creation_burst_admits_three_then_refuses_until_the_window_ages() {
        let start = Instant::now();
        let mut recent = VecDeque::new();
        for index in 0..3 {
            assert!(admit_window_creation_at(
                &mut recent,
                start + Duration::from_millis(index)
            ));
        }
        assert!(!admit_window_creation_at(
            &mut recent,
            start + Duration::from_secs(1)
        ));
        assert_eq!(recent.len(), 3);
        assert!(!admit_window_creation_at(
            &mut recent,
            (start + WINDOW_CREATION_BURST_WINDOW)
                .checked_sub(Duration::from_millis(1))
                .unwrap()
        ));
        assert!(admit_window_creation_at(
            &mut recent,
            start + WINDOW_CREATION_BURST_WINDOW
        ));
        assert_eq!(recent.len(), 3);
    }

    #[test]
    fn dangerous_top_level_schemes_are_blocked_except_about_blank() {
        for (scheme, url) in [
            ("data", "data:text/html,<h1>x</h1>"),
            ("javascript", "javascript:alert(1)"),
            ("vbscript", "vbscript:msgbox(1)"),
            ("about", "about:srcdoc"),
        ] {
            assert!(blocks_top_level_scheme(scheme, url), "{scheme} {url}");
        }
        for (scheme, url) in [
            ("about", "about:blank"),
            ("about", "about:blank#fragment"),
            ("about", "about:blank?query"),
            ("http", "http://example.com/"),
            ("https", "https://example.com/"),
            ("file", "file:///tmp/index.html"),
            ("blob", "blob:https://example.com/id"),
        ] {
            assert!(!blocks_top_level_scheme(scheme, url), "{scheme} {url}");
        }
    }

    #[test]
    fn popup_response_close_probe_cancellation_wins() {
        // Even a dangerous-scheme download-like response is a close-guard
        // cancellation first: no later policy may render or adopt it.
        assert_eq!(
            popup_response_decision(
                true,
                Some(("data", "data:application/octet-stream;base64,AA==")),
                false,
                true,
            ),
            PopupResponseDecision::CancelCloseProbe
        );
    }

    #[test]
    fn popup_response_revalidates_dangerous_top_level_schemes() {
        for (scheme, url) in [
            ("data", "data:text/html,<h1>x</h1>"),
            ("javascript", "javascript:alert(1)"),
            ("about", "about:srcdoc"),
        ] {
            assert_eq!(
                popup_response_decision(false, Some((scheme, url)), true, false),
                PopupResponseDecision::CancelDangerousScheme,
                "{scheme} {url}"
            );
        }
        assert_eq!(
            popup_response_decision(false, Some(("about", "about:blank#fragment")), true, false,),
            PopupResponseDecision::Allow
        );
    }

    #[test]
    fn popup_response_allows_showable_blob_but_never_downloads() {
        // This is the deliberate popup difference from tab policy: blob
        // documents are the normal representation of a window.open popup, so
        // a showable non-download blob response is ordinary content there.
        assert_eq!(
            popup_response_decision(
                false,
                Some(("blob", "blob:https://example.com/id")),
                true,
                false,
            ),
            PopupResponseDecision::Allow
        );
        assert_eq!(
            popup_response_decision(
                false,
                Some(("blob", "blob:https://example.com/id")),
                true,
                true,
            ),
            PopupResponseDecision::CancelDownload
        );
        assert_eq!(
            popup_response_decision(
                false,
                Some(("https", "https://example.com/attachment")),
                true,
                true,
            ),
            PopupResponseDecision::CancelDownload
        );
    }

    #[test]
    fn popup_response_cancels_unshowable_content_instead_of_downloading_it() {
        assert_eq!(
            popup_response_decision(
                false,
                Some(("https", "https://example.com/binary")),
                false,
                false,
            ),
            PopupResponseDecision::CancelUnshowable
        );
        assert_eq!(
            popup_response_decision(false, Some(("https", "https://example.com/")), true, false,),
            PopupResponseDecision::Allow
        );
    }

    #[test]
    fn file_load_credit_keys_ignore_fragments_and_reject_non_file_urls() {
        assert_eq!(
            file_credit_key("file:///tmp/mybro-file.html#one"),
            file_credit_key("file:///tmp/mybro-file.html?x=1#two")
        );
        assert_eq!(file_credit_key("https://example.com/"), None);
        assert_eq!(file_credit_key("not a url"), None);
    }

    #[test]
    fn only_open_tab_bridge_messages_count_as_window_creation() {
        assert!(bridge_message_opens_tab(
            r#"{"type":"mybro:open-tab","url":"https://example.com/"}"#
        ));
        assert!(!bridge_message_opens_tab(
            r#"{"type":"mybro:context-menu","link":{"url":"https://example.com/"}}"#
        ));
        assert!(!bridge_message_opens_tab(
            r#"{"type":"mybro:open-external","url":"mailto:a@b.c"}"#
        ));
        assert!(!bridge_message_opens_tab("not json"));
    }

    #[test]
    fn insecure_exception_keys_match_host_and_non_default_port() {
        assert_eq!(
            insecure_exception_key("EXAMPLE.com", None),
            Some("example.com".to_owned())
        );
        assert_eq!(
            insecure_exception_key("EXAMPLE.com", Some(443)),
            Some("example.com".to_owned())
        );
        assert_eq!(
            insecure_exception_key("EXAMPLE.com", Some(8443)),
            Some("example.com:8443".to_owned())
        );
        assert_eq!(
            insecure_exception_key("[::1]", Some(8443)),
            Some("::1:8443".to_owned())
        );
    }

    #[test]
    fn insecure_exception_keys_reject_empty_and_url_delimiters() {
        for host in [
            "",
            " ",
            "ex ample.com",
            "example.com/path",
            "example.com?",
            "example.com#",
            "user@example.com",
        ] {
            assert_eq!(insecure_exception_key(host, None), None, "{host:?}");
        }
    }
}
