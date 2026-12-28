use nsh_core::JsonValue;
use objc2::{DefinedClass as _, msg_send, rc::Retained, runtime::AnyObject};

use super::{
    WebState,
    close_probe::{self, close_probe_token, emit_close_probe},
    input,
    loading::{evaluate_javascript, load_with_headers, start_download},
    navigation_policy::js_string,
    pdf, popup, snapshot,
};

impl WebState {
    pub(super) fn run_command(&mut self, name: &str, args: &JsonValue) {
        if matches!(name, "evaluate" | "cancelEvaluate") {
            self.run_evaluation_command(name, args);
            return;
        }
        if self.run_vault_command(name, args) || self.run_shell_command(name, args) {
            return;
        }
        let Some(web) = self.web.clone() else { return };
        if matches!(name, "reload" | "goBack" | "goForward" | "load") {
            self.evaluations.navigated();
        }
        self.run_view_command(&web, name, args);
    }

    /// The password vault's commands. Answers whether `name` is one.
    fn run_vault_command(&self, name: &str, args: &JsonValue) -> bool {
        if name == "vaultSaveResponse" {
            let id = args.get("id").and_then(JsonValue::as_u64);
            let choice = args.get("choice").and_then(|choice| choice.as_str());
            if let (Some(id), Some(choice)) = (id, choice) {
                if !self.handler.ivars().vault.answer_save_response(id, choice) {
                    log::warn!(
                        "mybro/webview: ignored vaultSaveResponse without a matching prompt"
                    );
                }
            } else {
                log::warn!("mybro/webview: ignored invalid vaultSaveResponse command");
            }
            return true;
        }
        if name == "vaultFill" {
            if let Some(web) = &self.web {
                self.handler.ivars().vault.fill(web);
            }
            return true;
        }
        if name == "vaultFillResponse" {
            let id = args.get("id").and_then(JsonValue::as_u64);
            let choice = args.get("choice").and_then(|choice| choice.as_str());
            if let (Some(id), Some(choice)) = (id, choice) {
                if !self.handler.ivars().vault.answer_fill_response(id, choice) {
                    log::warn!(
                        "mybro/webview: ignored vaultFillResponse without a matching prompt"
                    );
                }
            } else {
                log::warn!("mybro/webview: ignored invalid vaultFillResponse command");
            }
            return true;
        }
        if name == "vaultStatus" {
            self.handler.ivars().vault.status(args);
            return true;
        }
        if name == "vaultReset" {
            self.handler.ivars().vault.reset_origin(args);
            return true;
        }
        false
    }

    /// The commands that work without a live view: popups, downloads,
    /// notifications and per-site settings. Answers whether `name` is one.
    fn run_shell_command(&mut self, name: &str, args: &JsonValue) -> bool {
        if name == "notificationResult" {
            self.handler.ivars().notifications.finish_show(args);
            return true;
        }
        if name == "closePopup" {
            let id = args
                .get("id")
                .and_then(JsonValue::as_u64)
                .and_then(|id| usize::try_from(id).ok());
            if let Some(id) = id {
                if !popup::close(id) {
                    log::warn!("mybro/webview: ignored closePopup for unknown popup {id}");
                }
            } else {
                log::warn!("mybro/webview: ignored invalid closePopup command");
            }
            return true;
        }
        if name == "answerPopupClose" {
            let id = args
                .get("id")
                .and_then(JsonValue::as_u64)
                .and_then(|id| usize::try_from(id).ok());
            if let Some(id) = id {
                let leave = args
                    .get("leave")
                    .and_then(JsonValue::as_bool)
                    .unwrap_or(false);
                if !popup::answer_close(id, leave) {
                    log::warn!(
                        "mybro/webview: ignored answerPopupClose without a confirmation for popup {id}"
                    );
                }
            } else {
                log::warn!("mybro/webview: ignored invalid answerPopupClose command");
            }
            return true;
        }
        if name == "cancelDownload" {
            let id = args.get("id").and_then(|id| id.as_str());
            if let Some(id) = id {
                if !self.downloads.cancel(id) {
                    log::warn!("mybro/webview: ignored cancelDownload for unknown download {id}");
                }
            } else {
                log::warn!("mybro/webview: ignored invalid cancelDownload command");
            }
            return true;
        }
        if name == "setContentBlocking" {
            if let Some(enabled) = args.get("enabled").and_then(JsonValue::as_bool) {
                self.props.content_blocking = enabled;
                self.apply_content_blocking();
            } else {
                log::warn!("mybro/webview: ignored invalid setContentBlocking command");
            }
            return true;
        }
        if name == "allowInsecure" {
            let host = args.get("host").and_then(|host| host.as_str());
            let port = match args.get("port") {
                None => Some(None),
                Some(port) => port
                    .as_u64()
                    .and_then(|port| u16::try_from(port).ok())
                    .filter(|port| *port != 0)
                    .map(Some),
            };
            if let (Some(host), Some(port)) = (host, port) {
                self.handler.allow_insecure(host, port);
            } else {
                log::warn!("mybro/webview: ignored invalid allowInsecure command");
            }
            return true;
        }
        if name == "forgetSitePermissions" {
            if let Some(origin) = args.get("origin").and_then(|origin| origin.as_str()) {
                self.handler.ivars().site_permissions.forget_origin(origin);
            } else {
                log::warn!("mybro/webview: ignored invalid forgetSitePermissions command");
            }
            return true;
        }
        false
    }

    /// The commands addressed to the live view.
    fn run_view_command(&self, web: &Retained<AnyObject>, name: &str, args: &JsonValue) {
        match name {
            "reload" => {
                // SAFETY: WebKit's documented API.
                unsafe {
                    let _: Option<Retained<AnyObject>> = msg_send![web, reload];
                }
            }
            "goBack" => {
                // SAFETY: WebKit's documented API.
                unsafe {
                    let _: Option<Retained<AnyObject>> = msg_send![web, goBack];
                }
            }
            "goForward" => {
                // SAFETY: WebKit's documented API.
                unsafe {
                    let _: Option<Retained<AnyObject>> = msg_send![web, goForward];
                }
            }
            "stopLoading" => {
                // SAFETY: WebKit's documented API.
                unsafe {
                    let _: () = msg_send![web, stopLoading];
                }
            }
            "load" => {
                if let Some(src) = args.get("src").and_then(|src| src.as_str()) {
                    self.handler.note_url_source_load();
                    self.handler.mark_shell_file_load(src);
                    load_with_headers(web, src, args.get("headers"));
                }
            }
            "beginCloseProbe" => {
                if let Some(token) = close_probe_token(args) {
                    self.handler.begin_close_guard(token);
                    let cx = self.cx.clone();
                    close_probe::run_probe(web, move |verdict| {
                        emit_close_probe(&cx, token, verdict);
                    });
                } else {
                    log::warn!("mybro/webview: ignored invalid beginCloseProbe command");
                }
            }
            "endCloseProbe" => {
                if let Some(token) = close_probe_token(args) {
                    self.handler.end_close_guard(token);
                } else {
                    log::warn!("mybro/webview: ignored invalid endCloseProbe command");
                }
            }
            "startDownload" => start_download(web, &self.downloads, args),
            "savePdf" => pdf::save_pdf(web, &self.cx, self.props.download_directory.as_deref()),
            "captureThumbnail" => {
                // Fire-and-forget snapshot of the live view. The incognito
                // refusal is native defense in depth: the thumbnail store
                // must never see a private tab no matter what the shell
                // asked for, and the component knows its birth privacy.
                if self.props.incognito {
                    log::warn!("mybro/webview: ignored captureThumbnail of an incognito webview");
                } else if let Some(tab_id) = args.get("tabId").and_then(|id| id.as_str()) {
                    snapshot::capture_thumbnail(
                        web,
                        tab_id,
                        self.props.download_directory.as_deref(),
                    );
                } else {
                    log::warn!("mybro/webview: ignored invalid captureThumbnail command");
                }
            }
            "injectJavaScript" => {
                if let Some(script) = args.get("script").and_then(|script| script.as_str()) {
                    evaluate_javascript(web, script);
                }
            }
            "postMessage" => {
                if let Some(data) = args.get("data").and_then(|data| data.as_str()) {
                    let script = format!(
                        "window.dispatchEvent(new MessageEvent('message', {{ data: {} }}));",
                        js_string(data)
                    );
                    evaluate_javascript(web, &script);
                }
            }
            "sendInput" => input::send_input(web, args),
            _ => log::warn!("mybro/webview: unknown command `{name}`"),
        }
    }

    fn run_evaluation_command(&self, name: &str, args: &JsonValue) {
        let id = args
            .get("id")
            .and_then(JsonValue::as_u64)
            .and_then(|id| u32::try_from(id).ok());
        let Some(id) = id else { return };
        match name {
            "evaluate" => {
                if let Some(script) = args.get("script").and_then(|script| script.as_str()) {
                    self.evaluations
                        .start(id, script, self.props.java_script_enabled);
                }
            }
            "cancelEvaluate" => self.evaluations.cancel(id),
            _ => {}
        }
    }
}
