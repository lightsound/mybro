//! Trusted input for the custom web view, as nsh's built-in web view makes it:
//! AppKit events constructed like the user's own and handed to the responder.

use nsh_core::JsonValue;
use objc2::{msg_send, rc::Retained, runtime::AnyObject};
use objc2_app_kit::{NSEvent, NSEventModifierFlags, NSEventType, NSWindow};
use objc2_foundation::{NSPoint, NSProcessInfo, NSString};

/// The ANSI keyboard's virtual key codes (`kVK_ANSI_*`), by the character
/// their key types on the US layout without Shift (`\0`: not a character key).
const US_KEYS: &[u8; 51] = b"asdfhgzxcv\0bqweryt123465=97-80]ou[ip\0lj'k;\\,/nm.\0\0`";

/// A virtual key code no key has, for what no US key types: WebKit names it
/// no key (`code` "Unidentified"), where 0 would be A.
const NO_KEY: u16 = 0xffff;

enum WebInput {
    Click { x: f64, y: f64 },
    Text(String),
    Key(&'static str),
}

fn parse(input: &JsonValue) -> Option<WebInput> {
    match input.get("type").and_then(|kind| kind.as_str()) {
        Some("click") => Some(WebInput::Click {
            x: input.get("x").and_then(JsonValue::as_f64)?,
            y: input.get("y").and_then(JsonValue::as_f64)?,
        }),
        Some("text") => input
            .get("text")
            .and_then(|text| text.as_str())
            .map(|text| WebInput::Text(text.to_owned())),
        Some("key") => match input.get("key").and_then(|key| key.as_str()) {
            Some("Enter") => Some(WebInput::Key("Enter")),
            Some("Tab") => Some(WebInput::Key("Tab")),
            Some("Escape") => Some(WebInput::Key("Escape")),
            Some("Backspace") => Some(WebInput::Key("Backspace")),
            _ => None,
        },
        _ => None,
    }
}

/// `sendInput()`: events made as AppKit makes the user's and handed to the
/// web view, so the page sees them trusted, which injected scripts cannot do.
pub(super) fn send_input(web: &AnyObject, input_json: &JsonValue) {
    let Some(input) = parse(input_json) else {
        log::warn!("mybro/webview: invalid sendInput arguments");
        return;
    };
    // SAFETY: AppKit's and WebKit's documented API, on the main thread.
    let window: Option<Retained<NSWindow>> = unsafe { msg_send![web, window] };
    let Some(window) = window else { return };
    // Keys go to the first responder, which a click makes the web view
    // too: it takes the keyboard focus, unless it has it already.
    // SAFETY: as above.
    let first: Option<Retained<AnyObject>> = unsafe { msg_send![&*window, firstResponder] };
    if first.as_deref().is_none_or(|f| !std::ptr::eq(f, web)) {
        // SAFETY: as above.
        let _: objc2::runtime::Bool = unsafe { msg_send![&*window, makeFirstResponder: web] };
    }
    let time = NSProcessInfo::processInfo().systemUptime();
    match input {
        WebInput::Click { x, y } => {
            // CSS pixels are points scaled by the page's zoom and magnification.
            // SAFETY: `web` is a live WKWebView; pageZoom is its documented property.
            let zoom: f64 = unsafe { msg_send![web, pageZoom] };
            // SAFETY: as for pageZoom; magnification is a documented property.
            let magnification: f64 = unsafe { msg_send![web, magnification] };
            let scale = zoom * magnification;
            // SAFETY: convertPoint:toView: is NSView's documented method; a nil view
            // means window coordinates.
            let point: NSPoint = unsafe {
                msg_send![
                    web,
                    convertPoint: NSPoint::new(x * scale, y * scale),
                    toView: std::ptr::null::<AnyObject>()
                ]
            };
            for (kind, pressure) in [
                (NSEventType::LeftMouseDown, 1.0),
                (NSEventType::LeftMouseUp, 0.0),
            ] {
                let Some(event) = NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
                        kind,
                        point,
                        NSEventModifierFlags::empty(),
                        time,
                        window.windowNumber(),
                        None,
                        0,
                        1,
                        pressure,
                    ) else {
                        continue;
                    };
                if kind == NSEventType::LeftMouseDown {
                    // SAFETY: `event` is the live NSEvent made above; mouseDown: is the
                    // NSResponder method AppKit itself calls with the user's events.
                    let _: () = unsafe { msg_send![web, mouseDown: &*event] };
                } else {
                    // SAFETY: as for mouseDown:.
                    let _: () = unsafe { msg_send![web, mouseUp: &*event] };
                }
            }
        }
        WebInput::Text(text) => {
            // The US layout's key (and Shift) for each character, so the
            // page's `KeyboardEvent.code` names the key a user would press;
            // a line break is Return, and what no US key types (`é`, CJK,
            // emoji) no key at all (`code` "Unidentified").
            for c in text.chars() {
                let c = if c == '\n' { '\r' } else { c };
                let (code, shift) = us_typing_key(c).unwrap_or((NO_KEY, false));
                // What the key types without Shift (`a` for `A`), as AppKit's own.
                let plain = us_key(code).unwrap_or(c);
                key(
                    web,
                    &window,
                    time,
                    &c.to_string(),
                    &plain.to_string(),
                    code,
                    shift,
                );
            }
        }
        WebInput::Key(name) => {
            let (chars, code) = match name {
                "Enter" => ("\r", 36),
                "Tab" => ("\t", 48),
                "Escape" => ("\u{1b}", 53),
                "Backspace" => ("\u{7f}", 51),
                _ => return,
            };
            key(web, &window, time, chars, chars, code, false);
        }
    }
}

/// A key's down and up, with `chars` typed (`plain` without modifiers),
/// handed to the web view.
fn key(
    web: &AnyObject,
    window: &NSWindow,
    time: f64,
    chars: &str,
    plain: &str,
    code: u16,
    shift: bool,
) {
    let s = NSString::from_str(chars);
    let plain = NSString::from_str(plain);
    for kind in [NSEventType::KeyDown, NSEventType::KeyUp] {
        let event = NSEvent::keyEventWithType_location_modifierFlags_timestamp_windowNumber_context_characters_charactersIgnoringModifiers_isARepeat_keyCode(
            kind,
            NSPoint::new(0.0, 0.0),
            if shift { NSEventModifierFlags::Shift } else { NSEventModifierFlags::empty() },
            time,
            window.windowNumber(),
            None,
            &s,
            &plain,
            false,
            code,
        );
        let Some(event) = event else { continue };
        if kind == NSEventType::KeyDown {
            // SAFETY: NSResponder's documented API, on the main thread.
            let _: () = unsafe { msg_send![web, keyDown: &*event] };
        } else {
            // SAFETY: as above.
            let _: () = unsafe { msg_send![web, keyUp: &*event] };
        }
    }
}

/// The character the key of virtual key code `code` types on the US layout
/// without Shift (letters, digits, punctuation).
fn us_key(code: u16) -> Option<char> {
    US_KEYS
        .get(usize::from(code))
        .filter(|&&c| c != 0)
        .map(|&c| c as char)
}

/// The virtual key code of the key typing `c` on the US layout (without
/// Shift), for synthesized key events.
fn us_key_code(c: char) -> Option<u16> {
    let c = u8::try_from(c.to_ascii_lowercase())
        .ok()
        .filter(|&c| c != 0)?;
    let index = US_KEYS.iter().position(|&k| k == c)?;
    u16::try_from(index).ok()
}

/// The key, and whether Shift is down, that type `c` on the US layout:
/// letters, digits, space, Return (`\r`), Tab and punctuation, shifted ones
/// (`A`, `!`, `?`) on their unshifted key. `None` for what no US key types.
fn us_typing_key(c: char) -> Option<(u16, bool)> {
    match c {
        ' ' => return Some((49, false)),
        '\r' => return Some((36, false)),
        '\t' => return Some((48, false)),
        _ => {}
    }
    if let Some(code) = us_key_code(c) {
        return Some((code, c.is_ascii_uppercase()));
    }
    US_KEYS
        .iter()
        .position(|&k| k != 0 && nsh_core::keymap::shifted(k as char) == c)
        .and_then(|i| u16::try_from(i).ok())
        .map(|i| (i, true))
}

#[cfg(test)]
mod tests {
    use super::{us_key, us_typing_key};

    #[test]
    fn typing_keys_follow_the_us_layout() {
        let keys: Vec<_> = "a b!".chars().map(us_typing_key).collect();
        assert_eq!(
            keys,
            [
                Some((0, false)),
                Some((49, false)),
                Some((11, false)),
                Some((18, true))
            ]
        );
        assert_eq!(us_typing_key('N'), Some((45, true)));
        assert_eq!(us_typing_key('?'), Some((44, true)));
        assert_eq!(us_typing_key('\r'), Some((36, false)));
        assert_eq!(us_typing_key('é'), None);
        assert_eq!(us_key(18), Some('1'));
    }
}
