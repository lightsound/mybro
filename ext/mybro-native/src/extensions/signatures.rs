use std::ffi::{CStr, c_char};

use objc2::{
    ClassType as _, ffi,
    runtime::{AnyClass, AnyProtocol, Bool, Sel},
    sel,
};

use super::{MyBroExtensionControllerDelegate, MyBroExtensionTab, MyBroExtensionWindow};

fn adopt_protocol(cls: &'static AnyClass, protocol_name: &'static CStr) -> bool {
    let Some(protocol) = AnyProtocol::get(protocol_name) else {
        return false;
    };
    if cls.conforms_to(protocol) {
        return true;
    }
    // SAFETY: the class is fully registered before use, the protocol is a
    // live runtime object, and this happens once on the main thread before
    // instances are created. The const cast is required by the runtime C API.
    let added =
        unsafe { ffi::class_addProtocol(std::ptr::from_ref::<AnyClass>(cls).cast_mut(), protocol) };
    added.as_bool() || cls.conforms_to(protocol)
}

pub(super) fn adopt_webextension_protocols() -> (bool, bool) {
    (
        adopt_protocol(MyBroExtensionTab::class(), c"WKWebExtensionTab"),
        adopt_protocol(MyBroExtensionWindow::class(), c"WKWebExtensionWindow"),
    )
}

fn encoding_string(types: *const c_char) -> String {
    if types.is_null() {
        return "missing".into();
    }
    // SAFETY: runtime method type strings are NUL-terminated and live for
    // the lifetime of the method/protocol.
    unsafe { CStr::from_ptr(types) }
        .to_string_lossy()
        .into_owned()
}

fn class_method_encoding(cls: &AnyClass, selector: Sel) -> String {
    // SAFETY: documented Objective-C runtime introspection on a live class.
    let method = unsafe { ffi::class_getInstanceMethod(cls, selector) };
    if method.is_null() {
        return "missing".into();
    }
    // SAFETY: `method` is the non-null Method found above.
    encoding_string(unsafe { ffi::method_getTypeEncoding(method) })
}

fn protocol_method_encoding(protocol: &AnyProtocol, selector: Sel) -> String {
    // SAFETY: documented Objective-C runtime introspection. These protocol
    // methods are optional instance methods.
    let description =
        unsafe { ffi::protocol_getMethodDescription(protocol, selector, Bool::NO, Bool::YES) };
    encoding_string(description.types)
}

/// Objective-C method type strings recorded by `class_addMethod` are compact
/// (`@@:@`), while protocol introspection carries layout offsets
/// (`@24@0:8@16`). The offsets are runtime metadata, not part of the ABI type
/// signature, so compare the type atoms rather than the decimal layout text.
fn normalized_encoding(encoding: &str) -> String {
    encoding
        .chars()
        .filter(|character| !character.is_ascii_digit())
        .collect()
}

fn signature_line(
    owner: &str,
    name: &str,
    cls: &AnyClass,
    protocol: Option<&AnyProtocol>,
    selector: Sel,
) -> String {
    let actual = class_method_encoding(cls, selector);
    let expected = protocol.map_or_else(
        || "protocol-unavailable".to_owned(),
        |protocol| protocol_method_encoding(protocol, selector),
    );
    let conforms = protocol.map_or_else(
        || "duck-typed".to_owned(),
        |protocol| cls.conforms_to(protocol).to_string(),
    );
    let matches = protocol.map_or_else(
        || "duck-typed".to_owned(),
        |_| (normalized_encoding(&actual) == normalized_encoding(&expected)).to_string(),
    );
    format!(
        "{owner}.{name}: actual={actual} protocol={expected} match={matches} conforms={conforms}"
    )
}

pub(super) fn signature_report() -> Vec<String> {
    let mut lines = tab_signatures();
    lines.extend(window_signatures());
    lines
}

fn tab_signatures() -> Vec<String> {
    let tab_protocol = AnyProtocol::get(c"WKWebExtensionTab");
    let tab = MyBroExtensionTab::class();
    vec![
        signature_line(
            "tab",
            "windowForWebExtensionContext:",
            tab,
            tab_protocol,
            sel!(windowForWebExtensionContext:),
        ),
        signature_line(
            "tab",
            "indexInWindowForWebExtensionContext:",
            tab,
            tab_protocol,
            sel!(indexInWindowForWebExtensionContext:),
        ),
        signature_line(
            "tab",
            "webViewForWebExtensionContext:",
            tab,
            tab_protocol,
            sel!(webViewForWebExtensionContext:),
        ),
        signature_line(
            "tab",
            "titleForWebExtensionContext:",
            tab,
            tab_protocol,
            sel!(titleForWebExtensionContext:),
        ),
        signature_line(
            "tab",
            "urlForWebExtensionContext:",
            tab,
            tab_protocol,
            sel!(urlForWebExtensionContext:),
        ),
        signature_line(
            "tab",
            "isLoadingCompleteForWebExtensionContext:",
            tab,
            tab_protocol,
            sel!(isLoadingCompleteForWebExtensionContext:),
        ),
        signature_line(
            "tab",
            "isSelectedForWebExtensionContext:",
            tab,
            tab_protocol,
            sel!(isSelectedForWebExtensionContext:),
        ),
        signature_line(
            "tab",
            "loadURL:forWebExtensionContext:completionHandler:",
            tab,
            tab_protocol,
            sel!(loadURL:forWebExtensionContext:completionHandler:),
        ),
        signature_line(
            "tab",
            "reloadFromOrigin:forWebExtensionContext:completionHandler:",
            tab,
            tab_protocol,
            sel!(reloadFromOrigin:forWebExtensionContext:completionHandler:),
        ),
        signature_line(
            "tab",
            "goBackForWebExtensionContext:completionHandler:",
            tab,
            tab_protocol,
            sel!(goBackForWebExtensionContext:completionHandler:),
        ),
        signature_line(
            "tab",
            "goForwardForWebExtensionContext:completionHandler:",
            tab,
            tab_protocol,
            sel!(goForwardForWebExtensionContext:completionHandler:),
        ),
        signature_line(
            "tab",
            "setZoomFactor:forWebExtensionContext:completionHandler:",
            tab,
            tab_protocol,
            sel!(setZoomFactor:forWebExtensionContext:completionHandler:),
        ),
        signature_line(
            "tab",
            "takeSnapshotUsingConfiguration:forWebExtensionContext:completionHandler:",
            tab,
            tab_protocol,
            sel!(takeSnapshotUsingConfiguration:forWebExtensionContext:completionHandler:),
        ),
    ]
}

/// The window's methods, then the two the controller delegate answers about
/// windows.
fn window_signatures() -> Vec<String> {
    let window_protocol = AnyProtocol::get(c"WKWebExtensionWindow");
    let window = MyBroExtensionWindow::class();
    let delegate = MyBroExtensionControllerDelegate::class();
    vec![
        signature_line(
            "window",
            "tabsForWebExtensionContext:",
            window,
            window_protocol,
            sel!(tabsForWebExtensionContext:),
        ),
        signature_line(
            "window",
            "activeTabForWebExtensionContext:",
            window,
            window_protocol,
            sel!(activeTabForWebExtensionContext:),
        ),
        signature_line(
            "window",
            "windowTypeForWebExtensionContext:",
            window,
            window_protocol,
            sel!(windowTypeForWebExtensionContext:),
        ),
        signature_line(
            "window",
            "windowStateForWebExtensionContext:",
            window,
            window_protocol,
            sel!(windowStateForWebExtensionContext:),
        ),
        signature_line(
            "window",
            "isPrivateForWebExtensionContext:",
            window,
            window_protocol,
            sel!(isPrivateForWebExtensionContext:),
        ),
        signature_line(
            "delegate",
            "webExtensionController:openWindowsForExtensionContext:",
            delegate,
            None,
            sel!(webExtensionController:openWindowsForExtensionContext:),
        ),
        signature_line(
            "delegate",
            "webExtensionController:focusedWindowForExtensionContext:",
            delegate,
            None,
            sel!(webExtensionController:focusedWindowForExtensionContext:),
        ),
    ]
}
