//! Best-effort close protection probes, shared by tab webviews and popups.
//!
//! The probe is a synthetic, cancelable `BeforeUnloadEvent` dispatched in
//! WebKit's documented client content world (`WKContentWorld.defaultClientWorld`)
//! through the documented `evaluateJavaScript:inFrame:inContentWorld:` API.
//! Pages cannot monkeypatch that world's JSON or event machinery, which is
//! why the plain page-world evaluate path is not an acceptable oracle here.
//!
//! This is deliberately not standards beforeunload: the event is untrusted,
//! pages can detect and evade it, and the result is only ever a tiny
//! fixed-shape verdict — never page-controlled strings or objects.

use std::cell::RefCell;

use nsh_core::JsonValue;
use nsh_platform_macos::ComponentContext;
use objc2::{msg_send, rc::Retained, runtime::AnyObject, sel};
use objc2_foundation::{NSData, NSString};
use serde_json::json;

use super::class;

/// The static probe source. It is a literal on purpose: no `.toString()` of
/// host code, no interpolation, nothing the page can influence. It recursively
/// visits same-origin-accessible frames with a depth cap and cycle protection,
/// counts frames it cannot enter without treating them as cancellation, and
/// returns only a JSON string of counts plus the aggregate cancel boolean.
pub(super) const PROBE_SCRIPT: &str = r#"(function () {
  var out = { cancel: false, framesProbed: 0, inaccessibleFrames: 0, errors: 0 };
  var seen = [];
  function probeWindow(w, depth) {
    if (!w || depth > 8 || seen.indexOf(w) !== -1) return;
    seen.push(w);
    var doc;
    try {
      doc = w.document;
      if (!doc) return;
    } catch (_) {
      out.inaccessibleFrames++;
      return;
    }
    var ev;
    try {
      ev = doc.createEvent("BeforeUnloadEvent");
      ev.initEvent("beforeunload", false, true);
      w.dispatchEvent(ev);
      out.framesProbed++;
      var rv = ev.returnValue;
      if (ev.defaultPrevented || (typeof rv === "string" && rv.length > 0)) {
        out.cancel = true;
      }
    } catch (_) {
      out.errors++;
      return;
    }
    var children = [];
    try {
      for (var i = 0; i < w.frames.length; i++) children.push(w.frames[i]);
    } catch (_) {
      out.inaccessibleFrames++;
    }
    for (var j = 0; j < children.length; j++) probeWindow(children[j], depth + 1);
  }
  probeWindow(window, 0);
  return JSON.stringify(out);
})()"#;

/// What the probe learned, reduced to the smallest honest verdict.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ProbeVerdict {
    /// The page or one of its accessible frames asked to stay (`cancel`), or
    /// nothing objected. Counts are clamped diagnostics, never page strings.
    Result {
        cancel: bool,
        frames_probed: u64,
        inaccessible_frames: u64,
        errors: u64,
    },
    /// The documented client-world evaluation API is missing on this WebKit.
    Unsupported,
    /// The probe answered with a malformed payload.
    Invalid,
    /// WebKit reported an evaluation error or no usable result at all.
    Native,
}

/// The largest count kept from a probe payload. Counts bound recursion and
/// error diagnostics only; anything larger is page noise, not information.
const MAX_PROBE_COUNT: u64 = 10_000;

/// Parses the probe's JSON answer strictly: exactly the four fixed fields,
/// counts as non-negative integers. Anything else is page-influenced noise or
/// corruption and must not become a verdict.
pub(crate) fn parse_probe_result(text: &str) -> Option<(bool, u64, u64, u64)> {
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    let object = value.as_object()?;
    if object.len() != 4 {
        return None;
    }
    let cancel = object.get("cancel")?.as_bool()?;
    let frames = object.get("framesProbed")?.as_u64()?.min(MAX_PROBE_COUNT);
    let inaccessible = object
        .get("inaccessibleFrames")?
        .as_u64()?
        .min(MAX_PROBE_COUNT);
    let errors = object.get("errors")?.as_u64()?.min(MAX_PROBE_COUNT);
    Some((cancel, frames, inaccessible, errors))
}

/// The token of a close-probe command: a positive integer small enough to
/// survive the JSON number round trip exactly.
pub(super) fn close_probe_token(args: &JsonValue) -> Option<u64> {
    let raw = args.get("token")?;
    if let Some(token) = raw.as_u64() {
        return (token > 0).then_some(token);
    }
    let float = raw.as_f64()?;
    (float.fract() == 0.0 && (1.0..9.0e15).contains(&float))
        .then(|| num_traits::cast::<f64, u64>(float))
        .flatten()
}

/// Emits the fixed-shape probe verdict. Nothing page-controlled crosses here:
/// a cancel boolean, clamped counts, or a fixed error kind.
pub(super) fn emit_close_probe(cx: &ComponentContext, token: u64, verdict: ProbeVerdict) {
    match verdict {
        ProbeVerdict::Result {
            cancel,
            frames_probed,
            inaccessible_frames,
            errors,
        } => cx.emit(
            "closeProbe",
            json!({
                "token": token,
                "result": {
                    "cancel": cancel,
                    "framesProbed": frames_probed,
                    "inaccessibleFrames": inaccessible_frames,
                    "errors": errors,
                },
            }),
        ),
        ProbeVerdict::Unsupported => cx.emit(
            "closeProbe",
            json!({ "token": token, "error": "unsupported" }),
        ),
        ProbeVerdict::Invalid => {
            cx.emit("closeProbe", json!({ "token": token, "error": "invalid" }))
        }
        ProbeVerdict::Native => cx.emit("closeProbe", json!({ "token": token, "error": "native" })),
    }
}

type SharedCompletion = RefCell<Option<Box<dyn FnOnce(ProbeVerdict)>>>;

/// Runs the probe in the client content world and calls `completion` exactly
/// once with the verdict. A hung page simply never answers; callers own the
/// timeout because there is no documented way to cancel one evaluation.
pub(super) fn run_probe(web: &AnyObject, completion: impl FnOnce(ProbeVerdict) + 'static) {
    let finish = |verdict: ProbeVerdict, completion: &SharedCompletion| {
        if let Some(finish) = completion.borrow_mut().take() {
            finish(verdict);
        }
    };
    let completion: SharedCompletion = RefCell::new(Some(Box::new(completion)));
    let supported = class(c"WKContentWorld").is_some()
        && {
            // SAFETY: NSObject's documented respondsToSelector: with the selector
            // of WebKit's documented per-world evaluation API (macOS 11+).
            let responds: objc2::runtime::Bool = unsafe {
                msg_send![web, respondsToSelector: sel!(evaluateJavaScript:inFrame:inContentWorld:completionHandler:)]
            };
            responds.as_bool()
        };
    if !supported {
        finish(ProbeVerdict::Unsupported, &completion);
        return;
    }
    // SAFETY: WebKit's documented WKContentWorld class property. nil is
    // treated as unsupported because probing without the client world would
    // silently fall back to the monkeypatchable page world.
    let world: Option<Retained<AnyObject>> = unsafe {
        msg_send![
            class(c"WKContentWorld").expect("checked above"),
            defaultClientWorld
        ]
    };
    let Some(world) = world else {
        finish(ProbeVerdict::Unsupported, &completion);
        return;
    };
    let done = block2::RcBlock::new(move |result: *mut AnyObject, error: *mut AnyObject| {
        if !error.is_null() {
            finish(ProbeVerdict::Native, &completion);
            return;
        }
        // SAFETY: WebKit lends its result for the duration of this callback.
        let text = unsafe { result.as_ref() }
            .and_then(|value| value.downcast_ref::<NSString>())
            .map(ToString::to_string);
        let Some(text) = text else {
            finish(ProbeVerdict::Native, &completion);
            return;
        };
        match parse_probe_result(&text) {
            Some((cancel, frames_probed, inaccessible_frames, errors)) => {
                finish(
                    ProbeVerdict::Result {
                        cancel,
                        frames_probed,
                        inaccessible_frames,
                        errors,
                    },
                    &completion,
                );
            }
            None => finish(ProbeVerdict::Invalid, &completion),
        }
    });
    // SAFETY: WebKit's documented evaluateJavaScript:inFrame:inContentWorld:
    // completionHandler: with frame nil (the main frame) in the client world.
    // WebKit copies the completion block and calls it on the main thread.
    unsafe {
        let _: () = msg_send![
            web,
            evaluateJavaScript: &*NSString::from_str(PROBE_SCRIPT),
            inFrame: std::ptr::null::<AnyObject>(),
            inContentWorld: &*world,
            completionHandler: &*done
        ];
    }
}

/// Cancels a `WKDownload` the close guard refused, without adopting it into the
/// downloads transport. `cancel:` is documented `WKDownload` API.
pub(super) fn cancel_download_object(download: &AnyObject) {
    let done = block2::RcBlock::new(|_resume: *mut NSData| {});
    // SAFETY: `download` is a live WKDownload lent by WebKit; the completion
    // block holds nothing.
    unsafe {
        let _: () = msg_send![download, cancel: &*done];
    }
}

#[cfg(test)]
mod tests {
    use super::{ProbeVerdict, parse_probe_result};

    #[test]
    fn parse_accepts_the_fixed_probe_shape() {
        let parsed = parse_probe_result(
            r#"{"cancel":true,"framesProbed":2,"inaccessibleFrames":1,"errors":0}"#,
        );
        assert_eq!(parsed, Some((true, 2, 1, 0)));
        let parsed = parse_probe_result(
            r#"{"cancel":false,"framesProbed":1,"inaccessibleFrames":0,"errors":0}"#,
        );
        assert_eq!(parsed, Some((false, 1, 0, 0)));
    }

    #[test]
    fn parse_rejects_malformed_page_influenced_or_oversized_shapes() {
        for text in [
            "",
            "null",
            "{}",
            "true",
            r#"{"cancel":"yes","framesProbed":1,"inaccessibleFrames":0,"errors":0}"#,
            r#"{"cancel":true,"framesProbed":1,"inaccessibleFrames":0}"#,
            r#"{"cancel":true,"framesProbed":-1,"inaccessibleFrames":0,"errors":0}"#,
            r#"{"cancel":true,"framesProbed":1,"inaccessibleFrames":0,"errors":0,"extra":1}"#,
            r#"{"cancel":true,"framesProbed":1.5,"inaccessibleFrames":0,"errors":0}"#,
            "not json at all",
        ] {
            assert_eq!(parse_probe_result(text), None, "{text}");
        }
    }

    #[test]
    fn parse_clamps_counts_but_never_reads_page_strings() {
        let parsed = parse_probe_result(
            r#"{"cancel":false,"framesProbed":999999,"inaccessibleFrames":0,"errors":0}"#,
        );
        assert_eq!(parsed, Some((false, 10_000, 0, 0)));
    }

    #[test]
    fn verdict_equality_supports_guard_state_tests() {
        assert_eq!(ProbeVerdict::Unsupported, ProbeVerdict::Unsupported);
        assert_ne!(ProbeVerdict::Invalid, ProbeVerdict::Native);
    }
}
