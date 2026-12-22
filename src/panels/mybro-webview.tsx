// the custom native WKWebView component (`mybro/webview`) and a thin
// WebViewRef-compatible wrapper used by the browser viewport.
import {
  effect,
  nativeComponent,
  type DesktopProps,
  type DesktopWebViewHostProps,
  type NativeComponentRef,
  type ViewProps,
  type WebViewHostProps,
  type WebViewNavigation,
  type WebViewDownload,
  type WebViewRef,
} from "nsh";
import process from "process";
import type { WebNotificationAck, WebNotificationEvent } from "../webnotifications";
import type { SitePermissionSnapshot } from "../sitesettings";

type MyBroWebViewNativeProps = {
  src?: string;
  html?: string;
  baseUrl?: string;
  injectedJavaScript?: string;
  injectedJavaScriptBeforeContentLoaded?: string;
  userAgent?: string;
  javaScriptEnabled?: boolean;
  allowsBackForwardNavigationGestures?: boolean;
  pageZoom?: number;
  downloadDirectory?: string;
  incognito?: boolean;
  contentBlocking?: boolean;
  sitePermissions?: SitePermissionSnapshot;
  browserActive?: boolean;
  browserOrder?: number;
  browserCreationToken?: string;
  // creation-time native registry correlation id for wake/reopen restoration;
  // never the opaque state itself
  interactionStateKey?: string;
};

export type MyBroWebViewOpenInNewTab = {
  url: string;
  modifiers: { command: boolean; shift: boolean; option: boolean; control: boolean };
};

export type MyBroWebViewPopup = { url: string };
// Native popup lifecycle diagnostics. These are intentionally not tab UI
// state; the harness uses them because independent native popup windows are
// otherwise invisible to NSH's window/test APIs.
export type MyBroWebViewPopupWindow = {
  id: number;
  // closeprobe/closeconfirm are the native best-effort close protection
  // phases of a user close; focusrestore reports the committed-close opener
  // key handoff. They exist so the harness can drive and verify the flow.
  phase: "open" | "title" | "close" | "closeprobe" | "closeconfirm" | "focusrestore";
  url?: string;
  count: number;
  title?: string;
  width?: number;
  height?: number;
  key?: boolean;
  appActive?: boolean;
  restoreOpener?: boolean;
  openerCaptured?: boolean;
  openerVisible?: boolean;
  openerKeyBefore?: boolean;
  openerKey?: boolean;
};
export type MyBroWebViewExternalNavigation = { url: string; origin?: string };
export type MyBroWebViewDownload = WebViewDownload;
export type MyBroWebViewPdfSaved = {
  id: string;
  url: string;
  title: string;
  filename: string;
  path: string;
  bytes: number;
};
export type MyBroWebViewPdfSaveFailed = {
  id: string;
  url: string;
  title: string;
  filename: string;
  message: string;
};
export type MyBroWebViewProgress = { progress: number };
// WebKit capture-state ownership of the live page: true means camera or
// microphone capture is in use (active or muted), never merely permitted.
export type MyBroWebViewMediaCapture = { camera: boolean; microphone: boolean };
// The fixed-shape answer of a client-world close probe. Counts are browser
// diagnostics only; no page-controlled string or object ever crosses here.
export type MyBroWebViewCloseProbe = {
  token: number;
  result?: {
    cancel: boolean;
    framesProbed: number;
    inaccessibleFrames: number;
    errors: number;
  };
  error?: "unsupported" | "invalid" | "cancelled" | "native";
};
export type MyBroWebViewNotification = WebNotificationEvent;
export type MyBroWebViewSitePermission = {
  action: "decision";
  origin: string;
  kind: string;
  decision: "allow" | "deny";
};
// Native password-vault events are deliberately metadata-only. `username` is
// bounded page-controlled identity text for confirmation/observability; no
// event or command ever carries a password.
export type MyBroWebViewVaultSavePrompt = {
  id: number;
  origin: string;
  username: string;
  update: boolean;
};
// Fill confirmation is also metadata-only: exact origin plus bounded account
// names. The selected account is answered natively by button/index state; no
// password ever enters this channel.
export type MyBroWebViewVaultFillPrompt = {
  id: number;
  origin: string;
  usernames: string[];
};
export type MyBroWebViewVaultState = {
  action:
    | "status"
    | "saved"
    | "updated"
    | "neverSave"
    | "notNow"
    | "reset"
    | "fillNoMatch"
    | "fillAuthStart"
    | "fillCancelled"
    | "fillFailed"
    | "filled";
  origin: string;
  // Existing item count for `status`; deleted item count for `reset`.
  count?: number;
  neverSave?: boolean;
  pending?: boolean;
  update?: boolean;
  // Machine-readable fill outcome detail for no-match/cancel/failure states.
  reason?: string;
  // Debug-harness evidence that the post-preflight owner-auth success was the
  // documented test double rather than a user-completed system prompt.
  testDouble?: boolean;
};
export type MyBroWebViewVaultError = { code: string; status?: number };
// The native side adds data-store persistence and prewarm adoption diagnostics;
// the real-machine harness uses them as incognito and first-webview proofs.
export type MyBroWebViewNavigation = WebViewNavigation & { dataStorePersistent?: boolean; prewarmAdopted?: boolean };
export type MyBroWebViewInsecureTarget = { host: string; port?: number };
export type MyBroWebViewRef = WebViewRef & {
  // Session-only, per-native-component TLS exception; never persisted.
  allowInsecure: (target: MyBroWebViewInsecureTarget) => void;
  // Exercises the user-close path of a popup (performClose:, the red button's
  // own path, close probe included). The browser shell does not manage popups
  // in v1; this exists for native lifecycle verification.
  closePopup: (id: number) => void;
  // Answers a popup's native close confirmation through its real buttons.
  // Harness-only: production browser chrome never answers for the user.
  answerPopupClose: (id: number, leave: boolean) => void;
  // Starts a WebKit download for an explicit http(s) context-menu URL.
  startDownload: (url: string) => void;
  // Cancels a running WebKit download owned by this web view.
  cancelDownload: (id: string) => void;
  // Saves the currently displayed page as a PDF in the downloads directory.
  savePdf: () => void;
  // Applies the global protection decision in command order before an immediate reload.
  setContentBlocking: (enabled: boolean) => void;
  // Returns the browser shell's host-notification result to the native shim owner.
  acknowledgeWebNotification: (ack: WebNotificationAck) => void;
  // Clears live native session memory after the browser shell forgets a site.
  forgetSitePermissions: (origin: string) => void;
  // Answers the visible native save/update prompt through its real buttons.
  answerVaultSave: (id: number, choice: "accept" | "never" | "notNow") => void;
  // Starts user-invoked fill. There are deliberately no arguments: native
  // WebKit URL state alone chooses the exact origin and item.
  vaultFill: () => void;
  // Answers the visible native fill picker through its real buttons.
  answerVaultFill: (id: number, choice: "fill" | "cancel") => void;
  // Emits an attributes-only exact-origin status event asynchronously.
  vaultStatus: (origin: string) => void;
  // Deletes all exact-origin vault items and forgets that exact origin's
  // non-secret never-save marker. Scoped resets keep tests hermetic without a
  // dangerous unscoped wipe primitive.
  vaultReset: (origin: string) => void;
  // Tells the native browser tab model that the shell has committed to
  // destroying this live document (close, or sleep as extension-visible close).
  // The optional key asks native to capture this view's opaque interaction
  // state first; it is correlation metadata only, never the state bytes.
  browserClose: (options?: { interactionStateKey?: string }) => void;
  // Starts a best-effort close probe: sets the tokened close guard and runs
  // the synthetic beforeunload dispatch in the client content world.
  beginCloseProbe: (token: number) => void;
  // Clears the close guard when the token still matches. Fire-and-forget; a
  // dead native object clears its guard with its own teardown.
  endCloseProbe: (token: number) => void;
  // Fire-and-forget snapshot of the live page into the thumbnail store under
  // the data directory. Never queued behind initialization: a capture that
  // cannot start now has nothing meaningful to record. Incognito components
  // refuse natively, and callers gate on the entity privacy bit before this.
  captureThumbnail: (tabId: string) => void;
};

// Navigation failures carry the NSError identity and failing URL. Component
// availability/process failures keep only the legacy message + code shape.
export type MyBroWebViewError = {
  message: string;
  code?: string;
  domain?: string;
  nsError?: number;
  url?: string;
  provisional?: boolean;
};

type MyBroWebViewNativeEvents = {
  load: WebViewNavigation;
  loadStart: WebViewNavigation;
  error: MyBroWebViewError;
  message: { data: string };
  navigationStateChange: MyBroWebViewNavigation;
  progress: MyBroWebViewProgress;
  mediaCapture: MyBroWebViewMediaCapture;
  evaluate: { id: number; data: string };
  download: MyBroWebViewDownload;
  pdfSaved: MyBroWebViewPdfSaved;
  pdfSaveFailed: MyBroWebViewPdfSaveFailed;
  openInNewTab: MyBroWebViewOpenInNewTab;
  popup: MyBroWebViewPopup;
  popupWindow: MyBroWebViewPopupWindow;
  externalNavigation: MyBroWebViewExternalNavigation;
  webNotification: WebNotificationEvent;
  sitePermission: MyBroWebViewSitePermission;
  closeProbe: MyBroWebViewCloseProbe;
  vaultSavePrompt: MyBroWebViewVaultSavePrompt;
  vaultFillPrompt: MyBroWebViewVaultFillPrompt;
  vaultState: MyBroWebViewVaultState;
  vaultError: MyBroWebViewVaultError;
};

const MyBroWebViewNative = nativeComponent<MyBroWebViewNativeProps, MyBroWebViewNativeEvents>(
  "mybro/webview",
  {
    props: [
      "src",
      "html",
      "baseUrl",
      "injectedJavaScript",
      "injectedJavaScriptBeforeContentLoaded",
      "userAgent",
      "javaScriptEnabled",
      "allowsBackForwardNavigationGestures",
      "pageZoom",
      "downloadDirectory",
      "incognito",
      "contentBlocking",
      "sitePermissions",
      "browserActive",
      "browserOrder",
      "browserCreationToken",
      "interactionStateKey",
    ],
    events: [
      "load",
      "loadStart",
      "error",
      "message",
      "navigationStateChange",
      "progress",
      "mediaCapture",
      "evaluate",
      "download",
      "pdfSaved",
      "pdfSaveFailed",
      "openInNewTab",
      "popup",
      "popupWindow",
      "externalNavigation",
      "webNotification",
      "sitePermission",
      "closeProbe",
      "vaultSavePrompt",
      "vaultFillPrompt",
      "vaultState",
      "vaultError",
    ],
  },
);

export type MyBroWebViewProps = Omit<ViewProps, "ref" | "desktop" | "children" | "ios"> &
  Pick<
    WebViewHostProps,
    | "src"
    | "html"
    | "baseUrl"
    | "injectedJavaScript"
    | "injectedJavaScriptBeforeContentLoaded"
    | "userAgent"
    | "javaScriptEnabled"
    | "onLoadStart"
    | "onLoad"
    | "onMessage"
    | "onDownload"
  > & {
    ref?: MyBroWebViewRef | ((node: MyBroWebViewRef | null) => void);
    incognito?: boolean;
    contentBlocking?: boolean;
    sitePermissions?: SitePermissionSnapshot;
    // browser-shell metadata for the extension tab model: the active tab of
    // the single logical browser window and the tab's ordering key within it.
    // they do not affect rendering or ordinary webview behavior.
    browserActive?: boolean;
    browserOrder?: number;
    // one-time correlation token of the extension `tabs.create` request this
    // webview was created for; consumed natively when the tab first registers.
    browserCreationToken?: string;
    // one-time correlation id of the native wake/reopen interaction state;
    // consumed by the initial source load, never session data itself.
    interactionStateKey?: string;
    onNavigationStateChange?: (e: MyBroWebViewNavigation) => void;
    onError?: (e: MyBroWebViewError) => void;
    allowsBackForwardNavigationGestures?: boolean;
    pageZoom?: number;
    onOpenInNewTab?: (e: MyBroWebViewOpenInNewTab) => void;
    onPopup?: (e: MyBroWebViewPopup) => void;
    onPopupWindow?: (e: MyBroWebViewPopupWindow) => void;
    onExternalNavigation?: (e: MyBroWebViewExternalNavigation) => void;
    onProgress?: (e: MyBroWebViewProgress) => void;
    onMediaCapture?: (e: MyBroWebViewMediaCapture) => void;
    onPdfSaved?: (e: MyBroWebViewPdfSaved) => void;
    onPdfSaveFailed?: (e: MyBroWebViewPdfSaveFailed) => void;
    onWebNotification?: (e: MyBroWebViewNotification) => void;
    onSitePermission?: (e: MyBroWebViewSitePermission) => void;
    onCloseProbe?: (e: MyBroWebViewCloseProbe) => void;
    onVaultSavePrompt?: (e: MyBroWebViewVaultSavePrompt) => void;
    onVaultFillPrompt?: (e: MyBroWebViewVaultFillPrompt) => void;
    onVaultState?: (e: MyBroWebViewVaultState) => void;
    onVaultError?: (e: MyBroWebViewVaultError) => void;
    desktop?: DesktopProps & DesktopWebViewHostProps;
  };

type Evaluation = {
  resolve: (value: { value: null | boolean | number | string | unknown[] | { [key: string]: unknown } }) => void;
  reject: (error: Error) => void;
  timer: any;
};

function evaluationError(code: string, message: string): Error {
  const error = new Error(message) as Error & { code?: string };
  error.code = code;
  return error;
}

// the custom command channel bypasses the core webview's validation, so the
// wrapper keeps the load() contract here
function validateHeaders(headers: Record<string, string>) {
  const token = /^[!#$%&'*+.^_`|~0-9a-zA-Z-]+$/;
  for (const [name, value] of Object.entries(headers)) {
    if (!token.test(name)) throw new TypeError(`invalid HTTP header name: ${name}`);
    if (/[\r\n]/.test(value)) throw new TypeError(`invalid HTTP header value for ${name}`);
  }
}

// evaluation results are page-controlled JSON: keep the core's nesting bound
function boundedJson(value: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (Array.isArray(value)) return value.every((item) => boundedJson(item, depth + 1));
  if (value && typeof value === "object") return Object.values(value).every((item) => boundedJson(item, depth + 1));
  return true;
}

// one wrapper instance owns one native ref and its evaluation callbacks. the
// public ref forwards the view methods and implements the webview commands in
// terms of nativeComponent's command channel.
export function MyBroWebView(props: MyBroWebViewProps) {
  let native: NativeComponentRef | null = null;
  let evaluationId = 1;
  const evaluations = new Map<number, Evaluation>();
  const userRef = props.ref;

  const command = (name: string, args?: unknown) => {
    if (!native) return;
    native.command(name, args);
  };

  const settleEvaluations = (error: (id: number) => Error) => {
    const pending = [...evaluations.entries()];
    evaluations.clear();
    for (const [id, evaluation] of pending) {
      clearTimeout(evaluation.timer);
      evaluation.reject(error(id));
    }
  };

  const api: MyBroWebViewRef = {
    focus: () => native?.focus(),
    blur: () => native?.blur(),
    clearSelection: () => native?.clearSelection(),
    selectAll: () => native?.selectAll(),
    measure: () => (native ? native.measure() : Promise.resolve(null)),
    reveal: (options) => native?.reveal(options),
    animateLayout: (transition) => native?.animateLayout(transition),
    reload: () => command("reload"),
    goBack: () => command("goBack"),
    goForward: () => command("goForward"),
    stopLoading: () => command("stopLoading"),
    allowInsecure: (target) => command("allowInsecure", target),
    closePopup: (id) => command("closePopup", { id }),
    answerPopupClose: (id, leave) => command("answerPopupClose", { id, leave }),
    startDownload: (url) => command("startDownload", { url }),
    cancelDownload: (id) => command("cancelDownload", { id }),
    savePdf: () => command("savePdf"),
    setContentBlocking: (enabled) => command("setContentBlocking", { enabled }),
    acknowledgeWebNotification: (ack) => command("notificationResult", ack),
    forgetSitePermissions: (origin) => command("forgetSitePermissions", { origin }),
    answerVaultSave: (id, choice) => command("vaultSaveResponse", { id, choice }),
    vaultFill: () => command("vaultFill"),
    answerVaultFill: (id, choice) => command("vaultFillResponse", { id, choice }),
    vaultStatus: (origin) => command("vaultStatus", { origin }),
    vaultReset: (origin) => command("vaultReset", { origin }),
    beginCloseProbe: (token) => command("beginCloseProbe", { token }),
    endCloseProbe: (token) => command("endCloseProbe", { token }),
    captureThumbnail: (tabId) => command("captureThumbnail", { tabId }),
    browserClose: (options) => command("browserClose", options),
    injectJavaScript: (script) => command("injectJavaScript", { script }),
    evaluate: (script, options) => {
      if (!native) {
        return Promise.reject(evaluationError("ERR_NSH_WEBVIEW_ABORTED", "the web view went away"));
      }
      const id = evaluationId++;
      return new Promise((resolve, reject) => {
        const timeout = options?.timeout ?? 30_000;
        const timer = setTimeout(() => {
          evaluations.delete(id);
          command("cancelEvaluate", { id });
          reject(evaluationError("ETIMEDOUT", "WebView evaluation timed out"));
        }, timeout);
        evaluations.set(id, { resolve, reject, timer });
        try {
          command("evaluate", { id, script });
        } catch (error) {
          evaluations.delete(id);
          clearTimeout(timer);
          reject(error instanceof Error ? error : evaluationError("ERR_NSH_WEBVIEW_SCRIPT", String(error)));
        }
      });
    },
    postMessage: (data) => command("postMessage", { data }),
    sendInput: (input) => command("sendInput", input),
    load: (options) => {
      if (options.headers) validateHeaders(options.headers);
      command("load", options);
    },
  };

  // the parsed reply's outcome: ok with a bounded value resolves, a
  // structured error rejects with its code, anything else — missing status or
  // an unbounded value — is the same invalid-result error malformed json is
  const evaluationOutcomeOf = (reply: any): { value: any } | { error: Error } => {
    if (reply?.status === "ok" && "value" in reply && boundedJson(reply.value)) {
      return { value: reply.value };
    }
    if (reply?.status === "error") {
      return { error: evaluationError(reply.code || "ERR_NSH_WEBVIEW_SCRIPT", reply.message || "WebView evaluation failed") };
    }
    return { error: evaluationError("ERR_NSH_WEBVIEW_SCRIPT", "the WebView returned an invalid result") };
  };

  const evaluationReply = (e: { id: number; data: string }) => {
    const pending = evaluations.get(e.id);
    if (!pending) return;
    evaluations.delete(e.id);
    clearTimeout(pending.timer);
    try {
      const outcome = evaluationOutcomeOf(JSON.parse(e.data));
      if ("error" in outcome) pending.reject(outcome.error);
      else pending.resolve({ value: outcome.value });
    } catch {
      pending.reject(evaluationError("ERR_NSH_WEBVIEW_SCRIPT", "the WebView returned an invalid result"));
    }
  };

  effect(() => () => {
    settleEvaluations(() => evaluationError("ERR_NSH_WEBVIEW_ABORTED", "the web view went away"));
  });

  const desktopGestures = props.desktop?.allowsBackForwardNavigationGestures;
  return (
    <MyBroWebViewNative
      {...props}
      allowsBackForwardNavigationGestures={props.allowsBackForwardNavigationGestures ?? desktopGestures}
      downloadDirectory={process.dataDir ?? undefined}
      ref={(r: NativeComponentRef | null) => {
        native = r;
        if (!r) {
          settleEvaluations(() => evaluationError("ERR_NSH_WEBVIEW_ABORTED", "the web view went away"));
        }
        if (typeof userRef === "function") userRef(r ? api : null);
      }}
      onEvaluate={evaluationReply}
    />
  );
}
