//! AppKit panels for the web view's UI delegate: JavaScript dialogs, file
//! pickers and media capture permission. Completion handlers are copied when
//! a sheet answers later, and every one is called exactly once.

use std::cell::RefCell;

use dispatch2::{DispatchQueue, DispatchTime};
use objc2::{MainThreadMarker, MainThreadOnly as _, msg_send, rc::Retained, runtime::AnyObject};
use objc2_app_kit::{
    NSAlert, NSAlertFirstButtonReturn, NSModalResponse, NSModalResponseOK, NSOpenPanel,
    NSTextField, NSWindow,
};
use objc2_foundation::{NSArray, NSPoint, NSRect, NSSize, NSString, NSURL};

use super::webkit_types::{WKFrameInfo, WKFrameInfoExt, WKSecurityOriginExt};

fn window(web: &AnyObject) -> Option<Retained<NSWindow>> {
    // SAFETY: NSView's documented `window` property.
    unsafe { msg_send![web, window] }
}

thread_local! {
    /// Sheets being shown. The list owns the alert while AppKit does, so the
    /// completion block never has to own it back (which would be a cycle).
    static SHOWN_ALERTS: RefCell<Vec<Retained<NSAlert>>> = const { RefCell::new(Vec::new()) };
}

fn take_alert(key: usize) -> Option<Retained<NSAlert>> {
    SHOWN_ALERTS.with(|alerts| {
        let mut alerts = alerts.borrow_mut();
        let at = alerts
            .iter()
            .position(|alert| &raw const **alert as usize == key)?;
        Some(alerts.remove(at))
    })
}

/// Schedules the first button's press in debug test runs that ask for it.
/// Real apps never set the variable; it exists so automated runs do not leave
/// a modal JavaScript dialog hanging forever.
fn auto_dismiss_in_tests(alert: &Retained<NSAlert>, button_index: Option<usize>) {
    let Some(button_index) = button_index else {
        return;
    };
    if !cfg!(debug_assertions) || std::env::var_os("MYBRO_WEBVIEW_TEST_DIALOGS").is_none() {
        return;
    }
    let alert = dispatch2::MainThreadBound::new(alert.clone(), alert.mtm());
    let when = DispatchTime::NOW.time(250_000_000);
    if let Err(error) = DispatchQueue::main().after(when, move || {
        dispatch2::run_on_main(move |mtm| {
            let alert = alert.get(mtm);
            // SAFETY: `buttons` is the documented array of the alert's buttons,
            // `objectAtIndex:` the documented NSArray accessor, and `performClick:`
            // documented NSControl API. The closure is retained until it runs on
            // the main queue, so the alert and its button tree are alive.
            let buttons: *mut AnyObject = unsafe { msg_send![&**alert, buttons] };
            // SAFETY: as above.
            let button: *mut AnyObject = unsafe { msg_send![buttons, objectAtIndex: button_index] };
            if !button.is_null() {
                // SAFETY: as above.
                let _: () = unsafe { msg_send![button, performClick: button] };
            }
        });
    }) {
        log::warn!("webview dialog test dismissal could not be scheduled: {error:?}");
    }
}

/// Runs `alert` as a sheet where the web view has a window, else application
/// modal. `finish` runs exactly once with the alert's modal response.
pub(super) fn present(
    alert: &Retained<NSAlert>,
    web: &AnyObject,
    finish: impl Fn(NSModalResponse) + 'static,
) {
    present_with_test_button(alert, web, Some(0), finish);
}

/// `present` without the harness auto-dismissal: browser-owned confirmations
/// are answered through their real buttons by explicit harness commands, so
/// an automatic first-button press would race the answer.
pub(super) fn present_without_test_dismissal(
    alert: &Retained<NSAlert>,
    web: &AnyObject,
    finish: impl Fn(NSModalResponse) + 'static,
) {
    present_with_test_button(alert, web, None, finish);
}

fn present_with_test_button(
    alert: &Retained<NSAlert>,
    web: &AnyObject,
    test_button: Option<usize>,
    finish: impl Fn(NSModalResponse) + 'static,
) {
    auto_dismiss_in_tests(alert, test_button);
    if let Some(window) = window(web) {
        let key = &raw const **alert as usize;
        SHOWN_ALERTS.with(|alerts| alerts.borrow_mut().push(alert.clone()));
        let finish = RefCell::new(Some(finish));
        let done = block2::RcBlock::new(move |response: NSModalResponse| {
            // Kept in a local until the answer is complete: the list must not
            // drop the alert underneath its own dismissal callback.
            let _alert = take_alert(key);
            if let Some(finish) = finish.borrow_mut().take() {
                finish(response);
            }
        });
        // The block is copied by AppKit for the sheet and holds only the
        // completion state, not the alert or web view.
        alert.beginSheetModalForWindow_completionHandler(&window, Some(&*done));
    } else {
        let response = alert.runModal();
        finish(response);
    }
}

fn alert(mtm: MainThreadMarker, message: &str, informative: &str) -> Retained<NSAlert> {
    let alert = NSAlert::new(mtm);
    alert.setMessageText(&NSString::from_str(message));
    alert.setInformativeText(&NSString::from_str(informative));
    alert
}

const MAX_DIALOG_HOST_CHARS: usize = 160;
const MAX_DIALOG_PAGE_TEXT_CHARS: usize = 1_000;

const fn unsafe_identity_char(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{200b}'..='\u{200f}'
                | '\u{202a}'..='\u{202e}'
                | '\u{2060}'..='\u{206f}'
                | '\u{feff}'
        )
}

/// Identity text is browser chrome, but the host value itself crosses a
/// WebKit boundary. Controls, bidi overrides and invisible format characters
/// become visible replacement characters rather than layout authority. A
/// too-long host is middle-elided inside the total cap: end-only truncation
/// could hide the registrable suffix that the user most needs to see, while
/// the explicit mark keeps the elision visible.
fn display_host(host: &str) -> String {
    let sanitized: String = host
        .chars()
        .map(|c| {
            if unsafe_identity_char(c) {
                '\u{fffd}'
            } else {
                c
            }
        })
        .collect();
    let count = sanitized.chars().count();
    if count <= MAX_DIALOG_HOST_CHARS {
        return sanitized;
    }
    // Reserve one scalar for the ellipsis and give the suffix one more scalar
    // than the prefix. For a 160-scalar cap the shape is 79 + "…" + 80.
    let prefix_len = (MAX_DIALOG_HOST_CHARS - 1) / 2;
    let suffix_len = MAX_DIALOG_HOST_CHARS - 1 - prefix_len;
    let mut out: String = sanitized.chars().take(prefix_len).collect();
    out.push('…');
    out.extend(sanitized.chars().skip(count - suffix_len));
    out
}

/// A host accessor should already be parsed and canonical. This is the
/// defensive boundary for a violating or opaque implementation: whitespace
/// and URL delimiters make the candidate unusable rather than displayable as
/// something it is not.
fn plausible_host(host: &str) -> bool {
    !host.trim().is_empty()
        && !host
            .chars()
            .any(|c| c.is_whitespace() || matches!(c, '/' | '?' | '#' | '@'))
}

fn select_dialog_host(request_host: Option<&str>, origin_host: Option<&str>) -> Option<String> {
    [request_host, origin_host]
        .into_iter()
        .flatten()
        .find_map(|host| plausible_host(host).then(|| display_host(host)))
}

fn frame_request_host(frame: &WKFrameInfo) -> Option<String> {
    let request = WKFrameInfoExt::request(frame)?;
    let url = request.URL()?;
    url.host().map(|host| host.to_string())
}

fn frame_origin_host(frame: &WKFrameInfo) -> Option<String> {
    let origin = WKFrameInfoExt::security_origin(frame)?;
    WKSecurityOriginExt::host(&*origin).map(|host| host.to_string())
}

/// The dialog's controlling host. The frame request is primary because it is
/// the navigation the user is being asked about; opaque or missing requests
/// fall back to WebKit's security origin, and unusable answers fall back to
/// generic browser-owned wording in the caller. Every frame/security-origin
/// accessor here is an explicit trait invocation so a generated nonnull
/// inherent method cannot silently bypass the nil defense.
fn controlling_host(frame: &AnyObject) -> Option<String> {
    let frame = WKFrameInfoExt::cast(frame)?;
    let request_host = frame_request_host(frame);
    let origin_host = frame_origin_host(frame);
    select_dialog_host(request_host.as_deref(), origin_host.as_deref())
}

fn dialog_texts_for_host(host: Option<&str>, page_text: &str) -> (String, String) {
    let title = host.map_or_else(
        || "This page says:".to_owned(),
        |host| format!("“{host}” says:"),
    );
    let page_text = page_text.chars().take(MAX_DIALOG_PAGE_TEXT_CHARS).collect();
    (title, page_text)
}

fn dialog_texts(frame: &AnyObject, page_text: &str) -> (String, String) {
    let host = controlling_host(frame);
    dialog_texts_for_host(host.as_deref(), page_text)
}

/// `alert()`: one OK button; dismissal is the whole answer. Browser-owned
/// host identity owns the message line; page-controlled text is only the
/// informative body.
pub(super) fn java_script_alert(
    mtm: MainThreadMarker,
    web: &AnyObject,
    frame: &AnyObject,
    message: &str,
    completion: &block2::Block<dyn Fn()>,
) {
    let completion = completion.copy();
    let (title, body) = dialog_texts(frame, message);
    let view = alert(mtm, &title, &body);
    view.addButtonWithTitle(&NSString::from_str("OK"));
    present(&view, web, move |_response| {
        completion.call(());
    });
}

/// `confirm()`: true for OK, false for Cancel or any other dismissal.
pub(super) fn java_script_confirm(
    mtm: MainThreadMarker,
    web: &AnyObject,
    frame: &AnyObject,
    message: &str,
    completion: &block2::Block<dyn Fn(objc2::runtime::Bool)>,
) {
    let completion = completion.copy();
    let (title, body) = dialog_texts(frame, message);
    let view = alert(mtm, &title, &body);
    view.addButtonWithTitle(&NSString::from_str("OK"));
    view.addButtonWithTitle(&NSString::from_str("Cancel"));
    present(&view, web, move |response| {
        completion.call((objc2::runtime::Bool::new(
            response == NSAlertFirstButtonReturn,
        ),));
    });
}

/// `prompt()`: the field's string for OK, `nil` for Cancel or dismissal.
pub(super) fn java_script_prompt(
    mtm: MainThreadMarker,
    web: &AnyObject,
    frame: &AnyObject,
    prompt: &str,
    default_text: &str,
    completion: &block2::Block<dyn Fn(*mut NSString)>,
) {
    let completion = completion.copy();
    let (title, body) = dialog_texts(frame, prompt);
    let view = alert(mtm, &title, &body);
    view.addButtonWithTitle(&NSString::from_str("OK"));
    view.addButtonWithTitle(&NSString::from_str("Cancel"));
    let field = NSTextField::textFieldWithString(&NSString::from_str(default_text), mtm);
    field.setFrame(NSRect::new(
        NSPoint::new(0.0, 0.0),
        NSSize::new(280.0, 24.0),
    ));
    view.setAccessoryView(Some(&field));
    present(&view, web, move |response| {
        if response == NSAlertFirstButtonReturn {
            let value = field.stringValue();
            completion.call(((&raw const *value).cast_mut(),));
        } else {
            completion.call((std::ptr::null_mut(),));
        }
    });
}

/// `<input type="file">`: an application-modal open panel. Modal is enough
/// here and keeps WebKit's completion synchronous; a page file input is rare
/// and the panel itself runs the user's session.
pub(super) fn open_panel(
    mtm: MainThreadMarker,
    multiple: bool,
    folders: bool,
    completion: &block2::Block<dyn Fn(*mut NSArray<NSURL>)>,
) {
    // NSOpenPanel's documented AppKit API.
    let panel = NSOpenPanel::openPanel(mtm);
    panel.setAllowsMultipleSelection(multiple);
    panel.setCanChooseDirectories(folders);
    panel.setCanChooseFiles(true);
    if panel.runModal() == NSModalResponseOK {
        let urls = panel.URLs();
        completion.call(((&raw const *urls).cast_mut(),));
    } else {
        completion.call((std::ptr::null_mut(),));
    }
}

/// A getUserMedia permission prompt. The caller owns any memory and the
/// WebKit decision callback; this function reports only the user's choice.
pub(super) fn media_permission(
    mtm: MainThreadMarker,
    web: &AnyObject,
    origin: &str,
    kind: isize,
    finish: impl Fn(bool) + 'static,
) {
    let what = match kind {
        0 => "camera",
        1 => "microphone",
        _ => "camera and microphone",
    };
    let name = if origin.is_empty() {
        "This page"
    } else {
        origin
    };
    let view = alert(
        mtm,
        &format!("“{name}” wants to use your {what}"),
        "Choose whether this page may use it.",
    );
    view.addButtonWithTitle(&NSString::from_str("Allow"));
    view.addButtonWithTitle(&NSString::from_str("Deny"));
    present(&view, web, move |response| {
        // The sheet's close button is not Allow and counts as a denial.
        finish(response == NSAlertFirstButtonReturn);
    });
}

/// A session-scoped permission prompt for a page capability whose completion
/// is ordinary Rust code rather than a WebKit delegate callback.
fn origin_permission(
    mtm: MainThreadMarker,
    web: &AnyObject,
    origin: &str,
    capability: &str,
    finish: impl Fn(bool) + 'static,
) {
    let name = if origin.is_empty() {
        "This page"
    } else {
        origin
    };
    let view = alert(
        mtm,
        &format!("“{name}” wants to use your {capability}"),
        "Choose whether this page may use it.",
    );
    view.addButtonWithTitle(&NSString::from_str("Allow"));
    view.addButtonWithTitle(&NSString::from_str("Deny"));
    // Real users always choose. The automated harness can mark one loopback
    // origin as a deny probe; the variable is inert unless the existing
    // debug-only MYBRO_WEBVIEW_TEST_DIALOGS auto-dismissal is also enabled.
    let test_button = usize::from(
        capability == "notifications"
            && std::env::var("MYBRO_WEBVIEW_TEST_NOTIFICATION_DENY_ORIGINS")
                .is_ok_and(|origins| origins.split(',').any(|candidate| candidate == origin)),
    );
    present_with_test_button(&view, web, Some(test_button), move |response| {
        finish(response == NSAlertFirstButtonReturn);
    });
}

/// A page geolocation permission prompt. The completion resumes or denies
/// the queued CoreLocation requests.
pub(super) fn geolocation_permission(
    mtm: MainThreadMarker,
    web: &AnyObject,
    origin: &str,
    finish: impl Fn(bool) + 'static,
) {
    origin_permission(mtm, web, origin, "location", finish);
}

/// A page notification permission prompt. The completion resolves the shim's
/// permission promise and unblocks no platform API by itself: host posting is
/// a separate browser-shell operation.
pub(super) fn notification_permission(
    mtm: MainThreadMarker,
    web: &AnyObject,
    origin: &str,
    finish: impl Fn(bool) + 'static,
) {
    origin_permission(mtm, web, origin, "notifications", finish);
}

#[cfg(test)]
mod tests {
    use super::{
        MAX_DIALOG_HOST_CHARS, MAX_DIALOG_PAGE_TEXT_CHARS, dialog_texts_for_host,
        select_dialog_host,
    };

    #[test]
    fn request_host_wins_then_security_origin_then_generic_fallback() {
        assert_eq!(
            select_dialog_host(Some("request.example"), Some("origin.example")),
            Some("request.example".to_owned())
        );
        assert_eq!(
            select_dialog_host(None, Some("origin.example")),
            Some("origin.example".to_owned())
        );
        assert_eq!(select_dialog_host(None, None), None);
        assert_eq!(
            dialog_texts_for_host(None, "page text").0,
            "This page says:"
        );
    }

    #[test]
    fn unusable_host_candidates_fall_through_instead_of_becoming_identity() {
        for bad in [
            "",
            " ",
            "ex ample.com",
            "example.com/path",
            "user@example.com",
        ] {
            assert_eq!(
                select_dialog_host(Some(bad), Some("origin.example")),
                Some("origin.example".to_owned()),
                "{bad:?}"
            );
        }
    }

    #[test]
    fn host_controls_bidi_and_invisible_formatting_are_visible_replacements() {
        assert_eq!(
            select_dialog_host(Some("ex\u{0}\u{202e}\u{200b}ample.com"), None),
            Some("ex\u{fffd}\u{fffd}\u{fffd}ample.com".to_owned())
        );
    }

    #[test]
    fn host_display_is_capped_in_unicode_scalars_with_explicit_middle_elision() {
        let host = format!(
            "{}{}",
            "雪".repeat(MAX_DIALOG_HOST_CHARS - 10),
            "尾".repeat(11)
        );
        let display = select_dialog_host(Some(&host), None).expect("valid unicode host");
        assert_eq!(display.chars().count(), MAX_DIALOG_HOST_CHARS);
        assert!(display.contains('…'));
        assert!(display.ends_with(&"尾".repeat(11)));
    }

    #[test]
    fn page_text_is_capped_in_unicode_scalars_without_becoming_title_text() {
        let page_text = "雪".repeat(MAX_DIALOG_PAGE_TEXT_CHARS + 1);
        let (title, body) = dialog_texts_for_host(Some("example.com"), &page_text);
        assert_eq!(title, "“example.com” says:");
        assert_eq!(body.chars().count(), MAX_DIALOG_PAGE_TEXT_CHARS);
        assert!(!title.contains('雪'));
    }
}
