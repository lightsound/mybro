use objc2::{
    DefinedClass, msg_send,
    rc::{Allocated, Retained},
    runtime::{AnyObject, Bool},
};
use objc2_foundation::{NSString, NSURL};

use super::webkit_types::WKContentRuleList;
use super::{BRIDGE, WebState, class, content_blocking, interaction_state, loading::load_url};

impl WebState {
    pub(super) fn apply_all(&mut self) {
        self.apply_content_blocking();
        self.install_user_scripts();
        self.apply_user_agent();
        self.apply_java_script_enabled();
        self.apply_back_forward_gestures();
        self.apply_page_zoom();
        self.load_prop_source();
    }

    /// Attaches or detaches the process-wide compiled rules on this view's
    /// user-content controller. This runs before the initial load in
    /// `apply_all`; later changes, like every content-controller mutation,
    /// affect resource loads of future navigations rather than resources
    /// already loaded in the current document.
    pub(super) fn apply_content_blocking(&mut self) {
        let Some(config) = self.config.clone() else {
            return;
        };
        // Rule-list objects are immutable and identity-stable: pointer
        // equality decides whether a list is already attached.
        let ptr = |list: &Retained<WKContentRuleList>| &**list as *const WKContentRuleList as usize;
        let desired = if self.props.content_blocking {
            content_blocking::lists()
        } else {
            Vec::new()
        };
        // SAFETY: WebKit's documented WKUserContentController rule-list API.
        unsafe {
            let content: Retained<AnyObject> = msg_send![&config, userContentController];
            let stale: Vec<Retained<WKContentRuleList>> = self
                .content_rule_lists_attached
                .iter()
                .filter(|attached| !desired.iter().any(|list| ptr(list) == ptr(attached)))
                .cloned()
                .collect();
            for list in &stale {
                let _: () = msg_send![&content, removeContentRuleList: &**list];
            }
            if !stale.is_empty() {
                self.content_rule_lists_attached
                    .retain(|attached| desired.iter().any(|list| ptr(list) == ptr(attached)));
            }
            for list in desired {
                let present = self
                    .content_rule_lists_attached
                    .iter()
                    .any(|attached| ptr(attached) == ptr(&list));
                if !present {
                    let _: () = msg_send![&content, addContentRuleList: &*list];
                    self.content_rule_lists_attached.push(list);
                }
            }
        }
    }

    pub(super) fn install_user_scripts(&mut self) {
        let Some(web) = &self.web else { return };
        // SAFETY: WebKit's documented API.
        unsafe {
            let config: Retained<AnyObject> = msg_send![web, configuration];
            let content: Retained<AnyObject> = msg_send![&config, userContentController];
            let _: () = msg_send![&content, removeAllUserScripts];
            let add = |source: &str, at_end: bool| {
                let Some(cls) = class(c"WKUserScript") else {
                    return;
                };
                let alloc: Allocated<AnyObject> = msg_send![cls, alloc];
                // WKUserScriptInjectionTime: 0 at document start, 1 at its end.
                let script: Retained<AnyObject> = msg_send![
                    alloc,
                    initWithSource: &*NSString::from_str(source),
                    injectionTime: at_end as isize,
                    forMainFrameOnly: Bool::YES
                ];
                let _: () = msg_send![&content, addUserScript: &*script];
            };
            add(BRIDGE, false);
            if let Some(js) = &self.props.injected_java_script_before {
                add(js, false);
            }
            if let Some(js) = &self.props.injected_java_script {
                add(js, true);
            }
        }
    }

    pub(super) fn apply_user_agent(&mut self) {
        let Some(web) = &self.web else { return };
        let user_agent = self.props.user_agent.as_deref().map(NSString::from_str);
        // SAFETY: WebKit's documented API.
        unsafe {
            let _: () = msg_send![web, setCustomUserAgent: user_agent.as_deref()];
        }
    }

    pub(super) fn apply_java_script_enabled(&mut self) {
        let Some(web) = &self.web else { return };
        if !self.props.java_script_enabled {
            self.evaluations.scripts_disabled();
        }
        // SAFETY: WebKit's documented API.
        unsafe {
            let config: Retained<AnyObject> = msg_send![web, configuration];
            let prefs: Retained<AnyObject> = msg_send![&config, defaultWebpagePreferences];
            let _: () = msg_send![
                &prefs,
                setAllowsContentJavaScript: Bool::new(self.props.java_script_enabled)
            ];
        }
    }

    pub(super) fn apply_back_forward_gestures(&mut self) {
        let Some(web) = &self.web else { return };
        // SAFETY: WebKit's documented API.
        unsafe {
            let _: () = msg_send![
                web,
                setAllowsBackForwardNavigationGestures: Bool::new(self.props.back_forward_gestures)
            ];
        }
    }

    pub(super) fn apply_page_zoom(&mut self) {
        let Some(web) = &self.web else { return };
        // SAFETY: WebKit's documented pageZoom property (macOS 11+), the zoom
        // Safari's command-plus/minus changes. It scales layout rather than
        // the pinch-zoom magnification.
        unsafe {
            let _: () = msg_send![web, setPageZoom: self.props.page_zoom];
        }
    }

    pub(super) fn load_prop_source(&mut self) {
        // The interaction-state key is creation-load correlation, not a
        // repeatable prop: taking it here makes every later html/script/src
        // application an ordinary load even when the host writes the same
        // props again.
        let interaction_key = self.props.interaction_state_key.take();
        if let Some(html) = self.props.html.clone() {
            interaction_state::discard_interaction_state(interaction_key.as_deref());
            self.load_html(&html);
        } else if let Some(src) = self.props.src.clone().filter(|src| !src.is_empty()) {
            self.load_src(&src, interaction_key.as_deref());
        } else {
            interaction_state::discard_interaction_state(interaction_key.as_deref());
        }
    }

    fn load_src(&mut self, src: &str, interaction_key: Option<&str>) {
        let Some(web) = &self.web else { return };
        self.handler.note_url_source_load();
        let restore_key = if interaction_state::interaction_state_restore_allowed(src) {
            interaction_key
        } else {
            interaction_state::discard_interaction_state(interaction_key);
            None
        };
        self.evaluations.navigated();
        self.handler.mark_shell_file_load(src);
        // Restoring goes through exactly the preparation above before the
        // documented interaction-state setter starts WebKit's restore
        // navigation. If no state exists or WebKit cannot produce a current
        // item, control falls through to the ordinary URL load instead of
        // leaving a blank view.
        if let Some(key) = restore_key
            && interaction_state::restore_web_state(web, key)
        {
            return;
        }
        load_url(web, src);
    }

    fn load_html(&mut self, html: &str) {
        let Some(web) = &self.web else { return };
        self.evaluations.navigated();
        self.handler.ivars().vault.note_html_load();
        let base_url = self
            .props
            .base_url
            .as_deref()
            .map(NSString::from_str)
            .and_then(|base| NSURL::URLWithString(&base));
        // SAFETY: WebKit's documented API.
        unsafe {
            let navigation: Option<Retained<AnyObject>> = msg_send![
                web,
                loadHTMLString: &*NSString::from_str(html),
                baseURL: base_url.as_deref()
            ];
            self.handler.note_html_source_load(navigation.as_deref());
        }
    }
}
