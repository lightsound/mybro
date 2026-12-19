//! The magic native channel: the browser-owned end of the shim's
//! `chrome.runtime.connectNative("app.mybro.channel")` port, following
//! Lilo's measured design. WebKit exposes connectNative only when the
//! nativeMessaging permission is granted, so chrome-route contexts receive
//! an internal grant at load; every use is still browser-mediated — the
//! reserved host is answered by this dispatcher, and real native hosts are
//! refused (their mediation is M8). The consent surface is unchanged: the
//! grant adds no capability beyond what the dispatcher itself implements.

use std::cell::RefCell;
use std::collections::HashMap;

use block2::RcBlock;
use objc2::{msg_send, rc::Retained, runtime::AnyObject};
use objc2_foundation::{NSData, NSError, NSJSONSerialization, NSString};

const CHANNEL_HOST: &str = "app.mybro.channel";

/// Spike diagnostics: a file trace independent of the thread-local channel
/// log, so it stays visible no matter which thread a reader lands on. Like
/// the log it exists only in fixture mode: the channel carries extension
/// data that must never be observable in production.
pub(crate) fn trace(event: &str) {
    if !super::test_fixture_configured() {
        return;
    }
    use std::io::Write;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or_default();
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open("/tmp/mybro-channel-trace.log")
    {
        let _ = writeln!(
            file,
            "{stamp:.3} [{:?}] {event}",
            std::thread::current().id()
        );
    }
}

struct ChannelState {
    port: Retained<AnyObject>,
    extension_id: String,
    tag: Option<f64>,
    role: Option<String>,
}

thread_local! {
    static CHANNELS: RefCell<HashMap<usize, ChannelState>> = RefCell::new(HashMap::new());
    static CHANNEL_LOG: RefCell<Vec<serde_json::Value>> = const { RefCell::new(Vec::new()) };
}

/// The harness-visible channel log is measurement infrastructure and exists
/// only in fixture mode: in production the channel carries extension data
/// that must never be observable, so nothing is recorded at all.
fn log_channel(entry: serde_json::Value) {
    if !super::test_fixture_configured() {
        return;
    }
    CHANNEL_LOG.with(|slot| {
        let mut log = slot.borrow_mut();
        if log.len() >= 100 {
            log.remove(0);
        }
        log.push(entry);
    });
}

pub(super) fn channel_log_json() -> serde_json::Value {
    CHANNEL_LOG.with(|slot| serde_json::Value::Array(slot.borrow().clone()))
}

fn json_to_objc(value: &serde_json::Value) -> Option<Retained<AnyObject>> {
    let text = serde_json::to_string(value).ok()?;
    let data = NSData::from_vec(text.into_bytes());
    // Documented NSJSONSerialization parse of JSON this process just
    // serialized; fragments are never produced by serde_json::to_string of a
    // Value, so the default reading options suffice.
    NSJSONSerialization::JSONObjectWithData_options_error(
        &data,
        objc2_foundation::NSJSONReadingOptions(0),
    )
    .ok()
}

fn objc_to_json(object: *mut AnyObject) -> Option<serde_json::Value> {
    if object.is_null() {
        return None;
    }
    // SAFETY: `object` is a live autoreleased message object vended by WebKit
    // for the duration of the handler call. isValidJSONObject gates the
    // serialization contract.
    unsafe {
        let object = &*object;
        if !NSJSONSerialization::isValidJSONObject(object) {
            // A bare string/number message is valid in the native-messaging
            // contract but not a valid top-level JSON object for
            // NSJSONSerialization; wrap it.
            return Some(serde_json::Value::Null);
        }
        let data = NSJSONSerialization::dataWithJSONObject_options_error(
            object,
            objc2_foundation::NSJSONWritingOptions(0),
        )
        .ok()?;
        serde_json::from_slice(&data.to_vec()).ok()
    }
}

fn port_key(port: &AnyObject) -> usize {
    port as *const AnyObject as usize
}

/// Replies on one channel port with the envelope the shim expects: the
/// per-context tag stamp the client drops foreign-collided messages with
/// (WebKit numbers ports per process; Lilo measured the collision).
fn send_on_port(
    port: &AnyObject,
    tag: Option<f64>,
    mut body: serde_json::Map<String, serde_json::Value>,
) {
    if let Some(tag) = tag {
        body.insert(
            "mybroChannel".to_owned(),
            serde_json::Value::Number(
                serde_json::Number::from_f64(tag).unwrap_or_else(|| serde_json::Number::from(0)),
            ),
        );
    }
    let Some(object) = json_to_objc(&serde_json::Value::Object(body)) else {
        return;
    };
    // SAFETY: `port` is a live WKWebExtensionMessagePort and `object` a
    // JSON-serializable object graph, per the documented sendMessage
    // contract. A null completion handler is documented as acceptable.
    trace("send_on_port: sending reply");
    unsafe {
        let _: () = msg_send![port, sendMessage: &*object, completionHandler: std::ptr::null::<AnyObject>()];
    }
    trace("send_on_port: sendMessage returned");
}

fn dispatch_message(key: usize, message: &serde_json::Value) {
    let Some(object) = message.as_object() else {
        return;
    };
    // The handshake carries no id: it names the context's role and tag.
    if object.get("id").is_none() {
        if !(object.get("role").is_some() && object.get("tag").is_some()) {
            log_channel(serde_json::json!({
                "kind": "unrecognized",
                "keys": object.keys().collect::<Vec<_>>(),
            }));
        }
        if let (Some(role), Some(tag)) = (
            object.get("role").and_then(|v| v.as_str()),
            object.get("tag").and_then(|v| v.as_f64()),
        ) {
            let extension_id = CHANNELS.with(|slot| {
                let mut borrowed = slot.borrow_mut();
                if let Some(state) = borrowed.get_mut(&key) {
                    state.role = Some(role.to_owned());
                    state.tag = Some(tag);
                }
                borrowed.get(&key).map(|state| state.extension_id.clone())
            });
            log_channel(serde_json::json!({
                "kind": "handshake",
                "extensionId": extension_id,
                "role": role,
            }));
        }
        return;
    }
    let Some(id) = object.get("id").and_then(|v| v.as_f64()) else {
        return;
    };
    let namespace = object
        .get("namespace")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let method = object.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let params = object
        .get("params")
        .cloned()
        .unwrap_or(serde_json::Value::Null);

    let params_text = serde_json::to_string(&params).unwrap_or_default();
    let extension_id = CHANNELS.with(|slot| {
        slot.borrow()
            .get(&key)
            .map(|state| state.extension_id.clone())
    });
    log_channel(serde_json::json!({
        "kind": "call",
        "extensionId": extension_id,
        "namespace": namespace,
        "method": method,
        "params": if params_text.len() > 8192 { format!("{}…", &params_text[..8192]) } else { params_text },
    }));

    let (result, error) = CHANNELS.with(|slot| {
        let borrowed = slot.borrow();
        let Some(state) = borrowed.get(&key) else {
            return (None, Some("the channel is not registered".to_owned()));
        };
        match (namespace, method) {
            ("mybro", "echo") => (
                Some(serde_json::json!({
                    "echo": params,
                    "extensionId": state.extension_id,
                    "role": state.role,
                    "native": "mybro",
                })),
                None,
            ),
            ("runtime", "getContexts") => (
                Some(super::runtime_survey::contexts_json(&state.extension_id)),
                None,
            ),
            _ => (
                None,
                Some(format!("{namespace}.{method} is not implemented")),
            ),
        }
    });

    CHANNELS.with(|slot| {
        let borrowed = slot.borrow();
        let Some(state) = borrowed.get(&key) else {
            return;
        };
        let mut body = serde_json::Map::new();
        body.insert(
            "reply".to_owned(),
            serde_json::Number::from_f64(id)
                .map(serde_json::Value::Number)
                .unwrap_or(serde_json::Value::Null),
        );
        match (result, error) {
            (Some(result), None) => {
                body.insert("result".to_owned(), result);
            }
            (None, Some(error)) => {
                body.insert("error".to_owned(), serde_json::Value::String(error));
            }
            _ => {
                body.insert(
                    "error".to_owned(),
                    serde_json::Value::String("internal channel error".to_owned()),
                );
            }
        }
        send_on_port(&state.port, state.tag, body);
    });
}

fn handle_port_message(key: usize, message: *mut AnyObject) {
    trace(&format!(
        "handle_port_message key={key} null={}",
        message.is_null()
    ));
    let Some(json) = objc_to_json(message) else {
        trace("handle_port_message: json conversion failed");
        return;
    };
    dispatch_message(key, &json);
}

fn detach_channel(key: usize) {
    CHANNELS.with(|slot| {
        if let Some(state) = slot.borrow_mut().remove(&key) {
            log_channel(serde_json::json!({
                "kind": "disconnect",
                "extensionId": state.extension_id,
                "role": state.role,
            }));
        }
    });
}

/// Attaches the magic channel to `port` or installs the refusal behavior for
/// any other host. Returns whether the port is the channel itself. Every
/// host name reaches here only because chrome-route contexts hold the
/// internal nativeMessaging grant; scoped-route contexts never do, so their
/// connectNative stays absent end to end.
pub(super) fn connect_port(port: &AnyObject, context: &AnyObject) {
    let host: Option<Retained<NSString>> = unsafe {
        // SAFETY: `port` is a live WKWebExtensionMessagePort vended by WebKit
        // for the delegate call; applicationIdentifier is its documented
        // nullable NSString property.
        msg_send![port, applicationIdentifier]
    };
    let host = host.map(|h| h.to_string()).unwrap_or_default();

    trace(&format!("connect_port entered host={host}"));
    log_channel(serde_json::json!({
        "kind": "delegate-connect",
        "host": host,
    }));

    if host != CHANNEL_HOST {
        // A host mybro does not answer: the connection completes but the port
        // disconnects at once, the shape a missing native host has in Chrome
        // (onDisconnect reaches the extension). Real native messaging
        // mediation is M8 and must be consent-gated before it exists.
        // SAFETY: documented disconnect on a live port.
        let _: () = unsafe { msg_send![port, disconnect] };
        return;
    }

    let extension_id: Option<Retained<NSString>> = unsafe {
        // SAFETY: `context` is a live WKWebExtensionContext and
        // uniqueIdentifier its documented NSString property.
        msg_send![context, uniqueIdentifier]
    };
    let extension_id = extension_id
        .map(|id| id.to_string())
        .unwrap_or_else(|| "unknown".to_owned());

    // SAFETY: retaining the port for the lifetime of the channel registration;
    // WebKit vends it autoreleased for the duration of the delegate call.
    let retained_port = unsafe { Retained::retain(port as *const AnyObject as *mut AnyObject) };
    let Some(retained_port) = retained_port else {
        return;
    };
    let key = port_key(port);
    log_channel(serde_json::json!({
        "kind": "connect",
        "extensionId": extension_id,
    }));
    CHANNELS.with(|slot| {
        slot.borrow_mut().insert(
            key,
            ChannelState {
                port: retained_port,
                extension_id,
                tag: None,
                role: None,
            },
        );
    });

    let message_block = RcBlock::new(move |message: *mut AnyObject, _error: *mut AnyObject| {
        handle_port_message(key, message);
    });
    let disconnect_block = RcBlock::new(move |_error: *mut AnyObject| {
        detach_channel(key);
    });
    unsafe {
        // SAFETY: documented copy properties of WKWebExtensionMessagePort on
        // a live port; the blocks match the documented signatures.
        let _: () = msg_send![port, setMessageHandler: &*message_block];
        let _: () = msg_send![port, setDisconnectHandler: &*disconnect_block];
    }
    // The properties are documented copy: the port now owns its references
    // and the Rust-side RcBlocks release normally at scope end.
}

/// One-shot `sendNativeMessage`: no host is mediated yet, so every call is
/// answered with the documented error shape — nil reply, non-nil error. The
/// reply handler contract requires exactly one call.
pub(super) fn send_one_shot(
    _application_identifier: &AnyObject,
    reply: &block2::Block<dyn Fn(*mut AnyObject, *mut AnyObject)>,
) {
    let error = NSError::new(
        1,
        &NSString::from_str("MyBroWebExtensionNativeMessagingUnimplemented"),
    );
    reply.call((
        std::ptr::null_mut(),
        &*error as *const NSError as *mut AnyObject,
    ));
}

#[cfg(test)]
mod tests {
    #[test]
    fn channel_host_is_namespaced_to_mybro() {
        assert_eq!(super::CHANNEL_HOST, "app.mybro.channel");
    }
}
