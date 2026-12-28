// Real-macOS harness for the custom MyBroWebView component. The
// app drives itself through the component API and renders one machine-readable
// result line for the test runner.
import { mount, signal, Text, View, Image, Storage, type WebViewNavigation } from "nsh";
import { Window } from "nsh/desktop";
import { Input } from "nsh/base";
import fs from "fs/promises";
import process from "process";
import { InteractionStates, Thumbnails } from "mybro-native";
import { MyBroWebView, type MyBroWebViewDownload, type MyBroWebViewError, type MyBroWebViewExternalNavigation, type MyBroWebViewNavigation, type MyBroWebViewOpenInNewTab, type MyBroWebViewPdfSaved, type MyBroWebViewPdfSaveFailed, type MyBroWebViewPopup, type MyBroWebViewPopupWindow, type MyBroWebViewProgress, type MyBroWebViewRef, type MyBroWebViewSitePermission } from "./src/panels/mybro-webview";
import { GEOLOCATION_SCRIPT } from "./src/geolocation";
import { NOTIFICATION_SCRIPT } from "./src/notificationshim";
import { VAULT_CAPTURE_SCRIPT } from "./src/vaultcapture";
import { handleWebNotification, webNotificationDiagnostics, type WebNotificationAck } from "./src/webnotifications";
import { parsePageMessage } from "./src/injectedscript";
import { NAV_BRIDGE_SCRIPT, externalOpenPrompts, handleWebNavMessage, openNavUrl, requestExternalOpen, resetExternalOpenStateForTests, type ExternalOpenDeps, type ExternalOpenPrompt } from "./src/webnav";
import { tabs, tabLoadErrors, spaces, panelKey, setTabLoadError, clearTabLoadError, consumeTabLoadErrorNonce } from "./src/store";
import { errorPageDecision, errorPageHtml, proceedInsecureErrorPageLoad, retryErrorPageLoad } from "./src/errorpage";
import { SITE_SETTINGS_KEY, forgetSiteSettings, handleSitePermissionEvent, loadSiteSettings, rememberSitePermission, rememberSiteZoom, sitePermissionSnapshot, siteSettings } from "./src/sitesettings";
import { webRefs } from "./src/webrefs";
import { ensureMainBrowserWindow } from "./src/windows";
import { handleCloseProbeResult, handleQuitRequest, invalidateCloseProbe, requestWindowClose, resetCloseFlowStateForTests, setCloseFlowHooksForTests } from "./src/closeflow";
import { updateContentBlockingRules, type UpdateOutcome } from "./src/contentblocking-update";
import type { MyBroWebViewVaultError, MyBroWebViewVaultFillPrompt, MyBroWebViewVaultSavePrompt, MyBroWebViewVaultState } from "./src/panels/mybro-webview";
import type { ReadLayout } from "./test-persistence-seed";

// These URLs are never answered: popup and target=_blank are cancelled by the
// native delegate before any network request. Inline HTML keeps the harness
// self-contained, and the download below is a blob made by the page itself.
const BASE = "https://example.com/";
const TARGET_URL = `${BASE}target`;
const MIDDLE_URL = `${BASE}middle`;
const MAILTO_URL = "mailto:integration@example.com";
const FAIL_URL = "http://127.0.0.1:65534/";
const TLS_URL = "https://127.0.0.1:18443/";
const FILE_URL = "file:///tmp/mybro-webview-file-test.html";
const NOTIFICATION_URL = "http://127.0.0.1:18080/notification";
const INSECURE_NOTIFICATION_URL = "http://localhost.:18080/notification";
const DENIED_NOTIFICATION_URL = "http://deny.localhost:18080/notification";
const PRIVATE_NOTIFICATION_URL = "http://private.localhost:18080/notification";
const PRIVATE_NOTIFICATION_ORIGIN = "http://private.localhost:18080";
const ZOOM_ORIGIN = "http://zoomprobe.localhost:18080";
const zoomProbeUrl = (mode: string) => `${ZOOM_ORIGIN}/probe?mode=${mode}`;
const SPA_URL = `${BASE}spa?x=1#frag`;
const SOURCE_TAB_ID = "integration-source";
const contentProbeUrl = (mode: string, host = "127.0.0.1") => `http://${host}:18080/probe?mode=${mode}`;
const THUMB_URL = "http://127.0.0.1:18080/thumb";
const VAULT_TLS_ORIGIN = "https://127.0.0.1:18443";
const VAULT_TLS_URL = `${VAULT_TLS_ORIGIN}/vault-login`;
const VAULT_TLS_HANGING_URL = `${VAULT_TLS_ORIGIN}/vault-hanging`;
const VAULT_HTTP_ORIGIN = "http://vault.localhost:18080";
const VAULT_HTTP_URL = `${VAULT_HTTP_ORIGIN}/vault-login`;
const VAULT_HEURISTIC_URL = `${VAULT_HTTP_ORIGIN}/vault-heuristic`;
const VAULT_IFRAME_URL = `${VAULT_HTTP_ORIGIN}/vault-iframe`;
const VAULT_IFRAME_ORIGIN = "http://iframe.localhost:18080";
const VAULT_NEVER_ORIGIN = "http://never-vault.localhost:18080";
const VAULT_NEVER_URL = `${VAULT_NEVER_ORIGIN}/vault-login`;
const VAULT_PRIVATE_ORIGIN = "http://private-vault.localhost:18080";
const VAULT_PRIVATE_URL = `${VAULT_PRIVATE_ORIGIN}/vault-login`;
const VAULT_INSECURE_BASE = "http://insecure-vault-fixture.invalid/";
const VAULT_USER = "mybro-fixture-user-do-not-use";
const VAULT_SECOND_USER = "mybro-fixture-second-user-do-not-use";
const VAULT_HEURISTIC_USER = "mybro-fixture-heuristic-user-do-not-use";
const VAULT_NEVER_USER = "mybro-fixture-never-user-do-not-use";
const VAULT_FORGED_USER = "mybro-fixture-forged-user-do-not-use";
const VAULT_PRIVATE_USER = "mybro-fixture-private-user-do-not-use";
const VAULT_PASSWORD_ONE = "MYBRO-FIXTURE-NOT-A-REAL-PASSWORD-1";
const VAULT_PASSWORD_TWO = "MYBRO-FIXTURE-NOT-A-REAL-PASSWORD-2";
const VAULT_SECOND_PASSWORD = "MYBRO-FIXTURE-SECOND-NOT-A-REAL-PASSWORD";
const VAULT_HEURISTIC_PASSWORD = "MYBRO-FIXTURE-HEURISTIC-NOT-A-REAL-PASSWORD";
const VAULT_NEVER_PASSWORD = "MYBRO-FIXTURE-NEVER-NOT-A-REAL-PASSWORD";
const VAULT_FORGED_PASSWORD = "MYBRO-FIXTURE-FORGED-NOT-A-REAL-PASSWORD";
const VAULT_PRIVATE_PASSWORD = "MYBRO-FIXTURE-PRIVATE-NOT-A-REAL-PASSWORD";
const VAULT_IFRAME_PASSWORD = "MYBRO-FIXTURE-IFRAME-NOT-A-REAL-PASSWORD";
const VAULT_FIXTURE_SECRETS = [
  VAULT_PASSWORD_ONE,
  VAULT_PASSWORD_TWO,
  VAULT_SECOND_PASSWORD,
  VAULT_HEURISTIC_PASSWORD,
  VAULT_NEVER_PASSWORD,
  VAULT_FORGED_PASSWORD,
  VAULT_PRIVATE_PASSWORD,
  VAULT_IFRAME_PASSWORD,
];
const VAULT_ORIGINS = [
  VAULT_TLS_ORIGIN,
  VAULT_HTTP_ORIGIN,
  VAULT_IFRAME_ORIGIN,
  VAULT_NEVER_ORIGIN,
  VAULT_PRIVATE_ORIGIN,
];

const status = signal("boot");
const details = signal("");
const html = signal(inputHtml());
const errorHtmlOverride = signal<string | undefined>(undefined);
// The early fixture legs drive declarative html documents. The error-page
// legs switch that base document prop off so clearing an error override truly
// removes the html prop exactly as production does; otherwise the fixture's
// fallback html would race the explicit retry/proceed navigation back to the
// base document.
const fixtureHtmlEnabled = signal(true);
const zoom = signal(1);
const webviewsVisible = signal(false);
const blockingProbeVisible = signal(true);
const privateProbeVisible = signal(true);
const zoomPersistenceVisible = signal(false);
const zoomSecondVisible = signal(false);
const zoomFirstLevel = signal(1);
const permissionProbeVisible = signal(false);
const privatePermissionProbeVisible = signal(false);
const vaultPrivateVisible = signal(false);
const vaultInsecureVisible = signal(false);
const pdfProbePath = signal("");
const pdfVerification = signal("");
const pdfStage = signal("");

// The harness performs the same user-initiated update the palette action
// runs — fetch, conversion, WebKit compilation and activation through the
// production pipeline — against the localhost fixture list, then mounts the
// first webview only when it settled. The first probe therefore proves that
// a downloaded ruleset is already in effect at the first navigation of the
// first (prewarm-adopted) webview. The cache lives in the runner's own data
// directory exactly as in production; conversion and compilation re-run
// every time because the update itself always does.
const harnessUpdate: Promise<UpdateOutcome> = updateContentBlockingRules({
  sourceUrl: "http://127.0.0.1:18080/easyprivacy-test.txt",
});
let harnessUpdateOutcome: UpdateOutcome | null = null;
harnessUpdate.then((outcome) => {
  harnessUpdateOutcome = outcome;
  // Keep the prewarm chain a part of the proof even when compilation is
  // instant: mounting never happens before a beat after warm-up started.
  setTimeout(() => webviewsVisible.set(true), 200);
});
setTimeout(() => {
  // A hung update must not hang the harness; probes then fail explicitly on
  // the missing outcome instead of never running.
  if (!harnessUpdateOutcome) webviewsVisible.set(true);
}, 10000);

let web: MyBroWebViewRef | null = null;
let firstBlockingWeb: MyBroWebViewRef | null = null;
let privateWeb: MyBroWebViewRef | null = null;
let zoomFirstWeb: MyBroWebViewRef | null = null;
let zoomSecondWeb: MyBroWebViewRef | null = null;
let permissionProbeWeb: MyBroWebViewRef | null = null;
let privatePermissionWeb: MyBroWebViewRef | null = null;
let vaultPrivateWeb: MyBroWebViewRef | null = null;
let vaultInsecureWeb: MyBroWebViewRef | null = null;
let permissionProbeLoads = 0;
let privatePermissionProbeLoads = 0;
let vaultPrivateProbeLoads = 0;
let vaultInsecureProbeLoads = 0;
let zoomFirstProbeLoads = 0;
let zoomSecondProbeLoads = 0;
let started = false;
let loads = 0;
const notes: string[] = [];
const popups: MyBroWebViewPopup[] = [];
const popupWindows: MyBroWebViewPopupWindow[] = [];
const bridgeMessages: string[] = [];
const newTabs: MyBroWebViewOpenInNewTab[] = [];
const downloads: MyBroWebViewDownload[] = [];
const pdfSavedEvents: MyBroWebViewPdfSaved[] = [];
const pdfFailedEvents: MyBroWebViewPdfSaveFailed[] = [];
const externalNavigations: MyBroWebViewExternalNavigation[] = [];
const externalOpened: string[] = [];
const errors: MyBroWebViewError[] = [];
const navStates: MyBroWebViewNavigation[] = [];
const privateNavStates: MyBroWebViewNavigation[] = [];
const sitePermissionEvents: MyBroWebViewSitePermission[] = [];
const vaultPrompts: MyBroWebViewVaultSavePrompt[] = [];
const vaultFillPrompts: MyBroWebViewVaultFillPrompt[] = [];
const vaultStates: MyBroWebViewVaultState[] = [];
const vaultErrors: MyBroWebViewVaultError[] = [];
const privateSitePermissionEvents: MyBroWebViewSitePermission[] = [];
const firstBlockingNavStates: MyBroWebViewNavigation[] = [];
const loadStartStates: WebViewNavigation[] = [];
const progressEvents: MyBroWebViewProgress[] = [];
const insecureCommands: Array<{ host: string; port?: number }> = [];
const externalConfirmed: string[] = [];
const externalDecisionQueue: Array<boolean | "hold"> = [];
const heldExternalConfirmations: Array<{ prompt: ExternalOpenPrompt; resolve: (open: boolean) => void }> = [];
let retryHooks = 0;
let proceedHooks = 0;
let loadStarts = 0;
let errorStateClears = 0;
let errorOverrideClears = 0;
let errorPageLoadPending = false;
let simulateHostNotificationPosting = false;
let rateLiveHostIds: string[] = [];

// ---- Interaction-state capture/restore probe ----
// This probe drives the same public component surface the browser shell uses:
// browserClose carries only the correlation key, a fresh creation carries that
// key once as a prop, and WebKit's opaque session bytes never enter JavaScript.
// Assertions use observable page/navigation truth (URL, back/forward, scroll,
// fixture-server request count); no test here inspects the archived bytes.
const interactionSourceVisible = signal(false);
const interactionRestoredVisible = signal(false);
const interactionReuseVisible = signal(false);
const interactionCorruptVisible = signal(false);
const interactionIncognitoSourceVisible = signal(false);
const interactionIncognitoRestoredVisible = signal(false);
const interactionHtmlSourceVisible = signal(false);
const interactionHtmlRestoredVisible = signal(false);
const interactionFileSourceVisible = signal(false);
const interactionFileRestoredVisible = signal(false);
const interactionUrls: Record<string, string> = {};
const INTERACTION_HTML = "<!doctype html><html><body>interaction html source fixture</body></html>";
let interactionWeb: MyBroWebViewRef | null = null;
const interactionNavStates: Array<{ testID: string; url: string; loading: boolean; canGoBack: boolean; canGoForward: boolean }> = [];
const interactionLoadStarts: Array<{ testID: string; url: string }> = [];
const interactionLoads: string[] = [];
const interactionErrors: string[] = [];

function interactionUrl(token: string, page: number): string {
  return `http://127.0.0.1:18080/interaction?page=${page}&itoken=${token}`;
}

// ---- Blank-after-background-load probe (compositor-truth measurement) ----
// The user report behind this probe: a tab whose load finishes while its
// panel is display:none-hidden can show a blank viewport after being
// foregrounded, until a relayout. The harness reproduces the exact native
// shape — the probe webview sits in a wrapper whose tailwind `hidden` class
// toggles display:none, so hiding zero-frames and setHidden:YESs the same
// host view production panels do — and measures the outcome with the window
// server's own composite (screenshot), never a takeSnapshot proxy. Nothing
// here asserts the product outcome: the screenshots are classified offline
// by the wrapper's analyzer, and both rendered and blank are measurement
// evidence. What the harness does assert is the probe's own plumbing (acks,
// load completion), because a broken probe must be loud.
const BLANK_PROBE_URL = (cycle: string) => `http://127.0.0.1:18080/blankprobe?ms=1600&cycle=${cycle}`;
const blankProbeMounted = signal(false);
const blankHidden = signal(false);
const blankStage = signal("");
const blankAcks: string[] = [];
const blankEvidence: string[] = [];
const blankNavEvents: Array<{ cycle: string; kind: string; at: number; url: string }> = [];
let blankWeb: MyBroWebViewRef | null = null;
let blankLoads = 0;
let blankCycleName = "";

function confirmExternalForHarness(prompt: ExternalOpenPrompt): Promise<boolean> {
  externalConfirmed.push(`${prompt.scheme}:${prompt.url}:${prompt.origin}`);
  const decision = externalDecisionQueue.shift();
  if (decision === "hold") {
    return new Promise<boolean>((resolve) => {
      heldExternalConfirmations.push({ prompt, resolve });
    });
  }
  return Promise.resolve(decision !== false);
}

// The harness uses the production funnel and pending-state inspection API,
// with only the final OS opener and dialog answer injected. That keeps the
// real machine from launching a mailer while proving the funnel's ordering.
const harnessExternalOpenDeps: ExternalOpenDeps = {
  opener: async (url) => {
    externalOpened.push(url);
  },
  confirm: confirmExternalForHarness,
};

// The first notification acknowledgement is the real NSH host result. Later
// shim-interaction probes set the simulation flag so native show/close/tag
// behavior can be tested even though the unsigned development host reports
// notifications unavailable; those rewritten acknowledgements are harness
// input only and never claim that macOS posted a banner.
function acknowledgeWebNotificationForHarness(ack: WebNotificationAck) {
  const forwarded = simulateHostNotificationPosting && !ack.shown
    ? { ...ack, shown: true, outcome: `${ack.outcome}-simulated` }
    : ack;
  web?.acknowledgeWebNotification(forwarded);
}

// The harness wires the production component handshake exactly like the
// browser viewport: trusted native decisions enter the TypeScript store and
// the sanitized snapshot is the only read path back into native components.
function recordSitePermission(event: MyBroWebViewSitePermission) {
  sitePermissionEvents.push({ ...event });
  handleSitePermissionEvent(event, false);
}

function recordPrivateSitePermission(event: MyBroWebViewSitePermission) {
  privateSitePermissionEvents.push({ ...event });
}

function resetExternalOpenHarness() {
  for (const held of heldExternalConfirmations.splice(0)) held.resolve(false);
  resetExternalOpenStateForTests();
  externalNavigations.length = 0;
  externalOpened.length = 0;
  externalConfirmed.length = 0;
  externalDecisionQueue.length = 0;
}

function holdNextExternalConfirmation() {
  resetExternalOpenHarness();
  externalDecisionQueue.push("hold");
}

function heldExternalConfirmation(url: string) {
  return heldExternalConfirmations.find((held) => held.prompt.url === url);
}

function inputHtml(): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;width:100%;height:100%;overflow:hidden;background:white}
    #clickme{position:absolute;left:20px;top:20px;width:120px;height:40px}
    #field{position:absolute;left:20px;top:82px;width:190px;height:30px}
  </style></head><body>
    <button id="clickme">click</button><input id="field">
    <script>
      window.result = { clicks: 0, clickTrusted: false, keys: [], allKeysTrusted: true, inputEvents: 0, inputTrusted: true, value: '' };
      document.getElementById('clickme').addEventListener('click', function(e) {
        window.result.clicks += 1;
        window.result.clickTrusted = e.isTrusted;
      });
      var field = document.getElementById('field');
      field.addEventListener('keydown', function(e) {
        window.result.keys.push(e.key);
        if (!e.isTrusted) window.result.allKeysTrusted = false;
      });
      field.addEventListener('input', function(e) {
        window.result.inputEvents += 1;
        if (!e.isTrusted) window.result.inputTrusted = false;
        window.result.value = field.value;
      });
    </script>
  </body></html>`;
}

function popupHtml(): string {
  return `<!doctype html><html><body><script>
    // Blob popups are local and offline-safe while still exercising a real
    // navigation. Popups have no intentional nsh bridge (an inherited facade
    // may exist, but the native owner check drops its messages), so the page
    // encodes opener/bridge proof in document.title; native KVO copies that
    // into the popup window title and emits popupWindow.
    window.popupProbe = { calls: [] };
    window.openTestPopup = function(label, autoClose) {
      const labelText = String(label);
      let innerUrl = '';
      if (labelText === 'nested-blank') {
        const innerSource = '<!doctype html><html><body>inner<scr' + 'ipt>' +
          'document.title = "MYBRO nested-inner opener=" + (window.opener ? "yes" : "no");' +
          '</scr' + 'ipt></body></html>';
        innerUrl = URL.createObjectURL(new Blob([innerSource], { type: 'text/html' }));
      }
      let popupSource = '<!doctype html><html><head><meta charset="utf-8"><title>popup boot</title></head><body>popup<scr' + 'ipt>' +
        'var openerYes = !!window.opener;' +
        'var bridgeYes = !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.nsh);' +
        'var nshYes = !!window.nsh;' +
        'var storageYes = false; try { storageYes = window.localStorage.getItem("mybro-popup-storage") === "yes"; } catch (e) {}' +
        'document.title = "MYBRO " + ' + JSON.stringify(labelText) + ' + " opener=" + (openerYes ? "yes" : "no") + " bridge=" + (bridgeYes ? "yes" : "no") + " nsh=" + (nshYes ? "yes" : "no") + " storage=" + (storageYes ? "yes" : "no");' +
        'if (window.nsh) window.nsh.postMessage("mybro-popup-bridge-probe");';
      if (innerUrl) {
        // With javaScriptCanOpenWindowsAutomatically=false the popup's own
        // synthetic click on this anchor is popup-blocked before the native
        // policy delegate can rewrite it (measured), so the anchor is only
        // created here; the harness drives the click from the opener, where
        // an evaluation task carries the activation the navigation needs.
        popupSource += 'var innerAnchor=document.createElement("a"); innerAnchor.id="inner-link"; innerAnchor.target="_blank"; innerAnchor.href=' + JSON.stringify(innerUrl) + '; innerAnchor.textContent="inner"; document.body.appendChild(innerAnchor);';
      }
      if (autoClose) popupSource += 'setTimeout(function(){ window.close(); }, 180);';
      popupSource += '</scr' + 'ipt></body></html>';
      const url = URL.createObjectURL(new Blob([popupSource], { type: 'text/html' }));
      try { window.localStorage.setItem('mybro-popup-storage', 'yes'); } catch (e) {}
      const child = window.open(url, '_blank', 'width=420,height=360,left=80,top=90');
      window.popupProbeLastChild = child;
      const result = { opened: !!child, url, innerUrl, label: labelText, autoClose: !!autoClose };
      window.popupProbe.calls.push(result);
      return result;
    };
    // Close-protection popups. A heartbeat in document.title is the only
    // output channel popups have (no evaluate bridge), so every fixture
    // reports aliveness and handler execution through it: the native KVO
    // copies titles into popupWindow events.
    window.openClosePopup = function(label, kind) {
      const labelText = String(label);
      const kindText = String(kind);
      let handler = '';
      if (kindText === 'preventdefault') {
        handler = 'window.addEventListener("beforeunload",function(e){e.preventDefault();flag("pd");});';
      } else if (kindText === 'returnvalue') {
        handler = 'window.addEventListener("beforeunload",function(e){e.returnValue="x";flag("rv");});';
      } else if (kindText === 'attrstring') {
        handler = 'window.onbeforeunload=function(e){flag("attr");return "x";};';
      } else if (kindText === 'frame') {
        // the srcdoc html is base64 because nested quote escaping through three
        // document generations is unverifiable; atob decodes it inside the popup
        handler = 'var f=document.createElement("iframe");' +
          'f.srcdoc=atob("PHNjcmlwdD53aW5kb3cuYWRkRXZlbnRMaXN0ZW5lcignYmVmb3JldW5sb2FkJyxmdW5jdGlvbihlKXtlLnByZXZlbnREZWZhdWx0KCk7aWYocGFyZW50LmZsYWcpcGFyZW50LmZsYWcoJ2ZyYW1lY2FuY2VsJyk7fSk7aWYocGFyZW50LmZsYWcpcGFyZW50LmZsYWcoJ2ZyYW1lcmVhZHknKTs8L3NjcmlwdD5m");' +
          'document.body.appendChild(f);';
      } else if (kindText === 'navigate') {
        handler = 'window.addEventListener("beforeunload",function(e){e.preventDefault();flag("navtry");location.href="about:blank";});';
      } else if (kindText === 'dialogs') {
        handler = 'window.addEventListener("beforeunload",function(e){e.preventDefault();' +
          'alert("x");flag("alertdone");' +
          'var c=confirm("x");flag("confirm"+c);' +
          'var p=prompt("x","d");flag("prompt"+p);' +
          '});';
      } else if (kindText === 'hang') {
        handler = 'window.addEventListener("beforeunload",function(e){e.preventDefault();var end=Date.now()+2000;while(Date.now()<end){}flag("hangdone");});';
      }
      const popupSource = '<!doctype html><html><head><meta charset="utf-8"><title>cp boot</title></head><body>cp<scr' + 'ipt>' +
        'var flags=[];var n=0;' +
        'function flag(x){if(flags.indexOf(x)===-1)flags.push(x);}' +
        'setInterval(function(){n++;document.title="MYBRO cp-' + labelText.replace(/[^a-z0-9-]/g, '') + ' hb="+n+" "+flags.join(",");},150);' +
        handler +
        '</scr' + 'ipt></body></html>';
      const url = URL.createObjectURL(new Blob([popupSource], { type: 'text/html' }));
      const child = window.open(url, '_blank', 'width=420,height=360,left=80,top=90');
      const result = { opened: !!child, url, label: labelText, kind: kindText };
      window.popupProbe.calls.push(result);
      return result;
    };
  </script>popup source</body></html>`;
}

function targetHtml(): string {
  return `<!doctype html><html><head><style>html,body{margin:0}a{position:absolute;left:20px;display:block;width:160px;height:40px}#blank{top:20px}#middle{top:82px}#external{top:144px}#plain{top:206px}</style></head>
    <body><a id="blank" target="_blank" href="${TARGET_URL}">target blank</a><a id="middle" href="${MIDDLE_URL}">middle</a><a id="external" href="${MAILTO_URL}">external</a><a id="plain" href="#middle">plain</a></body></html>`;
}

function downloadHtml(): string {
  return `<!doctype html><html><head><title>PDF Save Probe</title><style>html,body{margin:0}#download{position:absolute;left:20px;top:20px;display:block;width:160px;height:40px}</style></head>
    <body><a id="download" target="_blank" download="mybro-download-test.txt">download</a><script>
      window.downloadProbe = { clicks: 0, href: '' };
      const blob = new Blob(['mybro download payload\\n'], { type: 'application/octet-stream' });
      const link = document.getElementById('download');
      link.href = URL.createObjectURL(blob);
      window.downloadProbe.href = link.href;
      link.addEventListener('click', function() { window.downloadProbe.clicks += 1; });
    </script></body></html>`;
}

function dialogHtml(): string {
  return `<!doctype html><html><body>dialogs</body></html>`;
}

function spaHtml(): string {
  return `<!doctype html><html><head><title>spa source</title></head><body>spa source</body></html>`;
}


function note(text: string) {
  notes.push(text);
  details.set(notes.join(" | "));
}

function fail(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  status.set(`PHASE2 FAIL: ${message}`);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// what the geolocation probe page reports: a position or an error
type GeoEvent = { kind?: string; position?: { coords?: Record<string, unknown>; timestamp?: unknown }; code?: number; message?: string };

function assertGeoPositionShape(event: GeoEvent, label: string) {
  assert(event.position, `${label} missing position ${JSON.stringify(event)}`);
  const coords = event.position.coords;
  assert(coords, `${label} missing coords ${JSON.stringify(event)}`);
  assert(typeof coords.latitude === "number", `${label} latitude ${JSON.stringify(event)}`);
  assert(typeof coords.longitude === "number", `${label} longitude ${JSON.stringify(event)}`);
  assert(typeof coords.accuracy === "number", `${label} accuracy ${JSON.stringify(event)}`);
  assert(typeof event.position.timestamp === "number", `${label} timestamp ${JSON.stringify(event)}`);
}

function assertGeoErrorShape(event: GeoEvent, label: string) {
  assert(event.kind === "error", `${label} unexpected event ${JSON.stringify(event)}`);
  assert([1, 2, 3].includes(event.code as number), `${label} error code ${JSON.stringify(event)}`);
  assert(typeof event.message === "string", `${label} error message type ${JSON.stringify(event)}`);
  assert(event.message.length > 0, `${label} empty error message ${JSON.stringify(event)}`);
}

function geolocationOutcome(event: GeoEvent, label: string): string {
  assert(event && typeof event === "object", `${label} produced no event`);
  if (event.kind === "position") {
    assertGeoPositionShape(event, label);
    return "position";
  }
  assertGeoErrorShape(event, label);
  return `error ${event.code}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function seedIntegrationStore() {
  const main = ensureMainBrowserWindow();
  tabLoadErrors.set({});
  tabs.set({
    [SOURCE_TAB_ID]: {
      id: SOURCE_TAB_ID,
      url: BASE,
      title: "integration source",
      kind: "normal",
      spaceId: "integration-space",
      sleeping: false,
      scrollY: 0,
      lastActiveAt: 1,
      order: 1,
      favicon: "",
    },
  });
  spaces.set([{ id: "integration-space", name: "Integration", icon: "I" }]);
  main.activeSpaceId.set("integration-space");
  main.focusedGroupId.set(10);
  main.layout.set({
    center: {
      type: "split", id: 1, axis: "horizontal",
      children: [{ type: "tabs", id: 10, panels: [panelKey(SOURCE_TAB_ID)], activeIndex: 0 }],
      sizes: [null],
    },
  });
}

function tabIdWithUrl(url: string): string | null {
  return Object.keys(tabs()).find((id) => tabs()[id]?.url === url) ?? null;
}

function activePanel(): string {
  const group = (ensureMainBrowserWindow().layout() as ReadLayout).center.children[0];
  return group.panels[group.activeIndex];
}

function harnessCommandView(): MyBroWebViewRef | null {
  if (!web) return null;
  return {
    ...web,
    allowInsecure: (target) => {
      insecureCommands.push({ ...target });
      web?.allowInsecure(target);
    },
  };
}

function retryErrorPage(nonce?: unknown) {
  retryHooks += 1;
  const error = consumeTabLoadErrorNonce(SOURCE_TAB_ID, nonce);
  if (error && retryErrorPageLoad(harnessCommandView(), error, tabs()[SOURCE_TAB_ID]?.url ?? "")) {
    errorPageLoadPending = false;
  }
}

function proceedInsecure(nonce?: unknown) {
  proceedHooks += 1;
  const error = consumeTabLoadErrorNonce(SOURCE_TAB_ID, nonce);
  if (error && proceedInsecureErrorPageLoad(harnessCommandView(), error, tabs()[SOURCE_TAB_ID]?.url ?? "")) {
    errorPageLoadPending = false;
  }
}

function handleError(event: MyBroWebViewError) {
  errors.push({ ...event });
  if (!errorPageDecision(event)) return;
  const url = event.url || tabs()[SOURCE_TAB_ID]?.url || "";
  errorPageLoadPending = true;
  const error = {
    url,
    message: event.message,
    domain: event.domain!,
    nsError: event.nsError!,
    provisional: event.provisional === true,
  };
  const stored = setTabLoadError(SOURCE_TAB_ID, error);
  if (stored) errorHtmlOverride.set(errorPageHtml(stored));
}

function handleLoadStart(event: WebViewNavigation) {
  loadStarts += 1;
  loadStartStates.push({ ...event });
  if (errorPageLoadPending) {
    errorPageLoadPending = false;
    return;
  }
  if (tabLoadErrors()[SOURCE_TAB_ID]) errorStateClears += 1;
  clearTabLoadError(SOURCE_TAB_ID);
  if (errorHtmlOverride() !== undefined) errorOverrideClears += 1;
  errorHtmlOverride.set(undefined);
}

// The viewport subset relevant to navigation messages: parse the page's JSON
// and hand mybro:* messages to the production webnav handler.
function handleBridgeMessage(data: string) {
  const m = parsePageMessage(data);
  if (m) handleWebNavMessage(SOURCE_TAB_ID, m, { retryErrorPage, proceedInsecure, savePdf: () => web?.savePdf(), externalOpen: harnessExternalOpenDeps });
}

// The test driver pastes the saved file's URL into the harness's probe input
// after the app reports its path. NSH's documented paste grant then makes
// exactly that file readable here, verifying the real bytes on disk.
async function verifyPastedPdf(uri: string) {
  try {
    if (!uri.startsWith("file://")) throw new Error(`paste uri was not a file URL: ${uri}`);
    const path = decodeURIComponent(new URL(uri).pathname);
    if (path !== pdfProbePath()) throw new Error(`paste path mismatch: ${path}`);
    const data = await fs.readFile(path);
    const magic = Array.from(data.slice(0, 5), (byte) => String.fromCharCode(byte)).join("");
    if (magic !== "%PDF-") throw new Error(`PDF magic was ${JSON.stringify(magic)}`);
    if (data.length === 0) throw new Error("PDF file is empty");
    const expected = pdfSavedEvents[0]?.bytes;
    if (expected !== data.length) throw new Error(`PDF byte count event ${expected}, disk ${data.length}`);
    pdfVerification.set(`ok:${data.length}`);
  } catch (error) {
    pdfVerification.set(`error:${error instanceof Error ? error.message : String(error)}`);
  }
}

async function until(condition: () => boolean, label: string, timeout = 6000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeout) throw new Error(`timed out waiting for ${label}`);
    await sleep(50);
  }
}

async function evaluateIn<T>(view: MyBroWebViewRef, script: string, timeout?: number): Promise<T> {
  const reply = await view.evaluate(script, timeout === undefined ? undefined : { timeout });
  return reply.value as T;
}

async function evaluate<T = Record<string, unknown>>(script: string, timeout?: number): Promise<T> {
  assert(web, "web view ref missing");
  return evaluateIn(web, script, timeout);
}

// javaScriptCanOpenWindowsAutomatically is false, so window.open needs real
// user activation. A trusted Enter keydown delivered straight to the view
// provides it; the keydown and the evaluation that follows are ordered on the
// same connection, and milliseconds sit far inside the measured transient
// activation window (~1s on this machine's WebKit). Non-Escape keys count as
// activation, the popup opener fixtures have no focusable content the key
// could otherwise trigger, and each open gets its own gesture because future
// WebKit may consume activation at the first window.open.
function popupGesture() {
  assert(web, "web view ref missing");
  web.sendInput({ type: "key", key: "Enter" });
}

async function evaluateUntilIn<T>(view: MyBroWebViewRef, script: string, predicate: (value: T) => boolean, label: string, timeout = 6000): Promise<T> {
  const start = Date.now();
  for (;;) {
    try {
      const value = await evaluateIn<T>(view, script, 1000);
      if (predicate(value)) return value;
    } catch {
      // navigations abort in-flight evaluations; the next document can answer
    }
    if (Date.now() - start > timeout) throw new Error(`timed out waiting for ${label}`);
    await sleep(50);
  }
}

async function evaluateUntil<T>(script: string, predicate: (value: T) => boolean, label: string, timeout = 6000): Promise<T> {
  assert(web, "web view ref missing");
  return evaluateUntilIn(web, script, predicate, label, timeout);
}

function interactionTestView(
  testID: string,
  options: { src?: string; html?: string; interactionStateKey?: string; incognito?: boolean },
) {
  return (
    <MyBroWebView
      testID={testID}
      src={options.src}
      html={options.html}
      interactionStateKey={options.interactionStateKey}
      incognito={options.incognito === true}
      injectedJavaScriptBeforeContentLoaded="window.mybroInteractionBefore = (window.mybroInteractionBefore || 0) + 1;"
      injectedJavaScript="window.mybroInteractionAfter = (window.mybroInteractionAfter || 0) + 1;"
      style={{ width: 320, height: 160 }}
      ref={(node) => {
        // macOS row removal is real but does not null this callback's object
        // (measured in the close/unmount probe): ignore nulls and treat the
        // object as a mount-only handle, never as a teardown oracle.
        if (node) interactionWeb = node;
      }}
      onLoadStart={(event) => interactionLoadStarts.push({ testID, url: event.url ?? "" })}
      onLoad={() => interactionLoads.push(testID)}
      onError={(event) => interactionErrors.push(`${testID}:${event.url ?? ""}:${event.message ?? "error"}`)}
      onNavigationStateChange={(event) => interactionNavStates.push({
        testID,
        url: event.url ?? "",
        loading: event.loading === true,
        canGoBack: event.canGoBack === true,
        canGoForward: event.canGoForward === true,
      })}
    />
  );
}

async function waitInteractionWeb(label: string): Promise<MyBroWebViewRef> {
  await until(() => interactionWeb != null, label, 5000);
  assert(interactionWeb, `${label}: ref missing after mount`);
  return interactionWeb;
}

async function mountInteraction(show: () => void, label: string): Promise<MyBroWebViewRef> {
  interactionWeb = null;
  show();
  return waitInteractionWeb(label);
}

async function unmountInteraction(hide: () => void, label: string): Promise<void> {
  hide();
  // The close/unmount probe measured the important ordering on real macOS:
  // the row disappears while the ref object itself remains non-null. A ref is
  // therefore not evidence of native destruction here, and waiting for null
  // would only encode a platform misunderstanding. The synchronous signal
  // order is still browserClose first, row removal second; this beat only
  // keeps WebKit teardown work from racing the next fresh view.
  interactionWeb = null;
  await sleep(180);
  note(`${label} row removed (refs are mount-only)`);
}

async function interactionWaitLocation(view: MyBroWebViewRef, url: string, label: string): Promise<string> {
  return evaluateUntilIn<string>(view, "location.href", (value) => value === url, label, 8000);
}

function latestInteractionNav(testID: string) {
  for (let index = interactionNavStates.length - 1; index >= 0; index -= 1) {
    const event = interactionNavStates[index];
    if (event.testID === testID && !event.loading) return event;
  }
  return undefined;
}

async function expectFreshInteractionFallback(view: MyBroWebViewRef, testID: string, url: string, label: string) {
  const location = await interactionWaitLocation(view, url, `${label} fallback location`);
  assert(location === url, `${label} fallback location ${location}`);
  const historyLength = await evaluateIn<number>(view, "history.length", 2000);
  assert(historyLength === 1, `${label} fallback history length ${historyLength}`);
  const nav = latestInteractionNav(testID);
  assert(nav, `${label} missing final navigation state: ${JSON.stringify(interactionNavStates)}`);
  assert(nav.canGoBack === false, `${label} fallback unexpectedly can go back: ${JSON.stringify(nav)}`);
}

async function interactionTokenEntries(view: MyBroWebViewRef, token: string): Promise<string[]> {
  await evaluateIn<string>(view, `(function(){
    window.mybroInteractionLog = undefined;
    fetch('/log', { cache: 'no-store' }).then(function (response) { return response.json(); }).then(function (entries) {
      window.mybroInteractionLog = entries;
    }).catch(function () {
      window.mybroInteractionLog = [];
    });
    return 'armed';
  }())`, 2000);
  const logged = await evaluateUntilIn<unknown>(
    view,
    "window.mybroInteractionLog",
    (value) => Array.isArray(value),
    "interaction fixture server log",
    5000,
  );
  return (logged as unknown[]).map(String).filter((entry) => entry.includes(`itoken=${token}`));
}

async function center(id: string): Promise<{ x: number; y: number }> {
  return evaluate<{ x: number; y: number }>(`(() => {
    const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
}

async function expectLoad(count: number) {
  await until(() => loads >= count, `load ${count}`);
  await sleep(150);
}

async function geolocationProbe() {
  assert((await evaluate<boolean>("!!navigator.geolocation")) === true, "navigator.geolocation is absent");
  const geoDebug = await evaluate(`(() => {
    const geo = navigator.geolocation;
    const protoDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, 'geolocation');
    return {
      type: Object.prototype.toString.call(geo),
      ctor: geo && geo.constructor && geo.constructor.name,
      own: Object.prototype.hasOwnProperty.call(navigator, 'geolocation'),
      protoConfigurable: protoDesc && protoDesc.configurable,
      protoGet: !!(protoDesc && protoDesc.get),
      dispatch: typeof window.__mybroGeoDispatch,
      text: String(geo),
    };
  })()`);
  const shimInitiallyInstalled = geoDebug.dispatch === "function";
  if (!shimInitiallyInstalled) {
    assert(geoDebug.type === "[object Geolocation]", `unexpected geolocation object ${JSON.stringify(geoDebug)}`);
    await evaluate<string>(`(() => {
      window.nativeGeoProbe = { events: [], threw: '' };
      try {
        navigator.geolocation.getCurrentPosition(
          (position) => window.nativeGeoProbe.events.push({ kind: 'position', position }),
          (error) => window.nativeGeoProbe.events.push({ kind: 'error', code: error.code, message: error.message }),
          { timeout: 800 },
        );
      } catch (error) {
        window.nativeGeoProbe.threw = String(error);
      }
      return 'native probe requested';
    })()`);
    try {
      const nativeEvent = await evaluateUntil<GeoEvent>(
        "window.nativeGeoProbe && window.nativeGeoProbe.events[0]",
        (event) => !!event,
        "native WebKit geolocation round trip",
        4000,
      );
      note(`native WebKit geolocation ${geolocationOutcome(nativeEvent, "native WebKit geolocation")}`);
    } catch (error) {
      // A development host without a TCC location answer can leave WebKit's
      // own provider waiting on the system permission rather than producing
      // either spec callback. That host-authorization state must not mask the
      // fallback pipeline this harness exists to prove.
      note(`native WebKit geolocation unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }

    // This WebKit has a native Geolocation object, so the production shim
    // correctly deferred to it. Hide that object only inside this probe
    // document and evaluate the same installer once more to prove the
    // fallback host-CoreLocation pipeline used when native geolocation is absent.
    const forced = await evaluate(`(() => {
      let forced = false;
      try {
        Object.defineProperty(navigator, 'geolocation', { value: undefined, writable: true, configurable: true });
        forced = navigator.geolocation === undefined;
      } catch (error) {}
      if (!forced) {
        try {
          Object.defineProperty(Navigator.prototype, 'geolocation', { value: undefined, writable: true, configurable: true });
          forced = navigator.geolocation === undefined;
        } catch (error) {}
      }
      window.__mybroGeo = false;
      return { forced, own: Object.prototype.hasOwnProperty.call(navigator, 'geolocation') };
    })()`);
    assert(forced.forced === true, `could not hide native geolocation for the fallback probe ${JSON.stringify(forced)}`);
    await evaluate<string>(GEOLOCATION_SCRIPT + "\n'shim evaluated'");
  }
  assert((await evaluate<boolean>("typeof window.__mybroGeoDispatch === 'function'")) === true, `geolocation dispatcher shim is absent: ${JSON.stringify(geoDebug)}`);
  await evaluate<string>(`(() => {
    window.geoProbe = { events: [] };
    navigator.geolocation.getCurrentPosition(
      (position) => window.geoProbe.events.push({ kind: 'position', position }),
      (error) => window.geoProbe.events.push({ kind: 'error', code: error.code, message: error.message }),
      { enableHighAccuracy: true, timeout: 1800, maximumAge: 0 },
    );
    return 'requested';
  })()`);
  const geoEvent = await evaluateUntil<GeoEvent>(
    "window.geoProbe && window.geoProbe.events[0]",
    (event) => !!event,
    "geolocation shim round trip",
    6000,
  );
  note(`geolocation shim ${geolocationOutcome(geoEvent, "geolocation shim")}`);
}

async function externalNavigationProbes() {
  assert(web, "web view ref missing");
  const externalBefore = await evaluate<string>("location.href");
  holdNextExternalConfirmation();
  const externalLink = await center("external");
  web.sendInput({ type: "click", x: externalLink.x, y: externalLink.y });
  await until(() => externalOpenPrompts().some((prompt) => prompt.url === MAILTO_URL), "external confirmation prompt pending");
  assert(externalNavigations[0]?.url === MAILTO_URL, `externalNavigation url ${JSON.stringify(externalNavigations)}`);
  assert((externalNavigations[0]?.origin ?? "").startsWith("https://example.com"), `externalNavigation origin ${JSON.stringify(externalNavigations)}`);
  assert(externalOpenPrompts().length === 1, `external prompt count ${JSON.stringify(externalOpenPrompts())}`);
  assert(externalConfirmed.length === 1, `external confirmation count ${JSON.stringify(externalConfirmed)}`);
  assert(externalOpened.length === 0, `mailto opened before confirmation ${JSON.stringify(externalOpened)}`);
  const confirmed = heldExternalConfirmation(MAILTO_URL);
  assert(confirmed, "held mailto confirmation missing");
  confirmed.resolve(true);
  await until(() => externalOpened.length === 1, "confirmed external open");
  assert(externalOpened[0] === MAILTO_URL, `external opener url ${externalOpened[0]}`);
  assert(externalConfirmed[0]?.startsWith(`mailto:${MAILTO_URL}:`), `confirmation prompt payload ${JSON.stringify(externalConfirmed)}`);
  assert(externalOpenPrompts().length === 0, "external prompt did not clear after confirmation");
  const externalAfter = await evaluate<string>("location.href");
  assert(externalAfter === externalBefore, `mailto navigated the source page: ${externalBefore} -> ${externalAfter}`);
  note("mailto held for confirmation then opened once");

  // element.click() is script-synthesized but WebKit reports it with the
  // same navigationType as a real click. It must therefore reach exactly the
  // same confirmation boundary; cancelling it must not reach the OS opener.
  holdNextExternalConfirmation();
  try {
    await evaluate<string>("document.getElementById('external').click(); 'synthetic mailto click'", 1000);
  } catch {
    // A cancelled navigation can interrupt the evaluation reply; native and
    // funnel state below are the assertions.
  }
  await until(() => externalOpenPrompts().some((prompt) => prompt.url === MAILTO_URL), "synthetic-click external confirmation prompt");
  assert(externalNavigations.length === 1, `synthetic click did not reach externalNavigation exactly once ${JSON.stringify(externalNavigations)}`);
  assert(externalConfirmed.length === 1, `synthetic click confirmation count ${JSON.stringify(externalConfirmed)}`);
  assert(externalOpened.length === 0, `synthetic click opened before confirmation ${JSON.stringify(externalOpened)}`);
  const cancelled = heldExternalConfirmation(MAILTO_URL);
  assert(cancelled, "held synthetic-click confirmation missing");
  cancelled.resolve(false);
  await sleep(250);
  assert(externalOpened.length === 0, `cancelled synthetic click opened externally ${JSON.stringify(externalOpened)}`);
  assert(externalOpenPrompts().length === 0, "cancelled synthetic prompt did not clear");
  note("synthetic mailto click engaged prompt; cancel opened nothing");

  const scriptExternalEvents = externalNavigations.length;
  try {
    await evaluate<string>(`location.href = ${JSON.stringify(MAILTO_URL)}; 'scripted mailto requested'`, 1000);
  } catch {
    // A cancelled external navigation may interrupt the evaluation reply on
    // some WebKit versions; the delegate-side assertions below are the test.
  }
  await sleep(700);
  assert(externalNavigations.length === scriptExternalEvents, `script-initiated mailto reached externalNavigation ${JSON.stringify(externalNavigations)}`);
  assert(externalOpened.length === 0, `script-initiated mailto opened an external application ${JSON.stringify(externalOpened)}`);
  assert((await evaluate<string>("location.href")) === externalBefore, "script-initiated mailto navigated the source page");
  note("script-assigned mailto cancelled by native noise filter");

  // The page bridge is forgeable by design. Four rapid forged requests count
  // against the global burst window and coalesce behind one prompt; no extra
  // prompt or open may appear for the dropped requests.
  holdNextExternalConfirmation();
  await evaluate<string>(`for (let index = 0; index < 4; index += 1) {
    window.nsh.postMessage(JSON.stringify({ type: 'mybro:open-external', url: ${JSON.stringify(MAILTO_URL)} }));
  }
  'forged external burst sent'`);
  await until(() => externalConfirmed.length === 1, "forged external burst first confirmation");
  await until(() => bridgeMessages.filter((data) => data.includes("mybro:open-external")).length >= 4, "forged external burst bridge delivery");
  assert(externalConfirmed.length === 1, `burst produced multiple confirmations ${JSON.stringify(externalConfirmed)}`);
  assert(externalOpenPrompts().length === 1, `burst prompt state ${JSON.stringify(externalOpenPrompts())}`);
  assert(externalOpened.length === 0, `burst opened externally ${JSON.stringify(externalOpened)}`);
  const burstHeld = heldExternalConfirmation(MAILTO_URL);
  assert(burstHeld, "held burst confirmation missing");
  burstHeld.resolve(false);
  await sleep(200);
  assert(externalOpened.length === 0, `cancelled burst opened externally ${JSON.stringify(externalOpened)}`);
  note("four forged rapid external requests dropped behind one prompt");

  const dataBefore = await evaluate<string>("location.href");
  const dataUrl = `data:text/html,${encodeURIComponent("<!doctype html><html><body>data navigation committed</body></html>")}`;
  try {
    await evaluate<string>(`location.href = ${JSON.stringify(dataUrl)}; 'data navigation requested'`, 1000);
  } catch {
    // A cancelled navigation may interrupt the evaluation reply.
  }
  await sleep(700);
  assert((await evaluate<string>("location.href")) === dataBefore, "top-level data: navigation changed the page location");
  assert((await evaluate<boolean>("document.getElementById('external') !== null")) === true, "top-level data: navigation replaced the target document");
  note("top-level data navigation blocked");

  const blobBefore = await evaluate<string>("location.href");
  try {
    await evaluate<string>(`(() => {
      const url = URL.createObjectURL(new Blob(['<!doctype html><html><body>blob preview committed</body></html>'], { type: 'text/html' }));
      location.href = url;
      return url;
    })()`, 1000);
  } catch {
    // A cancelled navigation may interrupt the evaluation reply.
  }
  await sleep(700);
  assert((await evaluate<string>("location.href")) === blobBefore, "top-level blob preview changed the page location");
  assert((await evaluate<boolean>("document.getElementById('external') !== null")) === true, "top-level blob preview replaced the target document");
  note("top-level blob preview blocked");

}

function vaultFixtureScript(username: string, password: string, mode: "click" | "request" | "enter"): string {
  return `(() => {
    const form = document.getElementById('login');
    const user = document.getElementById('username') || document.getElementById('identity');
    const pass = document.getElementById('password');
    if (!form || !user || !pass) return 'missing';
    user.value = ${JSON.stringify(username)};
    pass.value = ${JSON.stringify(password)};
    if (${JSON.stringify(mode)} === 'enter') {
      pass.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
      return 'enter';
    }
    if (${JSON.stringify(mode)} === 'click') {
      const submit = document.getElementById('submit');
      if (!submit) return 'missing-submit';
      submit.click();
      return 'clicked';
    }
    form.requestSubmit();
    return 'submitted';
  })()`;
}

async function fillVaultFixture(view: MyBroWebViewRef, username: string, password: string, mode: "click" | "request" | "enter") {
  try {
    const outcome = await evaluateIn<string>(view, vaultFixtureScript(username, password, mode), 1200);
    assert(outcome !== "missing" && outcome !== "missing-submit", `vault fixture controls missing: ${outcome}`);
  } catch (error) {
    // A real form submission can replace the document before the evaluation
    // reply returns. Enter-mode probes do not navigate, so surface those.
    if (mode === "enter") throw error;
  }
}

async function loadVaultPage(url: string, label: string) {
  assert(web, "web view ref missing");
  const before = loads;
  web.load({ src: url });
  await until(() => loads > before, `${label} load`, 10000);
  await evaluateUntil<boolean>("window.vaultFixtureReady === true", (ready) => ready, `${label} fixture ready`, 5000);
}

async function instrumentVaultFillProbe() {
  const instrumented = await evaluate<string>(`(() => {
    const user = document.getElementById('username');
    const pass = document.getElementById('password');
    if (!user || !pass) return 'missing';
    const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    if (!descriptor || !descriptor.get || !descriptor.set) return 'missing-native-descriptor';
    const probe = { events: [], ownSetterCalls: 0 };
    window.vaultFillProbe = probe;
    for (const input of [user, pass]) {
      input.addEventListener('input', () => probe.events.push(input.id + ':input'));
      input.addEventListener('change', () => probe.events.push(input.id + ':change'));
      Object.defineProperty(input, 'value', {
        configurable: true,
        get() { return descriptor.get.call(this); },
        set(value) { probe.ownSetterCalls += 1; descriptor.set.call(this, value); },
      });
    }
    user.value = '';
    pass.value = '';
    probe.ownSetterCalls = 0;
    return 'instrumented';
  })()`);
  assert(instrumented === "instrumented", `vault fill instrumentation failed: ${instrumented}`);
}

async function nextVaultPrompt(index: number, label: string): Promise<MyBroWebViewVaultSavePrompt> {
  await until(() => vaultPrompts.length > index, label, 6000);
  const prompt = vaultPrompts[index];
  assert(prompt, `${label} missing prompt record`);
  return prompt;
}

async function answerVaultPrompt(prompt: MyBroWebViewVaultSavePrompt, choice: "accept" | "never" | "notNow", action: string, origin: string) {
  assert(web, "web view ref missing");
  const stateIndex = vaultStates.length;
  // Let the sheet finish opening, then answer through the same real AppKit
  // button path as the popup close-confirmation harness.
  await sleep(180);
  web.answerVaultSave(prompt.id, choice);
  await until(
    () => vaultStates.slice(stateIndex).some((state) => state.action === action && state.origin === origin),
    `vault ${action} state`,
    6000,
  );
}

async function nextVaultFillPrompt(index: number, label: string): Promise<MyBroWebViewVaultFillPrompt> {
  await until(() => vaultFillPrompts.length > index, label, 6000);
  const prompt = vaultFillPrompts[index];
  assert(prompt, `${label} missing fill prompt record`);
  return prompt;
}

async function answerVaultFillPrompt(prompt: MyBroWebViewVaultFillPrompt, choice: "fill" | "cancel") {
  assert(web, "web view ref missing");
  // As with the save sheet, the delay lets the real AppKit sheet finish
  // opening; the answer itself is still a real button performClick:.
  await sleep(180);
  web.answerVaultFill(prompt.id, choice);
}

async function waitVaultState(index: number, action: string, origin: string, label: string, timeout = 6000): Promise<MyBroWebViewVaultState> {
  await until(
    () => vaultStates.slice(index).some((state) => state.action === action && state.origin === origin),
    label,
    timeout,
  );
  const state = vaultStates.slice(index).find((entry) => entry.action === action && entry.origin === origin);
  assert(state, `${label} missing state record`);
  return state;
}

async function vaultStatus(origin: string): Promise<MyBroWebViewVaultState> {
  assert(web, "web view ref missing");
  const stateIndex = vaultStates.length;
  const errorIndex = vaultErrors.length;
  web.vaultStatus(origin);
  await until(
    () => vaultStates.slice(stateIndex).some((state) => state.action === "status" && state.origin === origin) || vaultErrors.length > errorIndex,
    `vault status for ${origin}`,
    6000,
  );
  if (vaultErrors.length > errorIndex) {
    const error = vaultErrors[vaultErrors.length - 1];
    throw new Error(`vault status native error ${error.code}:${error.status ?? "none"}`);
  }
  const state = vaultStates.slice(stateIndex).find((entry) => entry.action === "status" && entry.origin === origin);
  assert(state, `vault status missing for ${origin}`);
  return state;
}

async function resetVaultOrigin(origin: string) {
  assert(web, "web view ref missing");
  const stateIndex = vaultStates.length;
  const errorIndex = vaultErrors.length;
  web.vaultReset(origin);
  await until(
    () => vaultStates.slice(stateIndex).some((state) => state.action === "reset" && state.origin === origin) || vaultErrors.length > errorIndex,
    `vault reset for ${origin}`,
    8000,
  );
  if (vaultErrors.length > errorIndex) {
    const error = vaultErrors[vaultErrors.length - 1];
    throw new Error(`vault reset native error ${error.code}:${error.status ?? "none"}`);
  }
}

async function expectNoVaultPrompt(promptIndex: number, label: string, wait = 1450) {
  await sleep(wait);
  assert(vaultPrompts.length === promptIndex, `${label}: unexpected vault prompt`);
}

function assertVaultFixtureSecretsStayNative() {
  const observable = JSON.stringify({
    prompts: vaultPrompts,
    fillPrompts: vaultFillPrompts,
    states: vaultStates,
    errors: vaultErrors,
    bridgeMessages,
    notes,
  });
  for (let index = 0; index < VAULT_FIXTURE_SECRETS.length; index += 1) {
    assert(!observable.includes(VAULT_FIXTURE_SECRETS[index]), `vault fixture secret ${index + 1} crossed an observable boundary`);
  }
}

async function vaultHttpsCaptureSaveProbe() {
  assert(web, "web view ref missing");
  // HTTPS capture -> Save -> exact keychain item. Clicking the fixture's real
  // submit button exercises the click capture path; the subsequent submit event
  // is deduplicated page-side before native sees a second pair.
  await loadVaultPage(VAULT_TLS_URL, "vault HTTPS login");
  let promptIndex = vaultPrompts.length;
  await fillVaultFixture(web, VAULT_USER, VAULT_PASSWORD_ONE, "click");
  const savePrompt = await nextVaultPrompt(promptIndex, "vault save prompt");
  assert(savePrompt.origin === VAULT_TLS_ORIGIN, `vault save origin ${savePrompt.origin}`);
  assert(savePrompt.username === VAULT_USER, "vault save prompt username mismatch");
  assert(savePrompt.update === false, "first vault capture was misclassified as update");
  await answerVaultPrompt(savePrompt, "accept", "saved", VAULT_TLS_ORIGIN);
  let status = await vaultStatus(VAULT_TLS_ORIGIN);
  assert(status.count === 1 && status.neverSave === false, `vault HTTPS status ${JSON.stringify(status)}`);
  note("vault HTTPS capture saved through real prompt");
}

async function vaultIdenticalCredentialProbe() {
  assert(web, "web view ref missing");

  // Byte-identical existing credentials are a no-op: no second prompt and no
  // update write. This keeps ordinary repeated logins quiet.
  await loadVaultPage(VAULT_TLS_URL, "vault identical login");
  let promptIndex = vaultPrompts.length;
  const stateCount = vaultStates.length;
  await fillVaultFixture(web, VAULT_USER, VAULT_PASSWORD_ONE, "request");
  await expectNoVaultPrompt(promptIndex, "identical vault credential");
  assert(vaultStates.length === stateCount, "identical vault credential emitted a state change");
  note("identical vault credential stayed silent");
}

async function vaultChangedPasswordUpdateProbe() {
  assert(web, "web view ref missing");

  // Same exact origin and username but a different password is the only case
  // that produces Update instead of Save.
  await loadVaultPage(VAULT_TLS_URL, "vault update login");
  let promptIndex = vaultPrompts.length;
  await fillVaultFixture(web, VAULT_USER, VAULT_PASSWORD_TWO, "request");
  const updatePrompt = await nextVaultPrompt(promptIndex, "vault update prompt");
  assert(updatePrompt.origin === VAULT_TLS_ORIGIN, `vault update origin ${updatePrompt.origin}`);
  assert(updatePrompt.update === true, "changed password was misclassified as save");
  await answerVaultPrompt(updatePrompt, "accept", "updated", VAULT_TLS_ORIGIN);
  let status = await vaultStatus(VAULT_TLS_ORIGIN);
  assert(status.count === 1, `vault update count ${JSON.stringify(status)}`);
  note("vault changed password updated existing item");
}

async function vaultExactOriginFillProbe() {
  assert(web, "web view ref missing");

  // User-invoked fill on the exact HTTPS origin. The page probe simulates a
  // framework-controlled input by installing an owning value descriptor; the
  // shim must bypass that descriptor through the prototype's native setter,
  // then dispatch input/change. The evaluation returns only booleans and
  // event metadata — never either fixture password.
  await loadVaultPage(VAULT_TLS_URL, "vault exact-origin fill login");
  await instrumentVaultFillProbe();
  let fillPromptIndex = vaultFillPrompts.length;
  let fillStateIndex = vaultStates.length;
  web.vaultFill();
  const fillPrompt = await nextVaultFillPrompt(fillPromptIndex, "vault fill confirmation prompt");
  assert(fillPrompt.origin === VAULT_TLS_ORIGIN, `vault fill prompt origin ${fillPrompt.origin}`);
  assert(fillPrompt.usernames.length === 1 && fillPrompt.usernames[0] === VAULT_USER, `vault fill usernames ${JSON.stringify(fillPrompt.usernames)}`);
  await answerVaultFillPrompt(fillPrompt, "fill");
  const authStart = await waitVaultState(fillStateIndex, "fillAuthStart", VAULT_TLS_ORIGIN, "vault owner-auth start");
  assert(authStart.testDouble === true, `vault owner-auth test-double evidence missing ${JSON.stringify(authStart)}`);
  await waitVaultState(fillStateIndex, "filled", VAULT_TLS_ORIGIN, "vault fill completion");
  const fillProof = await evaluate(`(() => {
  const user = document.getElementById('username');
  const pass = document.getElementById('password');
  const probe = window.vaultFillProbe || { events: [], ownSetterCalls: -1 };
  return {
    usernameMatch: user.value === ${JSON.stringify(VAULT_USER)},
    passwordMatch: pass.value === ${JSON.stringify(VAULT_PASSWORD_TWO)},
    events: (probe.events || []).join('|'),
    ownSetterCalls: probe.ownSetterCalls,
  };
  })()`);
  assert(fillProof.usernameMatch === true, "vault fill wrote the wrong username");
  assert(fillProof.passwordMatch === true, "vault fill wrote the wrong password");
  assert(fillProof.events === "username:input|username:change|password:input|password:change", `vault fill events ${fillProof.events}`);
  assert(fillProof.ownSetterCalls === 0, `vault fill did not use the native prototype setter (${fillProof.ownSetterCalls} own setter calls)`);
  note("vault exact-origin fill completed the documented post-preflight owner-auth path and wrote through native setters with input/change");
}

async function vaultCancelledFillProbe() {
  assert(web, "web view ref missing");

  // The native confirmation is a real gate, not decorative chrome: cancelling
  // it must never reach owner authentication, keychain secret retrieval, or
  // the page's fields.
  await loadVaultPage(VAULT_TLS_URL, "vault cancelled fill login");
  let fillPromptIndex = vaultFillPrompts.length;
  let fillStateIndex = vaultStates.length;
  web.vaultFill();
  const cancelFillPrompt = await nextVaultFillPrompt(fillPromptIndex, "vault cancelled fill confirmation prompt");
  await answerVaultFillPrompt(cancelFillPrompt, "cancel");
  const cancelState = await waitVaultState(fillStateIndex, "fillCancelled", VAULT_TLS_ORIGIN, "vault fill cancellation");
  assert(cancelState.reason === "picker", `vault fill cancellation reason ${cancelState.reason}`);
  await sleep(350);
  assert(
  !vaultStates.slice(fillStateIndex).some((state) => state.action === "fillAuthStart" || state.action === "filled"),
  "cancelled fill reached owner authentication or page fill",
  );
  const cancelledFields = await evaluate(`(() => ({
  userEmpty: document.getElementById('username').value === '',
  passEmpty: document.getElementById('password').value === '',
  }))()`);
  assert(cancelledFields.userEmpty === true && cancelledFields.passEmpty === true, "cancelled fill wrote into the page");
  note("cancelled fill confirmation stopped before owner auth and keychain retrieval");
}

async function vaultExactOriginSeparationProbe() {
  assert(web, "web view ref missing");

  // Scheme/host/port are exact keychain identity. The loopback HTTP exception
  // is usable by the harness, but it is not the HTTPS item created above.
  await loadVaultPage(VAULT_HTTP_URL, "vault loopback HTTP login");
  let promptIndex = vaultPrompts.length;
  await fillVaultFixture(web, VAULT_USER, VAULT_PASSWORD_TWO, "request");
  const httpPrompt = await nextVaultPrompt(promptIndex, "vault exact-origin prompt");
  assert(httpPrompt.origin === VAULT_HTTP_ORIGIN, `vault HTTP origin ${httpPrompt.origin}`);
  await answerVaultPrompt(httpPrompt, "notNow", "notNow", VAULT_HTTP_ORIGIN);
  let status = await vaultStatus(VAULT_HTTP_ORIGIN);
  assert(status.count === 0, `exact-origin vault unexpectedly shared/scoped HTTP item ${JSON.stringify(status)}`);
  note("vault exact origin separated HTTPS and loopback HTTP");
}

async function vaultWrongOriginFillProbe() {
  assert(web, "web view ref missing");

  // Wrong-origin fill: the HTTPS item exists, but this loopback HTTP page is
  // a different exact origin. Native must not even present a picker; the only
  // feedback is metadata-only no-match state and the fields stay empty.
  await loadVaultPage(VAULT_HTTP_URL, "vault wrong-origin fill login");
  let fillPromptIndex = vaultFillPrompts.length;
  let fillStateIndex = vaultStates.length;
  web.vaultFill();
  const wrongOriginState = await waitVaultState(fillStateIndex, "fillNoMatch", VAULT_HTTP_ORIGIN, "vault wrong-origin no-match");
  assert(wrongOriginState.reason === "no-credentials", `vault wrong-origin reason ${wrongOriginState.reason}`);
  assert(vaultFillPrompts.length === fillPromptIndex, "wrong-origin fill presented a confirmation picker");
  const wrongOriginFields = await evaluate(`(() => ({
  userEmpty: document.getElementById('username').value === '',
  passEmpty: document.getElementById('password').value === '',
  }))()`);
  assert(wrongOriginFields.userEmpty === true && wrongOriginFields.passEmpty === true, "wrong-origin fill wrote into the page");
  note("wrong-origin fill never presented or wrote the HTTPS credential");
}

async function vaultPendingNavigationFillProbe() {
  assert(web, "web view ref missing");

  // WKWebView exposes a pending target in its URL state before commit. Fill
  // must therefore keep using the tracked committed HTTP origin here; if it
  // trusted the provisional TLS target, the picker would appear immediately.
  const hangingStatesBefore = loadStartStates.length;
  web.load({ src: VAULT_TLS_HANGING_URL });
  await until(() => loadStartStates.length > hangingStatesBefore, "vault hanging navigation loadStart", 8000);
  const hangingStart = loadStartStates[hangingStatesBefore];
  assert(hangingStart?.url === VAULT_TLS_HANGING_URL, `hanging navigation did not expose its pending target ${JSON.stringify(hangingStart)}`);
  let fillPromptIndex = vaultFillPrompts.length;
  let fillStateIndex = vaultStates.length;
  web.vaultFill();
  const provisionalState = await waitVaultState(fillStateIndex, "fillNoMatch", VAULT_HTTP_ORIGIN, "vault provisional-target no-match");
  assert(provisionalState.reason === "no-credentials", `vault provisional-target reason ${provisionalState.reason}`);
  assert(vaultFillPrompts.length === fillPromptIndex, "provisional target presented the TLS credential picker");
  web.stopLoading();
  note("vault fill ignored a pending navigation target until WebKit committed it");
}

async function vaultNoMatchFeedbackProbe() {
  assert(web, "web view ref missing");

  // The no-match feedback path is observable even on an ordinary login form
  // for an origin with no exact item. This is deliberately separate from the
  // wrong-origin case above, where a same-looking credential exists elsewhere.
  await loadVaultPage(VAULT_NEVER_URL, "vault no-match fill login");
  let fillPromptIndex = vaultFillPrompts.length;
  let fillStateIndex = vaultStates.length;
  web.vaultFill();
  const noMatchState = await waitVaultState(fillStateIndex, "fillNoMatch", VAULT_NEVER_ORIGIN, "vault no-match feedback");
  assert(noMatchState.reason === "no-credentials", `vault no-match reason ${noMatchState.reason}`);
  assert(vaultFillPrompts.length === fillPromptIndex, "no-match fill presented a confirmation picker");
  note("vault no-match feedback stayed discreet and metadata-only");
}

async function vaultMultiAccountFillProbe() {
  assert(web, "web view ref missing");

  // A second exact-origin login exercises the real multi-account picker. Its
  // distinct fake password also proves username/password pairing while the
  // page proof itself still returns booleans rather than either secret.
  await loadVaultPage(VAULT_TLS_URL, "vault second-account save login");
  let promptIndex = vaultPrompts.length;
  await fillVaultFixture(web, VAULT_SECOND_USER, VAULT_SECOND_PASSWORD, "request");
  const secondSavePrompt = await nextVaultPrompt(promptIndex, "vault second-account save prompt");
  assert(secondSavePrompt.username === VAULT_SECOND_USER && secondSavePrompt.update === false, `second-account save prompt ${JSON.stringify(secondSavePrompt)}`);
  await answerVaultPrompt(secondSavePrompt, "accept", "saved", VAULT_TLS_ORIGIN);
  await loadVaultPage(VAULT_TLS_URL, "vault multi-account fill login");
  await instrumentVaultFillProbe();
  let fillPromptIndex = vaultFillPrompts.length;
  let fillStateIndex = vaultStates.length;
  web.vaultFill();
  const multiFillPrompt = await nextVaultFillPrompt(fillPromptIndex, "vault multi-account confirmation prompt");
  assert(multiFillPrompt.origin === VAULT_TLS_ORIGIN, `multi-account fill prompt origin ${multiFillPrompt.origin}`);
  assert(
  multiFillPrompt.usernames.length === 2
    && multiFillPrompt.usernames.includes(VAULT_USER)
    && multiFillPrompt.usernames.includes(VAULT_SECOND_USER),
  `multi-account fill usernames ${JSON.stringify(multiFillPrompt.usernames)}`,
  );
  await answerVaultFillPrompt(multiFillPrompt, "fill");
  const multiAuthStart = await waitVaultState(fillStateIndex, "fillAuthStart", VAULT_TLS_ORIGIN, "vault multi-account owner-auth start");
  assert(multiAuthStart.testDouble === true, `multi-account owner-auth test-double evidence missing ${JSON.stringify(multiAuthStart)}`);
  await waitVaultState(fillStateIndex, "filled", VAULT_TLS_ORIGIN, "vault multi-account fill completion");
  const multiFillProof = await evaluate(`(() => {
  const user = document.getElementById('username');
  const pass = document.getElementById('password');
  const probe = window.vaultFillProbe || { events: [], ownSetterCalls: -1 };
  const first = user.value === ${JSON.stringify(VAULT_USER)};
  const second = user.value === ${JSON.stringify(VAULT_SECOND_USER)};
  return {
    usernameKnown: first || second,
    passwordMatch: (first && pass.value === ${JSON.stringify(VAULT_PASSWORD_TWO)})
      || (second && pass.value === ${JSON.stringify(VAULT_SECOND_PASSWORD)}),
    events: (probe.events || []).join('|'),
    ownSetterCalls: probe.ownSetterCalls,
  };
  })()`);
  assert(multiFillProof.usernameKnown === true, "multi-account fill wrote an unknown username");
  assert(multiFillProof.passwordMatch === true, "multi-account fill wrote the wrong password");
  assert(multiFillProof.events === "username:input|username:change|password:input|password:change", `multi-account fill events ${multiFillProof.events}`);
  assert(multiFillProof.ownSetterCalls === 0, `multi-account fill did not use the native prototype setter (${multiFillProof.ownSetterCalls} own setter calls)`);
  note("multi-account vault fill presented both usernames and filled through the real picker");
}

async function vaultHeuristicUsernameProbe() {
  assert(web, "web view ref missing");

  // Without autocomplete hints the conservative email/name heuristic still
  // finds the identity. A synthetic Enter keydown in the password field is
  // enough to exercise the third capture path without needing a secret-bearing
  // test hook.
  await loadVaultPage(VAULT_HEURISTIC_URL, "vault heuristic login");
  let promptIndex = vaultPrompts.length;
  await fillVaultFixture(web, VAULT_HEURISTIC_USER, VAULT_HEURISTIC_PASSWORD, "enter");
  const heuristicPrompt = await nextVaultPrompt(promptIndex, "vault heuristic prompt");
  assert(heuristicPrompt.username === VAULT_HEURISTIC_USER, `heuristic username ${heuristicPrompt.username}`);
  await answerVaultPrompt(heuristicPrompt, "notNow", "notNow", VAULT_HTTP_ORIGIN);
  let status = await vaultStatus(VAULT_HTTP_ORIGIN);
  assert(status.count === 0, `heuristic notNow wrote a vault item ${JSON.stringify(status)}`);
  note("vault heuristic username capture used Enter path without saving");
}

async function vaultNeverSaveProbe() {
  assert(web, "web view ref missing");

  // Never for This Site is exact-origin metadata only. It suppresses later
  // captures for that origin, while reset removes only that origin's metadata.
  await loadVaultPage(VAULT_NEVER_URL, "vault never-save login");
  let promptIndex = vaultPrompts.length;
  await fillVaultFixture(web, VAULT_NEVER_USER, VAULT_NEVER_PASSWORD, "request");
  const neverPrompt = await nextVaultPrompt(promptIndex, "vault never prompt");
  await answerVaultPrompt(neverPrompt, "never", "neverSave", VAULT_NEVER_ORIGIN);
  let status = await vaultStatus(VAULT_NEVER_ORIGIN);
  assert(status.neverSave === true && status.count === 0, `never-save status ${JSON.stringify(status)}`);
  await loadVaultPage(VAULT_NEVER_URL, "vault never-save repeat login");
  promptIndex = vaultPrompts.length;
  await fillVaultFixture(web, VAULT_NEVER_USER, VAULT_NEVER_PASSWORD, "request");
  await expectNoVaultPrompt(promptIndex, "never-save repeat");
  await resetVaultOrigin(VAULT_NEVER_ORIGIN);
  status = await vaultStatus(VAULT_NEVER_ORIGIN);
  assert(status.neverSave === false, `never-save reset status ${JSON.stringify(status)}`);
  note("vault never-save suppressed exact origin and reset cleanly");
}

async function vaultForgeryProbe() {
  assert(web, "web view ref missing");

  // Page messages are forgeable. A forgery may produce a prompt, but its
  // origin fields are meaningless: native uses WebKit frameInfo and Not Now
  // leaves the keychain untouched.
  let promptIndex = vaultPrompts.length;
  await evaluate<string>(`window.nsh.postMessage(JSON.stringify({
  type: 'mybro:vaultSubmit',
  username: ${JSON.stringify(VAULT_FORGED_USER)},
  password: ${JSON.stringify(VAULT_FORGED_PASSWORD)},
  origin: 'https://mybro-forged-fixture.invalid',
  url: 'https://mybro-forged-fixture.invalid/login'
  })); 'vault forgery posted'`);
  const forgedPrompt = await nextVaultPrompt(promptIndex, "forged vault prompt");
  assert(forgedPrompt.origin === VAULT_NEVER_ORIGIN, `forged prompt used message origin ${forgedPrompt.origin}`);
  let status = await vaultStatus(VAULT_NEVER_ORIGIN);
  assert(status.count === 0, `forged vault message wrote silently before its prompt ${JSON.stringify(status)}`);
  await answerVaultPrompt(forgedPrompt, "accept", "saved", VAULT_NEVER_ORIGIN);
  status = await vaultStatus(VAULT_NEVER_ORIGIN);
  assert(status.count === 1, `accepted forgery did not use the real frame origin ${JSON.stringify(status)}`);
  const evilStatus = await vaultStatus("https://mybro-forged-fixture.invalid");
  assert(evilStatus.count === 0, `accepted forgery used its spoofed origin ${JSON.stringify(evilStatus)}`);
  await resetVaultOrigin(VAULT_NEVER_ORIGIN);
  const bridgeCheckpoint = bridgeMessages.length;
  await evaluate<string>(`window.nsh.postMessage('{"type":"mybro:vaultSubmit","username":');
  window.nsh.postMessage(JSON.stringify({type:'mybro:vaultUnknown'}));
  'malformed vault posts sent'`);
  await sleep(350);
  assert(!bridgeMessages.slice(bridgeCheckpoint).some((data) => data.includes("mybro:vault")), "malformed vault messages leaked into generic TS message forwarding");
  assert(!bridgeMessages.some((data) => data.includes(VAULT_FORGED_PASSWORD)), "valid vault capture leaked into generic TS message forwarding");
  note("vault forgery could not spoof origin and wrote only after explicit acceptance");
}

async function vaultIframeInertProbe() {
  assert(web, "web view ref missing");

  // The capture shim is installed main-frame-only, and even a deliberate
  // vault-shaped post from an iframe is dropped by frameInfo.isMainFrame.
  await loadVaultPage(VAULT_IFRAME_URL, "vault iframe host");
  let promptIndex = vaultPrompts.length;
  await expectNoVaultPrompt(promptIndex, "cross-origin iframe vault input", 1800);
  let status = await vaultStatus(VAULT_IFRAME_ORIGIN);
  assert(status.count === 0, `iframe vault input wrote an item ${JSON.stringify(status)}`);
  note("cross-origin iframe vault capture/forgery stayed inert");
}

async function vaultNonLoopbackRefusalProbe() {
  assert(web, "web view ref missing");

  // Non-loopback HTTP is refused even when the post is otherwise perfectly
  // vault-shaped. Inline HTML gives the probe that scheme/host without any
  // external network access.
  vaultInsecureVisible.set(true);
  await until(() => vaultInsecureProbeLoads > 0 && vaultInsecureWeb != null, "vault insecure-http webview load", 10000);
  let promptIndex = vaultPrompts.length;
  const insecureStateCount = vaultStates.length;
  const insecureErrorCount = vaultErrors.length;
  const insecureBridgeCount = bridgeMessages.length;
  const insecureView = vaultInsecureWeb;
  assert(insecureView, "vault insecure-http ref missing");
  const insecurePageOrigin = await evaluateIn<string>(insecureView, "location.origin", 1200);
  assert(insecurePageOrigin === "http://insecure-vault-fixture.invalid", `insecure vault fixture origin ${insecurePageOrigin}`);
  await evaluateIn<string>(insecureView, `window.nsh.postMessage(JSON.stringify({
  type: 'mybro:vaultSubmit',
  username: ${JSON.stringify(VAULT_FORGED_USER)},
  password: ${JSON.stringify(VAULT_FORGED_PASSWORD)}
  })); 'insecure vault post sent'`, 1200);
  await expectNoVaultPrompt(promptIndex, "non-loopback HTTP vault input");
  assert(vaultStates.length === insecureStateCount && vaultErrors.length === insecureErrorCount, "non-loopback HTTP vault input emitted a vault event");
  assert(bridgeMessages.length === insecureBridgeCount, "non-loopback HTTP vault input crossed generic message forwarding");
  vaultInsecureVisible.set(false);
  note("non-loopback HTTP vault capture stayed inert");
}

async function vaultIncognitoRefusalProbe() {
  assert(web, "web view ref missing");

  // Incognito drops the message at the native boundary: no prompt, no write,
  // no event. Diagnostics are wired precisely so an erroneous event or generic
  // forwarding leak fails instead of passing silently.
  vaultPrivateVisible.set(true);
  await until(() => vaultPrivateProbeLoads > 0 && vaultPrivateWeb != null, "vault incognito webview load", 10000);
  let promptIndex = vaultPrompts.length;
  const privateStateCount = vaultStates.length;
  const privateErrorCount = vaultErrors.length;
  const privateBridgeCount = bridgeMessages.length;
  const privateView = vaultPrivateWeb;
  assert(privateView, "vault incognito ref missing");
  const privateReady = await evaluateIn<string>(privateView, "window.vaultFixtureReady === true ? 'ready' : 'missing'", 3000);
  assert(privateReady === "ready", "vault incognito fixture did not initialize");
  await fillVaultFixture(privateView, VAULT_PRIVATE_USER, VAULT_PRIVATE_PASSWORD, "request");
  // Even a namespace whose colon is hidden as a JSON unicode escape must be
  // recognized as vault-shaped and consumed rather than forwarded inertly.
  await evaluateIn<string>(privateView, `(() => {
  const slash = String.fromCharCode(92);
  window.nsh.postMessage('{"type":"mybro' + slash + 'u003avaultSubmit","username":' + JSON.stringify(${JSON.stringify(VAULT_PRIVATE_USER)}) + ',"password":' + JSON.stringify(${JSON.stringify(VAULT_PRIVATE_PASSWORD)}) + '}');
  return 'escaped vault post sent';
  })()`, 1200);
  await expectNoVaultPrompt(promptIndex, "incognito vault input");
  assert(vaultStates.length === privateStateCount && vaultErrors.length === privateErrorCount, "incognito vault input emitted a vault event");
  assert(bridgeMessages.length === privateBridgeCount, "incognito vault input crossed generic message forwarding");
  let status = await vaultStatus(VAULT_PRIVATE_ORIGIN);
  assert(status.count === 0, `incognito vault input wrote an item ${JSON.stringify(status)}`);
  const privateFillPromptCount = vaultFillPrompts.length;
  const privateFillStateCount = vaultStates.length;
  const privateFillErrorCount = vaultErrors.length;
  privateView.vaultFill();
  await sleep(1200);
  assert(vaultFillPrompts.length === privateFillPromptCount, "incognito fill presented a confirmation picker");
  assert(vaultStates.length === privateFillStateCount && vaultErrors.length === privateFillErrorCount, "incognito fill emitted a vault event");
  assert(bridgeMessages.length === privateBridgeCount, "incognito fill crossed generic message forwarding");
  vaultPrivateVisible.set(false);
  note("incognito vault capture and fill fully inert");
}

async function vaultPendingCaptureDeathProbe() {
  assert(web, "web view ref missing");

  // A pending capture is scoped to the tab/origin and dies when the user
  // navigates away before the delayed prompt appears.
  await loadVaultPage(VAULT_HTTP_URL, "vault navigation-away login");
  let promptIndex = vaultPrompts.length;
  await evaluate<string>(`window.nsh.postMessage(JSON.stringify({
  type: 'mybro:vaultSubmit',
  username: ${JSON.stringify(VAULT_FORGED_USER)},
  password: ${JSON.stringify(VAULT_FORGED_PASSWORD)}
  })); 'pending vault forgery posted'`);
  web.load({ src: contentProbeUrl("vault-away") });
  await expectNoVaultPrompt(promptIndex, "navigation-away vault pending", 1800);
  let status = await vaultStatus(VAULT_HTTP_ORIGIN);
  assert(status.count === 0, `navigation-away vault input wrote an item ${JSON.stringify(status)}`);
  note("navigation away destroyed pending vault credential");
}

async function vaultFinalRefusalProbe() {
  assert(web, "web view ref missing");

  for (const origin of VAULT_ORIGINS) await resetVaultOrigin(origin);
  assertVaultFixtureSecretsStayNative();
  note("vault observable boundary contained no fixture passwords");
}

// vaultProbes orchestrates the scenario order exactly as the original
// linear flow did; the reset preamble above the calls is shared setup.
async function vaultProbes() {
  assert(web, "web view ref missing");
  for (const origin of VAULT_ORIGINS) await resetVaultOrigin(origin);
  vaultPrompts.length = 0;
  vaultStates.length = 0;
  vaultErrors.length = 0;

  await vaultHttpsCaptureSaveProbe();
  await vaultIdenticalCredentialProbe();
  await vaultChangedPasswordUpdateProbe();
  await vaultExactOriginFillProbe();
  await vaultCancelledFillProbe();
  await vaultExactOriginSeparationProbe();
  await vaultWrongOriginFillProbe();
  await vaultPendingNavigationFillProbe();
  await vaultNoMatchFeedbackProbe();
  await vaultMultiAccountFillProbe();
  await vaultHeuristicUsernameProbe();
  await vaultNeverSaveProbe();
  await vaultForgeryProbe();
  await vaultIframeInertProbe();
  await vaultNonLoopbackRefusalProbe();
  await vaultIncognitoRefusalProbe();
  await vaultPendingCaptureDeathProbe();
  await vaultFinalRefusalProbe();
}

async function shellFileNavigationProbes() {
  assert(web, "web view ref missing");
  // Final navigation-policy probes run after every counted html fixture.
  // Browser chrome itself must still be able to open about:blank and local
  // files, while a page cannot turn itself into a file: document.
  web.load({ src: "about:blank" });
  const blankLocation = await evaluateUntil<string>("location.href", (url) => url === "about:blank", "about:blank shell load", 5000);
  assert(blankLocation === "about:blank", `about:blank location ${blankLocation}`);
  note("about blank shell load still works");
  try {
    await evaluate<string>("location.href = 'file:///tmp/mybro-webview-file-test.html'; 'scripted file navigation requested'", 1000);
  } catch {
    // A cancelled navigation may interrupt the evaluation reply.
  }
  await sleep(700);
  assert((await evaluate<string>("location.href")) === "about:blank", "page-initiated file: navigation escaped about:blank");
  note("page-initiated file navigation blocked");
  web.load({ src: FILE_URL });
  const fileLocation = await evaluateUntil<string>("location.href", (url) => url === FILE_URL, "shell-initiated file load", 5000);
  assert(fileLocation === FILE_URL, `shell file location ${fileLocation}`);
  note("shell-initiated file load preserved");
  await evaluate<string>("window.fileReloadMarker = true; 'reload marker set'");
  web.reload();
  const reloaded = await evaluateUntil<boolean>("window.fileReloadMarker !== true", (cleared) => cleared === true, "shell-initiated file reload", 5000);
  assert(reloaded === true, "shell file reload did not replace the document");
  note("shell file reload preserved");
  web.load({ src: "about:blank" });
  await evaluateUntil<string>("location.href", (url) => url === "about:blank", "about:blank before file history return", 5000);
  web.goBack();
  const historyFileLocation = await evaluateUntil<string>("location.href", (url) => url === FILE_URL, "file history return", 5000);
  assert(historyFileLocation === FILE_URL, `file history location ${historyFileLocation}`);
  note("file back navigation preserved");

}

type BlockingProbeResult = {
  mode: string;
  done: boolean;
  controlEvent: string;
  blockedEvent: string;
  downloadedEvent: string;
  controlSeen: boolean;
  blockedSeen: boolean;
  downloadedSeen: boolean;
  entries: string[];
  probeError?: string;
};

async function blockingProbeResult(view: MyBroWebViewRef, mode: string): Promise<BlockingProbeResult> {
  return evaluateUntilIn<BlockingProbeResult>(
    view,
    "window.blockingProbe",
    (value) => value?.done === true && value.mode === mode,
    `content-blocking probe ${mode}`,
    10000,
  );
}

function assertBlockingProbe(result: BlockingProbeResult, blocked: boolean, label: string) {
  assert(!result.probeError, `${label} probe page error ${result.probeError}`);
  assert(result.controlEvent === "load", `${label} control image event ${result.controlEvent}; entries ${JSON.stringify(result.entries)}`);
  assert(result.controlSeen === true, `${label} control image did not reach the local server; entries ${JSON.stringify(result.entries)}`);
  if (blocked) {
    assert(result.blockedEvent === "error", `${label} canary image event ${result.blockedEvent}; entries ${JSON.stringify(result.entries)}`);
    assert(result.blockedSeen === false, `${label} canary reached the local server despite blocking; entries ${JSON.stringify(result.entries)}`);
    assert(result.downloadedEvent === "error", `${label} downloaded-rules canary image event ${result.downloadedEvent}; entries ${JSON.stringify(result.entries)}`);
    assert(result.downloadedSeen === false, `${label} downloaded-rules canary reached the local server despite blocking; entries ${JSON.stringify(result.entries)}`);
  } else {
    assert(result.blockedEvent === "load", `${label} unblocked canary image event ${result.blockedEvent}; entries ${JSON.stringify(result.entries)}`);
    assert(result.blockedSeen === true, `${label} unblocked canary did not reach the local server; entries ${JSON.stringify(result.entries)}`);
    assert(result.downloadedEvent === "load", `${label} unblocked downloaded-rules canary image event ${result.downloadedEvent}; entries ${JSON.stringify(result.entries)}`);
    assert(result.downloadedSeen === true, `${label} unblocked downloaded-rules canary did not reach the local server; entries ${JSON.stringify(result.entries)}`);
  }
}

async function contentBlockingProbes() {
  assert(firstBlockingWeb, "first content-blocking probe web view ref missing");
  assert(privateWeb, "incognito content-blocking probe web view ref missing");
  const outcome = await harnessUpdate;
  assert(outcome.state === "updated", `harness rules update did not succeed: ${JSON.stringify(outcome.state === "failed" ? outcome.error : outcome.state)}`);
  if (outcome.state === "updated") {
    assert(outcome.metadata.outputRules >= 2, `fixture conversion output ${outcome.metadata.outputRules}`);
    assert((outcome.metadata.skipped.cosmetic ?? 0) === 1, `fixture cosmetic skip count ${JSON.stringify(outcome.metadata.skipped)}`);
    assert((outcome.metadata.skipped["option:important"] ?? 0) === 1, `fixture important skip count ${JSON.stringify(outcome.metadata.skipped)}`);
    note(`localhost fixture list converted+compiled: ${outcome.metadata.outputRules} rules, ${outcome.metadata.blockSourceRules} blocks, ${outcome.metadata.exceptionSourceRules} exceptions`);
  }
  const [first, incognito] = await Promise.all([
    blockingProbeResult(firstBlockingWeb, "first"),
    blockingProbeResult(privateWeb, "incognito"),
  ]);
  assertBlockingProbe(first, true, "first-tab");
  assert(firstBlockingNavStates.some((state) => state.prewarmAdopted === true), `first content-blocking probe did not adopt the prewarmed webview: ${JSON.stringify(firstBlockingNavStates)}`);
  note("first tab bundled+downloaded canaries never reached local tracker from prewarmed webview");
  assertBlockingProbe(incognito, true, "incognito");
  note("incognito bundled+downloaded canaries never reached local tracker");

  firstBlockingWeb.setContentBlocking(false);
  firstBlockingWeb.load({ src: contentProbeUrl("first-off") });
  const disabled = await blockingProbeResult(firstBlockingWeb, "first-off");
  assertBlockingProbe(disabled, false, "disabled");
  note("content-blocking removal allowed canary after ordered reload");

  firstBlockingWeb.setContentBlocking(true);
  firstBlockingWeb.load({ src: contentProbeUrl("first-on") });
  const reenabled = await blockingProbeResult(firstBlockingWeb, "first-on");
  assertBlockingProbe(reenabled, true, "re-enabled");
  note("content-blocking reattach blocked canary after ordered reload");

  firstBlockingWeb.load({ src: contentProbeUrl("firstparty", "localhost") });
  const firstParty = await blockingProbeResult(firstBlockingWeb, "firstparty");
  assertBlockingProbe(firstParty, false, "first-party");
  note("third-party-only rules left first-party canary loadable");

  // A failed update must never remove the working ruleset: fetch a document
  // that is not a filter list, watch the update fail, then prove both
  // canaries are still blocked after a fresh navigation.
  const failedOutcome = await updateContentBlockingRules({
    sourceUrl: "http://127.0.0.1:18080/probe",
  });
  assert(failedOutcome.state === "failed", `invalid update unexpectedly succeeded: ${JSON.stringify(failedOutcome.state)}`);
  firstBlockingWeb.load({ src: contentProbeUrl("first-after-failed-update") });
  const afterFailure = await blockingProbeResult(firstBlockingWeb, "first-after-failed-update");
  assertBlockingProbe(afterFailure, true, "after-failed-update");
  note("failed update kept bundled+downloaded blocking fully in effect");
}

async function targetBlankAndBridgeProbes() {
  assert(web, "web view ref missing");
  html.set(targetHtml());
  await expectLoad(3);
  const beforeBlank = await evaluate<string>("location.href");
  const link = await center("blank");
  const popupEventsBeforeBlank = popupWindows.length;
  web.sendInput({ type: "click", x: link.x, y: link.y });
  await until(() => newTabs.length > 0, "openInNewTab event");
  assert(popupWindows.length === popupEventsBeforeBlank, "plain target=_blank reached createWebView instead of only decidePolicy/openInNewTab");
  assert(newTabs[0]?.url === TARGET_URL, `openInNewTab url ${newTabs[0]?.url}`);
  assert(newTabs[0]?.modifiers.command === false && newTabs[0]?.modifiers.shift === false && newTabs[0]?.modifiers.option === false && newTabs[0]?.modifiers.control === false, `unexpected modifiers ${JSON.stringify(newTabs[0]?.modifiers)}`);
  const afterBlank = await evaluate<string>("location.href");
  assert(afterBlank === beforeBlank, `target=_blank navigated the source page: ${beforeBlank} -> ${afterBlank}`);
  const targetTab = tabIdWithUrl(TARGET_URL);
  assert(targetTab, "target=_blank did not open a tab through production wiring");
  assert(activePanel() === panelKey(targetTab), "plain target=_blank click did not open in the foreground");
  note("target blank captured+opened, no createWebView popup");

  const middleDispatch = await evaluate<boolean>(`document.getElementById('middle').dispatchEvent(new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }))`);
  assert(middleDispatch === false, "middle-click auxclick was not preventDefaulted by the remaining bridge");
  await until(() => tabIdWithUrl(MIDDLE_URL) != null, "middle-click background tab");
  const middleTab = tabIdWithUrl(MIDDLE_URL);
  assert(middleTab, "middle click did not open a tab through production wiring");
  assert(activePanel() !== panelKey(middleTab), "middle click did not stay in the background");
  note("middle click bridge opened background tab");

  // nested-blank, the target=_blank tab and that middle click have exactly
  // filled the shared native three-per-ten-second window-creation budget.
  // Forge five more open-tab bridge messages: because they are page input,
  // none may cross into TypeScript tab creation until the window ages.
  await evaluate<string>(`for (let index = 0; index < 5; index += 1) {
    window.nsh.postMessage(JSON.stringify({ type: 'mybro:open-tab', url: 'https://example.com/forged-tab-' + index }));
  }
  'forged open-tab burst sent'`);
  await sleep(700);
  const forgedTabs = Object.values(tabs()).filter((tab) => tab.url.includes("forged-tab-"));
  assert(forgedTabs.length === 0, `forged open-tab burst created ${forgedTabs.length} tabs`);
  note("five forged open-tab bridge messages refused by shared window burst");

}

// Wait for the test driver to invoke the real page context menu and choose
// the production item, then independently verify the reported file by reading
// it through the paste grant driven by the test runner.
async function pdfSaveProbe() {
  pdfSavedEvents.length = 0;
  pdfFailedEvents.length = 0;
  pdfVerification.set("");
  pdfStage.set("menu-ready");
  await until(() => pdfSavedEvents.length + pdfFailedEvents.length > 0, "PDF save terminal event", 10000);
  if (pdfFailedEvents.length) throw new Error(`PDF save failed: ${pdfFailedEvents[0].message}`);
  assert(pdfSavedEvents.length === 1, `PDF save events ${JSON.stringify(pdfSavedEvents)}`);
  const savedPdf = pdfSavedEvents[0];
  assert(savedPdf.title === "PDF Save Probe", `PDF title ${savedPdf.title}`);
  assert(savedPdf.filename === "PDF Save Probe.pdf", `PDF filename ${savedPdf.filename}`);
  assert(/\/downloads\/[0-9a-f-]{36}\/PDF Save Probe\.pdf$/.test(savedPdf.path), `unexpected PDF path ${savedPdf.path}`);
  assert(typeof savedPdf.bytes === "number" && savedPdf.bytes > 0, `PDF byte count ${savedPdf.bytes}`);
  pdfProbePath.set(savedPdf.path);
  pdfVerification.set("waiting");
  try {
    await until(() => pdfVerification().startsWith("ok:"), "pasted PDF file verification", 15000);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}; paste verification state ${pdfVerification()}`);
  }
  await sleep(150);
  assert(pdfSavedEvents.length === 1 && pdfFailedEvents.length === 0, `PDF events were not exactly one success: ${JSON.stringify({ saved: pdfSavedEvents, failed: pdfFailedEvents })}`);
  note(`pdf context menu ${savedPdf.bytes} bytes magic verified`);
}

async function loadNotificationProbePage(url: string, label: string) {
  assert(web, "web view ref missing");
  const before = loads;
  web.load({ src: url });
  await until(() => loads > before, label, 10000);
  await sleep(200);
}

function showDiagnostic(title: string) {
  return webNotificationDiagnostics().find((entry) => entry.action === "show" && entry.title === title);
}

async function createTaggedReplacementProbe() {
  simulateHostNotificationPosting = true;
  await evaluate<string>(`(() => {
    window.notificationProbe.events = [];
    const first = new Notification('tag one', { tag: 'shared-tag', silent: true });
    first.onshow = () => window.notificationProbe.events.push('tag-one:show');
    first.onclose = () => window.notificationProbe.events.push('tag-one:close');
    first.onerror = () => window.notificationProbe.events.push('tag-one:error');
    window.notificationProbe.tagOne = first;
    return 'tag one created';
  })()`);
  await evaluateUntil<string[]>(
    "window.notificationProbe.events",
    (events) => events.includes("tag-one:show"),
    "simulated first tagged notification show",
  );
  await evaluate<string>(`(() => {
    const second = new Notification('tag two', { tag: 'shared-tag', silent: true });
    second.onshow = () => window.notificationProbe.events.push('tag-two:show');
    second.onclose = () => window.notificationProbe.events.push('tag-two:close');
    second.onerror = () => window.notificationProbe.events.push('tag-two:error');
    window.notificationProbe.tagTwo = second;
    return 'tag two created';
  })()`);
  const events = await evaluateUntil<string[]>(
    "window.notificationProbe.events",
    (value) => value.includes("tag-one:close") && value.includes("tag-two:show"),
    "tag replacement close and show events",
  );
  assert(events.indexOf("tag-one:close") < events.indexOf("tag-two:show"), `tag replacement ordering ${JSON.stringify(events)}`);
  const firstDiagnostic = showDiagnostic("tag one");
  assert(firstDiagnostic, "first tagged notification diagnostic missing");
  await until(
    () => webNotificationDiagnostics().some((entry) => entry.action === "close" && entry.hostId === firstDiagnostic.hostId),
    "tag replacement host close diagnostic",
  );
  note("same-tag notification replaced with close event");
}

async function rateLimitProbe() {
  await evaluate<string>(`(() => {
    window.notificationProbe.events = [];
    for (const title of ['rate one', 'rate two', 'rate three']) {
      const notification = new Notification(title, { silent: true });
      notification.onshow = () => window.notificationProbe.events.push(title + ':show');
      notification.onclose = () => window.notificationProbe.events.push(title + ':close');
      notification.onerror = () => window.notificationProbe.events.push(title + ':error');
      if (title === 'rate one') window.notificationProbe.rateOne = notification;
    }
    return 'rate window notifications created';
  })()`);
  await evaluateUntil<string[]>(
    "window.notificationProbe.events",
    (events) => ["rate one:show", "rate two:show", "rate three:show"].every((event) => events.includes(event)),
    "three admitted rate-window notifications",
  );
  const rateTwo = showDiagnostic("rate two");
  const rateThree = showDiagnostic("rate three");
  assert(rateTwo && rateThree, "live rate-window host diagnostics missing");
  rateLiveHostIds = [rateTwo.hostId, rateThree.hostId];
  const beforeFourth = webNotificationDiagnostics().length;
  await evaluate<string>(`(() => {
    const fourth = new Notification('rate four', { silent: true });
    fourth.onshow = () => window.notificationProbe.events.push('rate four:show');
    fourth.onerror = (event) => window.notificationProbe.events.push('rate four:error:' + (event.message || ''));
    return 'fourth created';
  })()`);
  const events = await evaluateUntil<string[]>(
    "window.notificationProbe.events",
    (value) => value.some((event) => event.startsWith("rate four:error:")),
    "fourth notification rate-limit error",
  );
  assert(events.some((event) => event.includes("rate limit")), `rate-limit error events ${JSON.stringify(events)}`);
  assert(!events.includes("rate four:show"), `rate-limited notification showed: ${JSON.stringify(events)}`);
  await sleep(200);
  const newDiagnostics = webNotificationDiagnostics().slice(0, webNotificationDiagnostics().length - beforeFourth);
  assert(!newDiagnostics.some((entry) => entry.title === "rate four"), `rate-limited notification reached host diagnostics ${JSON.stringify(newDiagnostics)}`);
  await evaluate<string>("window.notificationProbe.rateOne.close(); 'rate one close requested'");
  await evaluateUntil<string[]>(
    "window.notificationProbe.events",
    (value) => value.includes("rate one:close"),
    "explicit notification close event",
  );
  note("notification rate limit dropped fourth and close reached host path");
}

async function deniedNotificationProbe() {
  await loadNotificationProbePage(DENIED_NOTIFICATION_URL, "denied notification probe load");
  const before = webNotificationDiagnostics().length;
  const initial = await evaluate(`(() => ({
    secure: window.isSecureContext,
    permission: Notification.permission,
  }))()`);
  assert(initial.secure === true, `deny.localhost probe unexpectedly insecure ${JSON.stringify(initial)}`);
  assert(initial.permission === "default", `denied probe initial permission ${JSON.stringify(initial)}`);
  await evaluate<string>(`(() => {
    window.notificationProbe = { deniedPermission: '' };
    Notification.requestPermission((value) => { window.notificationProbe.deniedPermission = 'callback:' + value; })
      .then((value) => { window.notificationProbe.deniedPermission += '|promise:' + value; });
    return 'deny permission requested';
  })()`);
  const outcome = await evaluateUntil<string>(
    "window.notificationProbe.deniedPermission",
    (value) => value.includes("promise:"),
    "notification permission denial",
    6000,
  );
  assert(outcome.includes("callback:denied") && outcome.includes("promise:denied"), `denied permission outcome ${outcome}`);
  assert((await evaluate<string>("Notification.permission")) === "denied", "static permission did not become denied");
  await evaluate<string>("new Notification('denied hidden'); 'denied notification constructed'");
  await sleep(250);
  assert(webNotificationDiagnostics().length === before, "denied notification reached host diagnostics");
  note("notification permission prompt denial stayed silent");

  const deniedOrigin = "http://deny.localhost:18080";
  await until(
    () => sitePermissionSnapshot()[deniedOrigin]?.notification === "deny",
    "denied notification decision persistence event",
  );
  assert(sitePermissionEvents.filter((event) => event.origin === deniedOrigin && event.kind === "notification").length === 1, `denied permission event payload ${JSON.stringify(sitePermissionEvents)}`);

  permissionProbeVisible.set(true);
  await until(() => permissionProbeLoads > 0 && permissionProbeWeb != null, "second denied-origin permission webview load", 10000);
  assert(permissionProbeWeb, "second permission webview ref missing");
  await evaluateIn<string>(permissionProbeWeb, `(() => {
    window.notificationProbe = { memoryPermission: '' };
    Notification.requestPermission()
      .then((value) => { window.notificationProbe.memoryPermission = value; });
    return 'memory permission requested';
  })()`);
  const memoryOutcome = await evaluateUntilIn<string>(
    permissionProbeWeb,
    "window.notificationProbe.memoryPermission",
    (value) => value === "denied" || value === "granted",
    "second webview denied permission memory",
    6000,
  );
  assert(memoryOutcome === "denied", `second webview permission memory outcome ${memoryOutcome}`);
  await sleep(250);
  assert(sitePermissionEvents.filter((event) => event.origin === deniedOrigin && event.kind === "notification").length === 1, `second webview re-prompted or re-emitted denied permission ${JSON.stringify(sitePermissionEvents)}`);
  permissionProbeVisible.set(false);
  note("denied notification decision reached a second webview without another prompt");
}

async function insecureNotificationProbe() {
  await loadNotificationProbePage(INSECURE_NOTIFICATION_URL, "insecure notification probe load");
  await until(
    () => rateLiveHostIds.every((hostId) => webNotificationDiagnostics().some((entry) => entry.action === "close" && entry.hostId === hostId)),
    "navigation close diagnostics for live notifications",
  );
  note("navigation closed live notifications through host path");
  const before = webNotificationDiagnostics().length;
  const initial = await evaluate(`(() => ({
    secure: window.isSecureContext,
    permission: Notification.permission,
    dispatch: typeof window.__mybroNotifDispatch,
  }))()`);
  assert(initial.secure === false, `localhost. probe unexpectedly secure ${JSON.stringify(initial)}`);
  assert(initial.permission === "denied", `insecure notification permission ${JSON.stringify(initial)}`);
  await evaluate<string>(`(() => {
    window.notificationProbe = {};
    window.notificationProbe.insecurePermission = '';
    Notification.requestPermission((value) => { window.notificationProbe.insecurePermission = 'callback:' + value; })
      .then((value) => { window.notificationProbe.insecurePermission += '|promise:' + value; });
    new Notification('insecure hidden');
    return 'insecure notification requested';
  })()`);
  const outcome = await evaluateUntil<string>(
    "window.notificationProbe.insecurePermission",
    (value) => value.includes("promise:"),
    "insecure notification permission denial",
  );
  assert(outcome.includes("callback:denied") && outcome.includes("promise:denied"), `insecure permission outcome ${outcome}`);
  await sleep(200);
  assert(webNotificationDiagnostics().length === before, "insecure notification reached host diagnostics");
  note("insecure localhost. context auto-denied without host post");
}

async function incognitoPermissionMemoryProbe() {
  // Seed the trusted snapshot as a normal-site decision, then deliberately
  // hand that snapshot to the private probe as a defense-in-depth test. The
  // harness environment marks this loopback origin as an automatic denial;
  // reading the seeded allow would incorrectly answer granted instead.
  rememberSitePermission(PRIVATE_NOTIFICATION_ORIGIN, "notification", "allow");
  privatePermissionProbeVisible.set(true);
  await until(() => privatePermissionProbeLoads > 0 && privatePermissionWeb != null, "private permission webview load", 10000);
  assert(privatePermissionWeb, "private permission webview ref missing");
  await evaluateIn<string>(privatePermissionWeb, `(() => {
    window.notificationProbe = { permission: '' };
    Notification.requestPermission()
      .then((value) => { window.notificationProbe.permission = value; });
    return 'private permission requested';
  })()`);
  const outcome = await evaluateUntilIn<string>(
    privatePermissionWeb,
    "window.notificationProbe.permission",
    (value) => value === "granted" || value === "denied",
    "private permission outcome",
    6000,
  );
  assert(outcome === "denied", `incognito read persistent notification memory: ${outcome}`);
  await sleep(250);
  assert(privateSitePermissionEvents.length === 0, `incognito emitted persistent permission events ${JSON.stringify(privateSitePermissionEvents)}`);
  assert(!sitePermissionEvents.some((event) => event.origin === PRIVATE_NOTIFICATION_ORIGIN), `incognito wrote a normal-site permission event ${JSON.stringify(sitePermissionEvents)}`);
  assert(sitePermissionSnapshot()[PRIVATE_NOTIFICATION_ORIGIN]?.notification === "allow", "incognito prompt overwrote the seeded normal-site memory");
  privatePermissionProbeVisible.set(false);
  note("incognito notification permission neither read nor wrote persistent memory");
}

// ——— best-effort close protection probes ———
//
// Popups have no evaluate channel, so every popup fixture reports through
// document.title heartbeats ("MYBRO cp-<label> hb=<n> <flags>"). The flags
// prove handler execution; a continuing heartbeat proves the document lives.

function cpLatestTitle(id: number): string {
  const titles = popupWindows.filter((event) => event.id === id && event.phase === "title").map((event) => event.title ?? "");
  return titles[titles.length - 1] ?? "";
}

function cpHeartbeat(id: number): number {
  const match = / hb=(\d+)/.exec(cpLatestTitle(id));
  return match ? Number(match[1]) : 0;
}

const cpCreations: number[] = [];

async function cpBudgetGate() {
  // The shared window-creation budget admits three popups per ten seconds;
  // close-protection probes pace themselves instead of tripping it.
  for (;;) {
    const now = Date.now();
    const recent = cpCreations.filter((at) => now - at < 10_000);
    if (recent.length < 3) break;
    await sleep(10_300 - (now - recent[0]));
  }
  cpCreations.push(Date.now());
}

async function cpOpen(label: string, kind: string): Promise<{ id: number; url: string }> {
  await cpBudgetGate();
  popupGesture();
  const opened = await evaluate<{ opened: boolean; url: string }>(`window.openClosePopup(${JSON.stringify(label)}, ${JSON.stringify(kind)})`);
  assert(opened.opened, `close-probe popup ${label} did not open`);
  await until(() => popupWindows.some((event) => event.phase === "open" && event.url === opened.url), `cp ${label} open event`);
  const openEvent = popupWindows.find((event) => event.phase === "open" && event.url === opened.url);
  assert(openEvent, `cp ${label} open record missing`);
  await until(() => cpHeartbeat(openEvent.id) >= 1, `cp ${label} first heartbeat`);
  return { id: openEvent.id, url: opened.url };
}

function cpProbeEvents(id: number, phase: string): number {
  return popupWindows.filter((event) => event.id === id && event.phase === phase).length;
}

async function cpAssertAlive(id: number, label: string) {
  const before = cpHeartbeat(id);
  assert(before >= 1, `cp ${label} had no heartbeat to compare`);
  await until(() => cpHeartbeat(id) > before, `cp ${label} heartbeat advance after Stay`, 3000);
}

// one full protected-popup cycle: close press, confirmation, Stay, proof of
// life, second close press, Leave, teardown. flag, when given, is the
// heartbeat marker proving the page-side handler actually executed.
async function cpProtectedCycle(label: string, kind: string, flag?: string) {
  assert(web, "web view ref missing");
  const { id } = await cpOpen(label, kind);
  web.closePopup(id);
  await until(() => cpProbeEvents(id, "closeconfirm") === 1, `cp ${label} close confirmation`);
  assert(cpProbeEvents(id, "close") === 0, `cp ${label} closed before its confirmation was answered`);
  if (flag) await until(() => cpLatestTitle(id).includes(flag), `cp ${label} handler execution flag`);
  web.answerPopupClose(id, false);
  await sleep(400);
  assert(cpProbeEvents(id, "close") === 0, `cp ${label} closed despite Stay`);
  await cpAssertAlive(id, label);
  web.closePopup(id);
  await until(() => cpProbeEvents(id, "closeconfirm") === 2, `cp ${label} second close confirmation`);
  web.answerPopupClose(id, true);
  await until(() => cpProbeEvents(id, "close") === 1, `cp ${label} close after Leave`);
}

async function closeProtectionProbes() {
  assert(web, "web view ref missing");
  // the popup opener page was replaced long ago; load it again for the probes.
  // The error-page legs disabled the fixture html prop so their explicit retry
  // navigations matched production. Re-enable that fixture-only prop only now,
  // after popupHtml is already the value it will apply.
  const loadsBeforeOpener = loads;
  html.set(popupHtml());
  fixtureHtmlEnabled.set(true);
  await until(() => loads > loadsBeforeOpener, "close-probe opener reload");
  await sleep(200);
  assert((await evaluate<boolean>("typeof window.openClosePopup === 'function'")) === true, "close-probe opener did not initialize");

  // 1. no handler: the probe answers fast and the popup closes without any confirmation
  {
    const { id } = await cpOpen("fast", "none");
    const started = Date.now();
    web.closePopup(id);
    await until(() => cpProbeEvents(id, "close") === 1, "cp fast close");
    const elapsed = Date.now() - started;
    assert(cpProbeEvents(id, "closeconfirm") === 0, "unprotected popup still showed a confirmation");
    assert(elapsed < 2500, `unprotected popup close took ${elapsed}ms`);
    note(`unprotected popup closed in ${elapsed}ms without confirmation`);
  }

  // 2. preventDefault detection + repeated close presses coalesce into one confirmation
  {
    const { id } = await cpOpen("pd", "preventdefault");
    web.closePopup(id);
    web.closePopup(id);
    web.closePopup(id);
    await until(() => cpProbeEvents(id, "closeconfirm") === 1, "cp pd close confirmation");
    await sleep(300);
    assert(cpProbeEvents(id, "closeconfirm") === 1, `repeated close presses showed ${cpProbeEvents(id, "closeconfirm")} confirmations`);
    assert(cpProbeEvents(id, "closeprobe") === 1, `repeated close presses started ${cpProbeEvents(id, "closeprobe")} probes`);
    await until(() => cpLatestTitle(id).includes("pd"), "cp pd handler execution flag");
    note("preventDefault detected; repeated close presses coalesced");
    web.answerPopupClose(id, false);
    await sleep(400);
    assert(cpProbeEvents(id, "close") === 0, "cp pd closed despite Stay");
    await cpAssertAlive(id, "pd");
    note("Stay left the protected popup alive");
    web.closePopup(id);
    await until(() => cpProbeEvents(id, "closeconfirm") === 2, "cp pd second confirmation");
    web.answerPopupClose(id, true);
    await until(() => cpProbeEvents(id, "close") === 1, "cp pd close after Leave");
    note("Leave closed the protected popup");
  }

  // 3. returnValue assignment detection
  await cpProtectedCycle("rv", "returnvalue", "rv");
  note("returnValue assignment detected; full Stay/Leave cycle clean");

  // 4. attribute handler returning a string detection
  await cpProtectedCycle("attr", "attrstring", "attr");
  note("attribute return string detected; full Stay/Leave cycle clean");

  // 5. same-origin iframe cancellation aggregates into the popup's verdict
  {
    const { id } = await cpOpen("frame", "frame");
    await until(() => cpLatestTitle(id).includes("frameready"), "cp frame iframe script execution");
    web.closePopup(id);
    await until(() => cpProbeEvents(id, "closeconfirm") === 1, "cp frame close confirmation");
    // the frame's own handler ran inside the probe recursion and reported back
    await until(() => cpLatestTitle(id).includes("framecancel"), "cp frame framecancel flag");
    note("same-origin iframe beforeunload aggregated");
    web.answerPopupClose(id, true);
    await until(() => cpProbeEvents(id, "close") === 1, "cp frame close after Leave");
  }

  // 6. navigation started inside beforeunload is cancelled by the close guard:
  // the document survives the whole exchange with its heartbeats intact
  {
    const { id } = await cpOpen("nav", "navigate");
    web.closePopup(id);
    await until(() => cpProbeEvents(id, "closeconfirm") === 1, "cp nav close confirmation");
    await until(() => cpLatestTitle(id).includes("navtry"), "cp nav handler execution flag");
    web.answerPopupClose(id, false);
    await cpAssertAlive(id, "nav");
    assert((await Promise.resolve(cpLatestTitle(id))).includes("hb="), "cp nav title malformed");
    // about:blank would have committed instantly had the guard missed it;
    // the continuing original heartbeat is the proof of cancellation
    note("navigation during beforeunload cancelled by the guard");
    web.closePopup(id);
    await until(() => cpProbeEvents(id, "closeconfirm") === 2, "cp nav second confirmation");
    web.answerPopupClose(id, true);
    await until(() => cpProbeEvents(id, "close") === 1, "cp nav close after Leave");
  }

  // 7. alert/confirm/prompt inside beforeunload never appear; they auto-complete
  {
    const { id } = await cpOpen("dlg", "dialogs");
    web.closePopup(id);
    // if any dialog sheeted instead of auto-completing, the handler would
    // block and neither the flags nor the confirmation would ever arrive
    await until(() => cpProbeEvents(id, "closeconfirm") === 1, "cp dlg close confirmation", 4000);
    await until(() => cpLatestTitle(id).includes("alertdone"), "cp dlg alert autocompleted");
    assert(cpLatestTitle(id).includes("confirmfalse"), `cp dlg confirm answer ${cpLatestTitle(id)}`);
    assert(cpLatestTitle(id).includes("promptnull"), `cp dlg prompt answer ${cpLatestTitle(id)}`);
    note("alert/confirm/prompt inside beforeunload auto-completed without UI");
    web.answerPopupClose(id, true);
    await until(() => cpProbeEvents(id, "close") === 1, "cp dlg close after Leave");
  }

  // 8. a hung handler cannot wedge the close: the native timeout fails open.
  // the fixture busy-loops two seconds; the close must land well before that.
  {
    const { id } = await cpOpen("hang", "hang");
    const started = Date.now();
    web.closePopup(id);
    await until(() => cpProbeEvents(id, "close") === 1, "cp hang close through timeout", 4000);
    const elapsed = Date.now() - started;
    assert(elapsed < 1800, `hung handler close took ${elapsed}ms (timeout did not fire)`);
    assert(cpProbeEvents(id, "closeconfirm") === 0, "hung handler still showed a confirmation");
    note(`hung handler closed in ${elapsed}ms through the native timeout`);
    // the busy loop keeps the content process occupied briefly after teardown;
    // give it back before the tab-level probes need evaluation again
    await sleep(2200);
  }

  note("popup close protection probes complete");
}

async function closeFlowIntegrationProbes() {
  // The TS close-flow state machine against the real native probe: the harness
  // webview is registered as a live ref of the seeded integration tab, and the
  // confirmation seam is harness-controlled instead of the AlertDialog.
  assert(web, "web view ref missing");
  webRefs.set(SOURCE_TAB_ID, web);
  try {
    // unprotected page: window close resolves without any confirmation
    await evaluate<string>("window.__cpHandler && window.removeEventListener('beforeunload', window.__cpHandler); window.__cpHandler = null; 'disarmed'");
    let closes = 0;
    let confirms = 0;
    setCloseFlowHooksForTests({ confirm: async () => { confirms += 1; return true; } });
    requestWindowClose("main", () => { closes += 1; });
    await until(() => closes === 1, "unprotected window close final action", 4000);
    assert(confirms === 0, `unprotected window close still confirmed ${confirms}x`);
    note("closeflow unprotected window close resolved without confirmation");

    // protected page + Leave: one aggregate confirmation, then the final action
    await evaluate<string>(`if (!window.__cpHandler) { window.__cpHandler = function(e){ e.preventDefault(); }; window.addEventListener('beforeunload', window.__cpHandler); } 'armed'`);
    closes = 0;
    let confirmCounts: number[] = [];
    setCloseFlowHooksForTests({ confirm: async (count) => { confirmCounts.push(count); return true; } });
    requestWindowClose("main", () => { closes += 1; });
    await until(() => closes === 1, "protected window close final action after Leave", 4000);
    assert(confirmCounts.length === 1 && confirmCounts[0] === 1, `window close confirmations ${JSON.stringify(confirmCounts)}`);
    note("closeflow protected window close confirmed once and closed after Leave");

    // protected page + Stay: no final action, the document survives, and a
    // later close request starts a fresh probe rather than wedging
    closes = 0;
    confirmCounts = [];
    setCloseFlowHooksForTests({ confirm: async (count) => { confirmCounts.push(count); return false; } });
    requestWindowClose("main", () => { closes += 1; });
    await until(() => confirmCounts.length === 1, "window close confirmation shown", 4000);
    await sleep(400);
    assert(closes === 0, "window close final action fired despite Stay");
    const alive = await evaluate<string>("typeof window.addEventListener");
    assert(alive === "function", "document did not survive Stay");
    // repeated same-window close requests coalesce while a decision is
    // pending; a quit requested during that close is deferred until the
    // window operation settles, because quitting is broader than closing one
    // window and must not silently disappear.
    confirmCounts = [];
    let altCloses = 0;
    let deferredQuits = 0;
    setCloseFlowHooksForTests({ confirm: async () => true });
    requestWindowClose("main", () => { closes += 1; });
    requestWindowClose("main", () => { altCloses += 1; });
    handleQuitRequest(() => { deferredQuits += 1; }, () => { altCloses += 1; });
    await until(() => closes === 1, "coalesced window close final action", 4000);
    assert(altCloses === 0, `coalesced same-window close ran extra final actions ${altCloses}`);
    await until(() => deferredQuits === 1, "deferred quit final action", 4000);
    assert(altCloses === 0, `deferred quit ran cancellation or an extra close ${altCloses}`);
    note("closeflow Stay survived; same-window closes coalesced and quit deferred");

    // navigation invalidation: a navigation landing mid-probe fails the close
    // open rather than asking about a document already leaving. the handler
    // busy-waits so the probe is still in flight when invalidation arrives;
    // its late protected answer must then be discarded with the dead entry.
    await evaluate<string>(`window.__cpHandler = function(e){ var end = Date.now() + 400; while (Date.now() < end) {} e.preventDefault(); }; window.addEventListener('beforeunload', window.__cpHandler); 'slow-armed'`);
    closes = 0;
    confirmCounts = [];
    setCloseFlowHooksForTests({ confirm: async (count) => { confirmCounts.push(count); return false; } });
    requestWindowClose("main", () => { closes += 1; });
    await sleep(150); // mid-probe: the busy handler still owns the evaluation
    invalidateCloseProbe(SOURCE_TAB_ID, "navigation");
    await until(() => closes === 1, "invalidated window close final action", 4000);
    assert(confirmCounts.length === 0, `invalidated probe still confirmed ${JSON.stringify(confirmCounts)}`);
    await sleep(500); // let the late protected answer arrive and be discarded
    assert(closes === 1, `late probe answer ran the final action again (${closes}x)`);
    note("closeflow navigation invalidation failed open; late answer discarded");

    // teardown: remove the handler so later probes are unaffected
    await evaluate<string>("window.removeEventListener('beforeunload', window.__cpHandler); window.__cpHandler = null; 'disarmed'");
  } finally {
    resetCloseFlowStateForTests();
    webRefs.delete(SOURCE_TAB_ID);
  }
  note("closeflow integration probes complete");
}

// ---- sleep-wake thumbnail real-capture probes ----
//
// The store-level gating and the wake overlay are covered headlessly; what
// only a real machine can prove is the capture pipeline itself: a live
// WebKit snapshot becoming a bounded valid JPEG on disk, decoding as image
// data both in the page and through NSH's own Image, the native refusals,
// and the file lifecycle. Every probe tab id is distinct so the per-tab
// generation registry never invalidates one probe through another.

const thumbImageSrc = signal("");
// object-held so property reads after the await keep their declared type
const thumbImageResult: { pixels: { width: number; height: number } | null; error: string | null } = { pixels: null, error: null };

// Hand-rolled base64 decode: the probe needs the JPEG bytes themselves for
// the magic, byte-bound and marker-walk evidence, and no documented runtime
// decoder surface exists to lean on.
function base64Bytes(text: string): number[] {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const bytes: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const ch of text) {
    if (ch === "=") break;
    const value = alphabet.indexOf(ch);
    if (value < 0) continue;
    acc = ((acc << 6) | value) & 0x1fff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((acc >> bits) & 0xff);
    }
  }
  return bytes;
}

// Start-of-frame markers carry the frame dimensions: the C0-CF range minus
// C4 (DHT), C8 (JPG extension) and CC (DAC).
const JPEG_SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

// TEM, the restart markers and the delimiters are the markers without a
// length field; everything else carries one.
function jpegMarkerHasNoLength(marker: number): boolean {
  return marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9);
}

// The byte length of the marker segment starting at `at`, or -1 when its
// length field is malformed (valid segment lengths include their own two
// bytes, so anything below 2 cannot be a real segment).
function jpegSegmentStep(bytes: number[], at: number, marker: number): number {
  if (jpegMarkerHasNoLength(marker)) return 2;
  const len = (bytes[at + 2] << 8) | bytes[at + 3];
  return len < 2 ? -1 : 2 + len;
}

// Scans marker segments for the first start-of-frame offset, or null when
// the stream structure ends first. The probe only ever parses the capture
// pipeline's own output, so a non-marker byte ends the scan as malformed
// rather than being skipped. Structure parsing only — no entropy decoding —
// which is all the evidence of a well-formed capture needs.
function jpegSofOffset(bytes: number[]): number | null {
  let i = 2;
  while (i + 9 < bytes.length && bytes[i] === 0xff) {
    if (JPEG_SOF_MARKERS.has(bytes[i + 1])) return i;
    const step = jpegSegmentStep(bytes, i, bytes[i + 1]);
    if (step < 0) return null;
    i += step;
  }
  return null;
}

// The pixel dimensions of a JPEG whose magic the caller has already checked.
function jpegPixelSize(bytes: number[]): { width: number; height: number } | null {
  const sof = jpegSofOffset(bytes);
  if (sof === null) return null;
  return {
    height: (bytes[sof + 5] << 8) | bytes[sof + 6],
    width: (bytes[sof + 7] << 8) | bytes[sof + 8],
  };
}

function thumbDataDir(): string {
  const dataDir = process.dataDir;
  assert(dataDir, "process.dataDir missing in the real harness app");
  return dataDir;
}

async function readThumbFile(tabId: string): Promise<string | null> {
  return Thumbnails.read(thumbDataDir(), tabId);
}

async function readThumbUntil(tabId: string, label: string, timeout = 5000): Promise<string> {
  const start = Date.now();
  for (;;) {
    const url = await readThumbFile(tabId);
    if (url) return url;
    if (Date.now() - start > timeout) throw new Error(`timed out waiting for ${label}`);
    await sleep(80);
  }
}

async function expectThumbRejects(tabId: string, op: "read" | "remove"): Promise<void> {
  let rejected = false;
  try {
    if (op === "read") await Thumbnails.read(thumbDataDir(), tabId);
    else await Thumbnails.remove(thumbDataDir(), tabId);
  } catch {
    rejected = true;
  }
  assert(rejected, `${op} of path-like tab id ${JSON.stringify(tabId)} did not reject`);
}

async function thumbnailValidationProbes() {
  await expectThumbRejects("../evil", "read");
  await expectThumbRejects("a/b", "remove");
  assert((await readThumbFile("thumbprobe-never-written")) === null, "an absent thumbnail did not read as null");
  note("thumbnail validation rejects path-like ids; absent reads null");
}

interface ThumbEvidence {
  dataUrl: string;
  byteCount: number;
  width: number;
  height: number;
}

function parseThumbEvidence(dataUrl: string): ThumbEvidence {
  const prefix = "data:image/jpeg;base64,";
  assert(dataUrl.startsWith(prefix), `thumbnail data url prefix ${dataUrl.slice(0, 48)}`);
  const bytes = base64Bytes(dataUrl.slice(prefix.length));
  assert(bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff, "captured bytes lack JPEG magic");
  assert(bytes.length <= 256 * 1024, `capture exceeds the byte bound: ${bytes.length}`);
  const size = jpegPixelSize(bytes);
  assert(size, `no start-of-frame marker in the ${bytes.length} captured bytes`);
  return { dataUrl, byteCount: bytes.length, width: size.width, height: size.height };
}

async function thumbnailCaptureProbe(): Promise<ThumbEvidence> {
  assert(web, "web view ref missing");
  const before = loads;
  web.load({ src: THUMB_URL });
  await until(() => loads > before, "thumbnail fixture load");
  await sleep(400); // let the flat fixture actually paint before snapshotting
  web.captureThumbnail("thumbprobe-a");
  const dataUrl = await readThumbUntil("thumbprobe-a", "live capture file");
  const evidence = parseThumbEvidence(dataUrl);
  assert(evidence.height < evidence.width, `capture aspect ${evidence.width}x${evidence.height} of a landscape viewport`);
  // snapshotWidth is documented in points: the harness viewport is much
  // wider than the 480pt cap, so width-in-pixels over 480 measures the
  // backing scale WebKit rasterizes snapshots at on this machine.
  const scale = evidence.width / 480;
  assert(scale >= 0.9 && scale <= 3.2, `implausible snapshot scale ${scale} (width ${evidence.width}px)`);
  const innerWidth = await evaluate<number>("window.innerWidth");
  note(`thumbnail capture ${evidence.width}x${evidence.height}px ${evidence.byteCount}B scale~${scale.toFixed(2)} innerWidth ${innerWidth}`);
  return evidence;
}

// Decodes the exact captured bytes with the browser's own JPEG pipeline:
// drawn into a canvas and sampled, the warm top half and cool bottom half
// of the fixture must dominate their samples. This is the content evidence:
// the capture is a real image of the real page, not a blank or placeholder.
async function thumbnailPixelProbe(evidence: ThumbEvidence) {
  const script = `window.thumbPixelResult = null; (function(){
    var img = new Image();
    img.onload = function(){
      try {
        var c = document.createElement('canvas');
        c.width = img.naturalWidth; c.height = img.naturalHeight;
        var ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0);
        var t = ctx.getImageData(Math.floor(c.width / 2), Math.floor(c.height * 0.25), 1, 1).data;
        var b = ctx.getImageData(Math.floor(c.width / 2), Math.floor(c.height * 0.75), 1, 1).data;
        window.thumbPixelResult = { w: img.naturalWidth, h: img.naturalHeight, top: [t[0], t[1], t[2]], bottom: [b[0], b[1], b[2]] };
      } catch (e) { window.thumbPixelResult = { error: String(e) }; }
    };
    img.onerror = function(){ window.thumbPixelResult = { error: 'image decode failed' }; };
    img.src = ${JSON.stringify(evidence.dataUrl)};
  })(); 'armed'`;
  await evaluate<string>(script);
  const text = await evaluateUntil<string>(
    "JSON.stringify(window.thumbPixelResult || '')",
    (value) => value.length > 4,
    "in-page thumbnail pixel decode",
  );
  const result = JSON.parse(text);
  assert(!result.error, `in-page thumbnail decode error: ${result.error}`);
  assert(result.w === evidence.width && result.h === evidence.height, `in-page image size ${result.w}x${result.h} vs jpeg ${evidence.width}x${evidence.height}`);
  const [tr, tg, tb] = result.top;
  const [br, bg, bb] = result.bottom;
  assert(tr > 150 && tg < 110 && tb < 110, `top sample not warm: ${JSON.stringify(result.top)}`);
  assert(bb > 150 && br < 110 && bg < 130, `bottom sample not cool: ${JSON.stringify(result.bottom)}`);
  note(`thumbnail pixels match the page: top rgb(${tr},${tg},${tb}) bottom rgb(${br},${bg},${bb})`);
}

// Reset lives in a helper so the probe's reads below keep the declared
// types: a direct null assignment in the probe flow would narrow the later
// property reads to never.
function resetThumbImageResult() {
  thumbImageResult.pixels = null;
  thumbImageResult.error = null;
}

// The wake overlay renders the data URL through NSH's Image; this is the
// decode evidence for exactly that path, pixel size cross-checked against
// the JPEG structure parse.
async function thumbnailImageProbe(evidence: ThumbEvidence) {
  resetThumbImageResult();
  thumbImageSrc.set(evidence.dataUrl);
  await until(() => thumbImageResult.pixels !== null || thumbImageResult.error !== null, "nsh image data-url decode", 8000);
  assert(thumbImageResult.error === null, `nsh image failed the thumbnail data url: ${thumbImageResult.error}`);
  const pixels: { width: number; height: number } | null = thumbImageResult.pixels;
  assert(
    pixels !== null && pixels.width === evidence.width && pixels.height === evidence.height,
    `nsh image pixels ${JSON.stringify(pixels)} vs jpeg ${evidence.width}x${evidence.height}`,
  );
  thumbImageSrc.set("");
  note("nsh image decoded the capture data url");
}

async function thumbnailRemoveProbe() {
  await Thumbnails.remove(thumbDataDir(), "thumbprobe-a");
  assert((await readThumbFile("thumbprobe-a")) === null, "removed thumbnail still reads");
  // removing what does not exist is a documented success, not an error
  await Thumbnails.remove(thumbDataDir(), "thumbprobe-a");
  note("remove deleted the file; absent remove is a success");
}

async function thumbnailRaceProbe() {
  assert(web, "web view ref missing");
  web.captureThumbnail("thumbprobe-race");
  // Production ordering: a capture always starts in real time before the
  // close that invalidates it, so the command executes natively first. The
  // brief wait reproduces that ordering — issued in the same JS turn instead,
  // the component command and the module call can cross the two native
  // channels out of order, which no real close path can produce. Whether the
  // completion then lands before the removal (remove deletes the file) or
  // after it (the generation mismatch drops the write), the file must not
  // survive.
  await sleep(150);
  await Thumbnails.remove(thumbDataDir(), "thumbprobe-race");
  await sleep(1500);
  assert((await readThumbFile("thumbprobe-race")) === null, "a capture completion recreated the file after remove");
  note("capture racing close-order removal never leaves the file behind");
}

async function thumbnailCleanupProbe() {
  assert(web, "web view ref missing");
  web.captureThumbnail("thumbprobe-keep");
  web.captureThumbnail("thumbprobe-orphan");
  await readThumbUntil("thumbprobe-keep", "keep capture file");
  await readThumbUntil("thumbprobe-orphan", "orphan capture file");
  await Thumbnails.cleanup(thumbDataDir(), ["thumbprobe-keep"]);
  assert((await readThumbFile("thumbprobe-orphan")) === null, "orphan survived the sweep");
  assert((await readThumbFile("thumbprobe-keep")) !== null, "kept thumbnail lost in the sweep");
  // the empty-keep evidence doubles as final hygiene: every probe file goes
  await Thumbnails.cleanup(thumbDataDir(), []);
  assert((await readThumbFile("thumbprobe-keep")) === null, "empty keep set kept a file");
  note("cleanup swept orphans, kept live ids, empty keep swept all");
}

async function thumbnailProbes() {
  await thumbnailValidationProbes();
  const evidence = await thumbnailCaptureProbe();
  await thumbnailPixelProbe(evidence);
  await thumbnailImageProbe(evidence);
  await thumbnailRemoveProbe();
  await thumbnailRaceProbe();
  await thumbnailCleanupProbe();
}

// Native-layer refusal evidence while the diagnostic webviews still exist:
// the incognito component is sized well past the degenerate-width refusal so
// only its privacy flag can explain the missing file, and the 1x1
// non-incognito control shows degenerate widths capture nothing either. The
// successful visible-viewport capture late in the run is the positive
// control for both refusals.
async function thumbnailRefusalProbes() {
  assert(privateWeb, "private web view ref missing");
  assert(firstBlockingWeb, "first blocking web view ref missing");
  privateWeb.captureThumbnail("thumbprobe-inc");
  firstBlockingWeb.captureThumbnail("thumbprobe-tiny");
  await sleep(1500);
  assert((await readThumbFile("thumbprobe-inc")) === null, "an incognito capture wrote a thumbnail file");
  assert((await readThumbFile("thumbprobe-tiny")) === null, "a degenerate-width capture wrote a thumbnail file");
  note("incognito and degenerate-width captures wrote nothing");
}

async function zoomPersistenceProbes() {
  zoomPersistenceVisible.set(true);
  await until(() => zoomFirstProbeLoads > 0 && zoomFirstWeb != null, "first zoom persistence webview load", 10000);
  assert(zoomFirstWeb, "first zoom persistence webview ref missing");
  const widthBefore = await evaluateIn<number>(zoomFirstWeb, "window.innerWidth");
  zoomFirstLevel.set(1.4);
  rememberSiteZoom(ZOOM_ORIGIN, 1.4);
  await sleep(550);
  const widthZoomed = await evaluateIn<number>(zoomFirstWeb, "window.innerWidth");
  const ratio = widthBefore / widthZoomed;
  assert(Math.abs(ratio - 1.4) < 0.08, `persistent zoom first-view ratio ${ratio} (before ${widthBefore}, after ${widthZoomed})`);
  const raw = await Storage.getItem(SITE_SETTINGS_KEY);
  const stored = raw ? JSON.parse(raw) : null;
  assert(stored?.sites?.[ZOOM_ORIGIN]?.zoom === 1.4, `versioned zoom storage missing ${ZOOM_ORIGIN}: ${raw}`);

  zoomSecondVisible.set(true);
  await until(() => zoomSecondProbeLoads > 0 && zoomSecondWeb != null, "second zoom persistence webview load", 10000);
  assert(zoomSecondWeb, "second zoom persistence webview ref missing");
  await sleep(250);
  const inheritedWidth = await evaluateIn<number>(zoomSecondWeb, "window.innerWidth");
  const inheritedRatio = widthBefore / inheritedWidth;
  assert(Math.abs(inheritedRatio - 1.4) < 0.08, `inherited zoom second-view ratio ${inheritedRatio} (width ${inheritedWidth})`);
  await evaluateIn<string>(zoomSecondWeb, "window.zoomPersistenceMarker = true; 'zoom marker set'");
  zoomSecondWeb.reload();
  const reloaded = await evaluateUntilIn<boolean>(zoomSecondWeb, "window.zoomPersistenceMarker !== true", (cleared) => cleared === true, "zoom persistence reload", 5000);
  assert(reloaded === true, "zoom persistence reload did not replace the document");
  await sleep(250);
  const reloadedWidth = await evaluateIn<number>(zoomSecondWeb, "window.innerWidth");
  const reloadedRatio = widthBefore / reloadedWidth;
  assert(Math.abs(reloadedRatio - 1.4) < 0.08, `zoom after reload ratio ${reloadedRatio} (width ${reloadedWidth})`);
  note("stored zoom reached storage, a second webview and a reload");

  zoomFirstLevel.set(1);
  rememberSiteZoom(ZOOM_ORIGIN, 1);
  await sleep(550);
  const resetWidth = await evaluateIn<number>(zoomSecondWeb, "window.innerWidth");
  assert(Math.abs(resetWidth - widthBefore) <= 2, `manual zoom reset width ${resetWidth}, original ${widthBefore}`);
  const resetRaw = await Storage.getItem(SITE_SETTINGS_KEY);
  const resetStored = resetRaw ? JSON.parse(resetRaw) : null;
  assert(resetStored?.sites?.[ZOOM_ORIGIN]?.zoom === undefined, `manual zoom reset did not remove override: ${resetRaw}`);
  zoomPersistenceVisible.set(false);
  zoomSecondVisible.set(false);
  note("manual zoom reset removed the site override and live inheritance");
}

async function notificationProbes() {
  simulateHostNotificationPosting = false;
  await deniedNotificationProbe();
  await loadNotificationProbePage(NOTIFICATION_URL, "secure notification probe load");
  const exposed = await evaluate(`(() => ({
    secure: window.isSecureContext,
    type: typeof Notification,
    permission: Notification.permission,
    dispatch: typeof window.__mybroNotifDispatch,
  }))()`);
  assert(exposed.secure === true, `loopback probe unexpectedly insecure ${JSON.stringify(exposed)}`);
  assert(exposed.type === "function" && exposed.dispatch === "function", `notification shim exposure ${JSON.stringify(exposed)}`);
  assert(exposed.permission === "default", `initial notification permission ${JSON.stringify(exposed)}`);

  const beforeDefaultConstructor = webNotificationDiagnostics().length;
  await evaluate<string>("new Notification('before permission'); 'constructed before permission'");
  await sleep(250);
  assert(webNotificationDiagnostics().length === beforeDefaultConstructor, "constructor before permission reached host diagnostics");

  await evaluate<string>(`(() => {
    window.notificationProbe = { events: [], permission: '', callback: '' };
    Notification.requestPermission((value) => { window.notificationProbe.callback = value; })
      .then((value) => { window.notificationProbe.permission = value; });
    return 'permission requested';
  })()`);
  const permission = await evaluateUntil<string>(
    "window.notificationProbe.permission",
    (value) => value === "granted",
    "notification permission grant",
    6000,
  );
  assert(permission === "granted", `notification permission ${permission}`);
  assert((await evaluate<string>("window.notificationProbe.callback")) === "granted", "legacy permission callback was not granted");
  assert((await evaluate<string>("Notification.permission")) === "granted", "static permission did not become granted");
  note("notification permission prompt accepted for loopback origin");

  const grantedOrigin = "http://127.0.0.1:18080";
  await until(
    () => sitePermissionSnapshot()[grantedOrigin]?.notification === "allow",
    "granted notification decision persistence event",
  );
  const grantEventsBeforeReload = sitePermissionEvents.filter((event) => event.origin === grantedOrigin && event.kind === "notification").length;
  await loadNotificationProbePage(NOTIFICATION_URL, "granted notification memory reload");
  await evaluate<string>(`(() => {
    window.notificationProbe = { events: [], rememberedPermission: '' };
    Notification.requestPermission()
      .then((value) => { window.notificationProbe.rememberedPermission = value; });
    return 'remembered permission requested';
  })()`);
  const rememberedPermission = await evaluateUntil<string>(
    "window.notificationProbe.rememberedPermission",
    (value) => value === "granted" || value === "denied",
    "granted permission memory after reload",
    6000,
  );
  assert(rememberedPermission === "granted", `remembered permission after reload ${rememberedPermission}`);
  await sleep(250);
  assert(sitePermissionEvents.filter((event) => event.origin === grantedOrigin && event.kind === "notification").length === grantEventsBeforeReload, `reload re-prompted or re-emitted granted permission ${JSON.stringify(sitePermissionEvents)}`);
  note("granted notification decision survived reload without another prompt");

  const rateWindowStartedAt = Date.now();
  await evaluate<string>(`(() => {
    const first = new Notification('host roundtrip', { body: 'host body', tag: 'first-tag', silent: true });
    first.onshow = () => window.notificationProbe.events.push('first:show');
    first.onerror = (event) => window.notificationProbe.events.push('first:error:' + (event.message || ''));
    window.notificationProbe.first = first;
    return 'first notification created';
  })()`);
  await until(() => !!showDiagnostic("host roundtrip"), "host notification diagnostic");
  const hostDiagnostic = showDiagnostic("host roundtrip");
  assert(hostDiagnostic, "host notification diagnostic missing");
  assert(hostDiagnostic.origin === "http://127.0.0.1:18080", `diagnostic origin ${JSON.stringify(hostDiagnostic)}`);
  assert(hostDiagnostic.permission === "unavailable", `development host notification permission ${JSON.stringify(hostDiagnostic)}`);
  assert(hostDiagnostic.posted === false, `unsigned development host unexpectedly posted ${JSON.stringify(hostDiagnostic)}`);
  const firstEvents = await evaluateUntil<string[]>(
    "window.notificationProbe.events",
    (events) => events.some((event) => event.startsWith("first:error:")),
    "host-unavailable notification error event",
  );
  assert(!firstEvents.includes("first:show"), `unavailable host produced a show event ${JSON.stringify(firstEvents)}`);
  note("host handoff reached NSH Notifications; dev host unavailable produced error");

  await createTaggedReplacementProbe();
  const remainingRateWindow = Math.max(0, 10_300 - (Date.now() - rateWindowStartedAt));
  await sleep(remainingRateWindow);
  await rateLimitProbe();
  await insecureNotificationProbe();
  await incognitoPermissionMemoryProbe();
}

// In-page state of the blank probe fixture, as evidence. Every field is
// recorded, never asserted: what the page observed while hidden (visibility
// state, rAF starvation, paint entries, viewport size at zero frame) is part
// of the measurement, whatever it is.
const BLANK_INSPECT_SCRIPT = `(() => {
  const bp = window.__bp || {};
  return JSON.stringify({
    vis: document.visibilityState,
    ready: document.readyState,
    raf: typeof bp.raf === 'number' ? bp.raf : -1,
    visEvents: bp.visEvents || [],
    headAt: typeof bp.headAt === 'number' ? bp.headAt : -1,
    tailAt: typeof bp.tailAt === 'number' ? bp.tailAt : -1,
    now: Math.round(performance.now()),
    iw: window.innerWidth,
    ih: window.innerHeight,
    paint: (performance.getEntriesByType ? performance.getEntriesByType('paint') : []).map((e) => e.name + '@' + Math.round(e.startTime)),
    bg: getComputedStyle(document.body).backgroundColor,
    hasFill: !!document.getElementById('bpfill'),
  });
})()`;

async function interactionStateProbes(): Promise<void> {
  note("interaction state: measuring capture, restore, fallback and privacy gates");
  const token = `i${Date.now().toString(36)}`;
  const page1 = interactionUrl(token, 1);
  const page2 = interactionUrl(token, 2);
  const page3 = interactionUrl(token, 3);
  const mainKey = "interaction-main";

  interactionUrls.source = page1;
  const source = await mountInteraction(() => interactionSourceVisible.set(true), "interaction source mount");
  await interactionWaitLocation(source, page1, "interaction source page 1");
  source.load({ src: page2 });
  await interactionWaitLocation(source, page2, "interaction source page 2");
  source.load({ src: page3 });
  await interactionWaitLocation(source, page3, "interaction source page 3");
  await evaluateIn<string>(source, "window.scrollTo(0, 240); 'scrolled'", 2000);
  await evaluateUntilIn<number>(source, "window.scrollY", (y) => Math.abs(y - 240) <= 2, "interaction source scroll position", 4000);
  await evaluateIn<string>(source, "document.getElementById('interaction-input').value = 'interaction fixture form value'; 'form filled'", 2000);
  // window.scrollY changes in the web process immediately, while the scroll
  // position WebKit archives into interactionState reaches the UI-process
  // session state asynchronously. The measured raw probe therefore used a
  // one-second quiet dwell before capture; capturing in the same turn proves
  // only that race, not restoration failure.
  await sleep(1000);
  source.browserClose({ interactionStateKey: mainKey });
  await unmountInteraction(() => interactionSourceVisible.set(false), "interaction source unmount");

  interactionUrls.restored = page3;
  const restored = await mountInteraction(() => interactionRestoredVisible.set(true), "interaction restored mount");
  const restoredLocation = await interactionWaitLocation(restored, page3, "interaction restored current url");
  assert(restoredLocation === page3, `restored location ${restoredLocation}`);
  const restoredHistoryLength = await evaluateIn<number>(restored, "history.length", 2000);
  assert(restoredHistoryLength === 3, `restored history length ${restoredHistoryLength}`);
  const restoredNav = latestInteractionNav("interaction-restored-web");
  assert(restoredNav, `missing restored navigation state ${JSON.stringify(interactionNavStates)}`);
  assert(restoredNav.canGoBack === true, `restored view cannot go back: ${JSON.stringify(restoredNav)}`);
  assert(restoredNav.canGoForward === false, `restored view unexpectedly can go forward: ${JSON.stringify(restoredNav)}`);
  const restoredScroll = await evaluateUntilIn<number>(
    restored,
    "window.scrollY",
    (y) => Math.abs(y - 240) <= 2,
    "interaction restored scroll position",
    5000,
  );
  assert(Math.abs(restoredScroll - 240) <= 2, `restored scrollY ${restoredScroll}`);
  const restoredInput = await evaluateIn<string>(restored, "document.getElementById('interaction-input')?.value ?? ''", 2000);
  note(`interaction form input restore observed ${restoredInput === "interaction fixture form value" ? "yes" : "no"}`);
  const injectedBefore = await evaluateIn<number>(restored, "window.mybroInteractionBefore ?? 0", 2000);
  const injectedAfter = await evaluateIn<number>(restored, "window.mybroInteractionAfter ?? 0", 2000);
  assert(injectedBefore === 1 && injectedAfter === 1, `restored view user scripts before=${injectedBefore} after=${injectedAfter}`);
  const restoredStarts = interactionLoadStarts.filter((event) => event.testID === "interaction-restored-web");
  const restoredLoadEvents = interactionLoads.filter((testID) => testID === "interaction-restored-web");
  assert(restoredStarts.length === 1, `restored view had ${restoredStarts.length} load starts: ${JSON.stringify(restoredStarts)}`);
  assert(restoredLoadEvents.length === 1, `restored view had ${restoredLoadEvents.length} load completions`);
  const entries = await interactionTokenEntries(restored, token);
  const page3Path = `/interaction?page=3&itoken=${token}`;
  const page3Requests = entries.filter((entry) => entry === page3Path).length;
  assert(page3Requests === 2, `page 3 fixture requests initial+restore expected 2, got ${page3Requests}: ${entries.join(",")}`);
  const blockedCanaryRequests = entries.filter((entry) => entry.includes("/mybro-content-blocking-selftest/v1/pixel.png"));
  assert(blockedCanaryRequests.length === 0, `restored load let the blocking canary reach the fixture server: ${entries.join(",")}`);
  note("interaction state restored url, back list and scroll with one restore load; scripts and content blocking active");

  restored.goBack();
  await interactionWaitLocation(restored, page2, "interaction restored goBack");
  const backNav = latestInteractionNav("interaction-restored-web");
  assert(backNav?.canGoForward === true, `back navigation did not enable forward: ${JSON.stringify(backNav)}`);
  restored.goForward();
  await interactionWaitLocation(restored, page3, "interaction restored goForward");
  const forwardNav = latestInteractionNav("interaction-restored-web");
  assert(forwardNav?.canGoBack === true, `forward navigation lost back capability: ${JSON.stringify(forwardNav)}`);
  note("interaction state restored goBack/goForward navigation");
  await unmountInteraction(() => interactionRestoredVisible.set(false), "interaction restored unmount");

  // The same key is single-use: after one successful restore there is no
  // state left, so the same creation must take the ordinary URL path.
  interactionUrls.reuse = page3;
  const reused = await mountInteraction(() => interactionReuseVisible.set(true), "interaction reuse mount");
  await expectFreshInteractionFallback(reused, "interaction-reuse-web", page3, "single-use reuse");
  note("interaction state is consumed by use");
  await unmountInteraction(() => interactionReuseVisible.set(false), "interaction reuse unmount");

  const corruptKey = "interaction-corrupt";
  await InteractionStates.testSeedInvalid(corruptKey);
  interactionUrls.corrupt = page1;
  const corrupted = await mountInteraction(() => interactionCorruptVisible.set(true), "interaction corrupt mount");
  await expectFreshInteractionFallback(corrupted, "interaction-corrupt-web", page1, "corrupt state");
  note("corrupt interaction state falls back to url load");
  await unmountInteraction(() => interactionCorruptVisible.set(false), "interaction corrupt unmount");

  // Deliberately ask for capture on an incognito component: the native privacy
  // gate must refuse even this erroneous request. If bytes had been retained,
  // the non-private restoration below would show a two-entry history instead.
  const privateToken = `${token}p`;
  const privatePage1 = interactionUrl(privateToken, 1);
  const privatePage2 = interactionUrl(privateToken, 2);
  const privateKey = "interaction-private";
  interactionUrls.incognitoSource = privatePage1;
  const privateSource = await mountInteraction(() => interactionIncognitoSourceVisible.set(true), "interaction incognito source mount");
  await interactionWaitLocation(privateSource, privatePage1, "interaction incognito page 1");
  privateSource.load({ src: privatePage2 });
  await interactionWaitLocation(privateSource, privatePage2, "interaction incognito page 2");
  privateSource.browserClose({ interactionStateKey: privateKey });
  await unmountInteraction(() => interactionIncognitoSourceVisible.set(false), "interaction incognito source unmount");

  interactionUrls.incognitoRestored = privatePage2;
  const privateRestored = await mountInteraction(() => interactionIncognitoRestoredVisible.set(true), "interaction incognito restored mount");
  await expectFreshInteractionFallback(privateRestored, "interaction-incognito-restored-web", privatePage2, "incognito residue");
  note("incognito interaction-state capture refused natively");
  await unmountInteraction(() => interactionIncognitoRestoredVisible.set(false), "interaction incognito restored unmount");

  const htmlToken = `${token}h`;
  const htmlFallback = interactionUrl(htmlToken, 1);
  const htmlKey = "interaction-html";
  const htmlSource = await mountInteraction(() => interactionHtmlSourceVisible.set(true), "interaction html source mount");
  await evaluateUntilIn<boolean>(
    htmlSource,
    "document.body && document.body.textContent.includes('interaction html source fixture')",
    (ready) => ready === true,
    "interaction html source load",
    5000,
  );
  htmlSource.browserClose({ interactionStateKey: htmlKey });
  await unmountInteraction(() => interactionHtmlSourceVisible.set(false), "interaction html source unmount");
  interactionUrls.htmlRestored = htmlFallback;
  const htmlRestored = await mountInteraction(() => interactionHtmlRestoredVisible.set(true), "interaction html restored mount");
  await expectFreshInteractionFallback(htmlRestored, "interaction-html-restored-web", htmlFallback, "html-source exclusion");
  note("html-string source excluded from interaction-state restore");
  await unmountInteraction(() => interactionHtmlRestoredVisible.set(false), "interaction html restored unmount");

  const fileToken = `${token}f`;
  const fileFallback = interactionUrl(fileToken, 1);
  const fileKey = "interaction-file";
  const fileSource = await mountInteraction(() => interactionFileSourceVisible.set(true), "interaction file source mount");
  await interactionWaitLocation(fileSource, FILE_URL, "interaction file source load");
  fileSource.browserClose({ interactionStateKey: fileKey });
  await unmountInteraction(() => interactionFileSourceVisible.set(false), "interaction file source unmount");
  interactionUrls.fileRestored = fileFallback;
  const fileRestored = await mountInteraction(() => interactionFileRestoredVisible.set(true), "interaction file restored mount");
  await expectFreshInteractionFallback(fileRestored, "interaction-file-restored-web", fileFallback, "file-source exclusion");
  note("file source excluded from interaction-state restore");
  await unmountInteraction(() => interactionFileRestoredVisible.set(false), "interaction file restored unmount");

  assert(interactionErrors.length === 0, `interaction probe navigation errors: ${JSON.stringify(interactionErrors)}`);
}

async function blankWaitAck(token: string): Promise<void> {
  await until(() => blankAcks.includes(token), `blank probe ack ${token}`, 15000);
}

async function blankCaptureEvidence(cycle: string, phase: string): Promise<void> {
  assert(blankWeb, "blank probe webview ref missing");
  try {
    const raw = await evaluateIn<string>(blankWeb, BLANK_INSPECT_SCRIPT, 2000);
    blankEvidence.push(`${cycle}:${phase} ${raw}`);
  } catch (error) {
    blankEvidence.push(`${cycle}:${phase} evaluate-error:${error instanceof Error ? error.message : String(error)}`);
  }
}

// One measurement cycle of the blank probe. `control` keeps the webview
// visible throughout — it validates the measurement pipeline itself (the
// fixture must composite green in a window-server screenshot). `hidden-start`
// hides the wrapper before navigation begins, so the whole load runs hidden;
// `hidden-mid` hides it after the response head committed, mid-dribble — the
// reported reproduction shape, where the completion of the load happens
// hidden. Hidden cycles screenshot twice: once hidden (must show the orange
// container, proving compositor invisibility) and once after being shown
// again (the measurement itself).
async function blankCycle(cycle: string, mode: "control" | "hidden-start" | "hidden-mid"): Promise<void> {
  blankCycleName = cycle;
  const loadsBefore = blankLoads;

  if (mode === "hidden-start") {
    blankHidden.set(true);
    // The hide must reach the window server before navigation begins, or the
    // cycle measures the wrong thing.
    await sleep(300);
  }

  assert(blankWeb, "blank probe webview ref missing");
  blankWeb.load({ src: BLANK_PROBE_URL(cycle) });

  if (mode === "hidden-mid") {
    // The fixture's head chunk is written immediately and the tail after
    // 1600ms; 450ms in, the document has committed and the load is in flight.
    await sleep(450);
    blankHidden.set(true);
    await sleep(150);
  }

  await until(() => blankLoads > loadsBefore, `blank probe ${cycle} load completion`, 12000);
  // Post-load settle while still hidden: if the platform finishes rendering
  // in the background, this is when it happens.
  await sleep(500);

  if (mode !== "control") {
    await blankCaptureEvidence(cycle, "hidden");
    blankStage.set(`BLANKSTAGE ${cycle}:hidden-settled`);
    await blankWaitAck(`${cycle}:hidden-shot`);
    blankStage.set("");
  }

  if (blankHidden()) blankHidden.set(false);
  // Shown settle: the reframe/relayout recovery window. 800ms is generous
  // against rAF starvation; the reported blankness persists far longer.
  await sleep(800);
  await blankCaptureEvidence(cycle, "shown");
  blankStage.set(`BLANKSTAGE ${cycle}:shown-settled`);
  await blankWaitAck(`${cycle}:shown-shot`);
  blankStage.set("");

  // Leave the webview on a blank page so no fixture state bleeds into the
  // next cycle.
  blankWeb.load({ src: "about:blank" });
  await until(() => blankLoads > loadsBefore + 1, `blank probe ${cycle} cleanup load`, 6000);
  await sleep(150);
}

async function blankLoadProbes(): Promise<void> {
  note("blank probe: measuring compositor truth of loads that finish hidden");
  blankProbeMounted.set(true);
  await until(() => blankWeb != null, "blank probe webview mount", 6000);
  // First-mount settle: the strip must reach its final frame before any
  // screenshot, or the marker geometry the analyzer relies on is unstable.
  await sleep(500);

  await blankCycle("c0", "control");
  await blankCycle("c1", "hidden-start");
  await blankCycle("c2", "hidden-mid");
  // A second hidden-start cycle gates on flakiness rather than on one lucky
  // or unlucky run.
  await blankCycle("c3", "hidden-start");

  for (const line of blankEvidence) note(`blankprobe-evidence ${line}`);
  const navSummary = blankNavEvents.map((event) => `${event.cycle}:${event.kind}@${event.at}`).join(",");
  note(`blankprobe-nav ${navSummary}`);
  note("blank probe cycles complete");
  blankProbeMounted.set(false);
}


// ——— run() phases: extracted verbatim from the original linear flow.
// probe order, waits and assertion text are unchanged; the orchestrator below
// is the same sequence as named units. ———

async function zoomAndTrustedInputProbes() {
  assert(web, "web view ref missing");
  const widthBefore = await evaluate<number>("window.innerWidth");
  zoom.set(1.5);
  await sleep(500);
  const widthZoomed = await evaluate<number>("window.innerWidth");
  const ratio = widthBefore / widthZoomed;
  assert(Math.abs(ratio - 1.5) < 0.08, `pageZoom innerWidth ratio ${ratio} (before ${widthBefore}, after ${widthZoomed})`);
  note(`pageZoom ${widthBefore}->${widthZoomed}`);
  // Keep the zoom applied: the click below also proves sendInput's
  // pageZoom/magnification coordinate conversion, not only trusted delivery.
  const button = await center("clickme");
  web.sendInput({ type: "click", x: button.x, y: button.y });
  await sleep(350);
  const clickResult = await evaluate("window.result");
  assert(clickResult.clicks === 1, `trusted click count ${clickResult.clicks}`);
  assert(clickResult.clickTrusted === true, "click event was not trusted");
  note("click trusted");

  const field = await center("field");
  web.sendInput({ type: "click", x: field.x, y: field.y });
  await sleep(200);
  web.sendInput({ type: "text", text: "abc" });
  await sleep(350);
  const textResult = await evaluate("window.result");
  assert(textResult.value === "abc", `typed value ${JSON.stringify(textResult.value)}`);
  assert(textResult.allKeysTrusted === true, "a keydown event was not trusted");
  assert(textResult.inputTrusted === true, "an input event was not trusted");
  note("text trusted");
}

async function firstRealPopupProbe() {
  assert(web, "web view ref missing");
  html.set(popupHtml());
  await expectLoad(2);
  assert((await evaluate<boolean>("typeof window.openTestPopup === 'function'")) === true, "popup probe page did not initialize");

  popupGesture();
  const first = await evaluate<{ opened: boolean; url: string; label: string }>("window.openTestPopup('auto-1', true)");
  assert(first.opened, "window.open returned null for the real popup");
  await until(() => popupWindows.some((event) => event.phase === "open" && event.url === first.url), "real popup open event");
  const firstOpen = popupWindows.find((event) => event.phase === "open" && event.url === first.url);
  assert(firstOpen, "missing first popup open event");
  assert(firstOpen.count === 1, `first popup open count ${firstOpen.count}`);
  assert(firstOpen.width === 420 && firstOpen.height === 360, `windowFeatures size ${firstOpen.width}x${firstOpen.height}`);
  assert(popups.length === 0, `legacy popup fallback emitted for a real popup: ${JSON.stringify(popups)}`);
  assert(!tabIdWithUrl(first.url), "real popup incorrectly opened through tab wiring");
  await until(() => popupWindows.some((event) => event.phase === "title" && event.id === firstOpen.id && (event.title ?? "").includes("opener=yes")), "popup opener proof in title");
  const firstTitle = popupWindows.find((event) => event.phase === "title" && event.id === firstOpen.id);
  assert(firstTitle, "missing first popup title event");
  assert(firstTitle.url === first.url, `popup loaded URL ${firstTitle.url}; expected ${first.url}`);
  assert((firstTitle.title ?? "").includes("MYBRO auto-1 opener=yes"), `popup title proof ${firstTitle.title}`);
  note(`real popup opener/title ${firstTitle.title}`);
  await sleep(250);
  assert(!bridgeMessages.includes("mybro-popup-bridge-probe"), "a popup posted into the tab's nsh bridge");
  note("inherited popup bridge messages ignored");
  await until(() => popupWindows.some((event) => event.phase === "close" && event.id === firstOpen.id), "window.close popup teardown");
  const firstClose = popupWindows.find((event) => event.phase === "close" && event.id === firstOpen.id);
  assert(firstClose?.count === 0, `first popup close count ${firstClose?.count}`);
  note("window.close closed real popup");
}

async function simultaneousPopupProbes(): Promise<number> {
  assert(web, "web view ref missing");
  popupGesture();
  const manualA = await evaluate<{ opened: boolean; url: string }>("window.openTestPopup('manual-a', false)");
  popupGesture();
  const manualB = await evaluate<{ opened: boolean; url: string }>("window.openTestPopup('manual-b', false)");
  assert(manualA.opened && manualB.opened, "simultaneous window.open calls returned null");
  await until(() => popupWindows.filter((event) => event.phase === "open" && (event.url === manualA.url || event.url === manualB.url)).length === 2, "simultaneous popup opens");
  const openA = popupWindows.find((event) => event.phase === "open" && event.url === manualA.url);
  const openB = popupWindows.find((event) => event.phase === "open" && event.url === manualB.url);
  assert(openA && openB, "missing simultaneous popup open records");
  assert(openB.count === 2, `simultaneous popup count ${openB.count}`);
  await until(() => popupWindows.some((event) => event.phase === "title" && event.id === openA.id && (event.title ?? "").includes("opener=yes")), "manual-a opener proof");
  await until(() => popupWindows.some((event) => event.phase === "title" && event.id === openB.id && (event.title ?? "").includes("opener=yes")), "manual-b opener proof");
  note("two simultaneous popups tracked independently");
  // closePopup drives performClose:, the documented user-close path: it
  // consults windowShouldClose: exactly like the red button, so the close
  // probe runs first. these pages install no beforeunload handler, so the
  // probe answers unprotected within milliseconds and approval closes.
  web.closePopup(openA.id);
  await until(() => popupWindows.some((event) => event.phase === "close" && event.id === openA.id), "manual-a native close");
  const closeA = popupWindows.find((event) => event.phase === "close" && event.id === openA.id);
  assert(closeA?.count === 1, `manual-a close count ${closeA?.count}`);
  web.closePopup(openB.id);
  await until(() => popupWindows.some((event) => event.phase === "close" && event.id === openB.id), "manual-b native close");
  const closeB = popupWindows.find((event) => event.phase === "close" && event.id === openB.id);
  assert(closeB?.count === 0, `manual-b close count ${closeB?.count}`);
  note("NSWindow close path torn down cleanly");
  return openA.id;
}

async function burstRefusalProbe() {
  assert(web, "web view ref missing");
  // auto-1, manual-a and manual-b fill the shared three-per-ten-second
  // window-creation budget. The next window.open must fail in WebKit's
  // ordinary way (null) rather than producing another native window. The
  // gesture is deliberate here: with valid activation in place, the budget
  // refusal is the only reason this open can fail.
  const burstProbeStarted = Date.now();
  popupGesture();
  const burstProbe = await evaluate<{ opened: boolean; url: string }>("window.openTestPopup('burst-4', false)");
  assert(!burstProbe.opened, "fourth rapid popup unexpectedly returned a window object");
  await sleep(250);
  assert(!popupWindows.some((event) => event.phase === "open" && event.url === burstProbe.url), "fourth rapid popup emitted an open event");
  assert(popups.length === 0, `legacy popup fallback emitted for the refused burst popup: ${JSON.stringify(popups)}`);
  note("fourth rapid popup creation refused");
  // Attempts, not only successful windows, count against the same sliding
  // budget. Anchor the expiry wait to the refused fourth attempt itself:
  // anchoring it to the earlier manual pair can leave that attempt inside
  // the window by a few hundred milliseconds and make cycle 3 flaky.
  const popupBudgetWait = Math.max(0, 10_300 - (Date.now() - burstProbeStarted));
  await sleep(popupBudgetWait);
}

async function popupCycleProbes(firstPopupCloseId: number) {
  assert(web, "web view ref missing");
  let lastCycleCreatedAt = 0;
  for (let index = 1; index <= 3; index += 1) {
    popupGesture();
    const cycle = await evaluate<{ opened: boolean; url: string }>(`window.openTestPopup('cycle-${index}', true)`);
    lastCycleCreatedAt = Date.now();
    assert(cycle.opened, `cycle ${index} window.open returned null`);
    await until(() => popupWindows.some((event) => event.phase === "open" && event.url === cycle.url), `cycle ${index} open`);
    const cycleOpen = popupWindows.find((event) => event.phase === "open" && event.url === cycle.url);
    assert(cycleOpen, `cycle ${index} open record missing`);
    await until(() => popupWindows.some((event) => event.phase === "close" && event.id === cycleOpen.id), `cycle ${index} close`);
  }
  assert(!popupWindows.some((event) => event.phase === "close" && event.count !== 0 && event.id !== firstPopupCloseId), `unexpected overlapping close counts ${JSON.stringify(popupWindows)}`);
  assert(popups.length === 0, `legacy popup fallback emitted during popup cycles: ${JSON.stringify(popups)}`);
  note("3 repeated open/close cycles clean");
  // The three cycle popups refill the same burst budget. Let it expire
  // before the nested-popup behavior probe, which is not itself a burst probe.
  const cycleBudgetWait = Math.max(0, 10_300 - (Date.now() - lastCycleCreatedAt));
  await sleep(cycleBudgetWait);
}

async function nestedPopupProbe() {
  assert(web, "web view ref missing");
  popupGesture();
  const nested = await evaluate<{ opened: boolean; url: string; innerUrl: string }>("window.openTestPopup('nested-blank', false)");
  assert(nested.opened && nested.innerUrl, "nested popup probe did not initialize");
  await until(() => popupWindows.some((event) => event.phase === "open" && event.url === nested.url), "nested popup open");
  const nestedOpen = popupWindows.find((event) => event.phase === "open" && event.url === nested.url);
  assert(nestedOpen, "missing nested popup open record");
  const opensBeforeInner = popupWindows.filter((event) => event.phase === "open").length;
  // The popup cannot click its own target=_blank anchor anymore: without a
  // user gesture in the popup, javaScriptCanOpenWindowsAutomatically=false
  // popup-blocks the navigation before the native rewrite can apply
  // (measured). Production users click with real activation inside the
  // popup; the harness has no input channel into popups, so the opener
  // drives the same anchor click cross-document instead. blob: popups are
  // same-origin with the opener, the click executes inside an evaluation
  // task whose activation WebKit honors (measured), and the navigation
  // still reaches decidePolicy as a nil-target link activation, so the
  // same-popup rewrite evidence below is unchanged.
  popupGesture();
  let nestedClick = false;
  const nestedClickDeadline = Date.now() + 4000;
  while (!nestedClick && Date.now() < nestedClickDeadline) {
    nestedClick = await evaluate<boolean>(`(() => {
      const child = window.popupProbeLastChild;
      if (!child || child.closed) return false;
      const anchor = child.document ? child.document.getElementById("inner-link") : null;
      if (!anchor) return false;
      anchor.click();
      return true;
    })()`);
    if (!nestedClick) await sleep(60);
  }
  assert(nestedClick, "nested inner anchor never became clickable from the opener");
  await until(() => popupWindows.some((event) => event.phase === "title" && event.id === nestedOpen.id && (event.title ?? "").includes("nested-inner opener=yes")), "target=_blank inside popup title");
  assert(!popupWindows.some((event) => event.phase === "open" && event.url === nested.innerUrl), "target=_blank inside popup created another native popup");
  assert(popupWindows.filter((event) => event.phase === "open").length === opensBeforeInner, "target=_blank inside popup increased the popup count");
  web.closePopup(nestedOpen.id);
  await until(() => popupWindows.some((event) => event.phase === "close" && event.id === nestedOpen.id), "nested popup close");
  note("target blank inside popup stayed same-window");
}

async function plainLinkClickProbe() {
  assert(web, "web view ref missing");
  const plainLink = await center("plain");
  web.sendInput({ type: "click", x: plainLink.x, y: plainLink.y });
  await sleep(350);
  assert((await evaluate<string>("location.href")).includes("#middle"), "plain same-frame click was cancelled or did not navigate");
  note("plain click stayed same-frame");
}

async function downloadClickProbe() {
  assert(web, "web view ref missing");
  html.set(downloadHtml());
  await expectLoad(4);
  downloads.length = 0;
  const downloadLink = await center("download");
  web.sendInput({ type: "click", x: downloadLink.x, y: downloadLink.y });
  await sleep(350);
  const downloadProbe = JSON.parse(await evaluate<string>("JSON.stringify(window.downloadProbe)"));
  assert(downloadProbe.clicks === 1, `download link click count ${downloadProbe.clicks} href ${downloadProbe.href}`);
  await until(() => downloads.some((d) => d.state === "finished" || d.state === "failed"), "download terminal event", 10000);
  const startedDownload = downloads.find((d) => d.state === "started");
  const finishedDownload = downloads.find((d) => d.state === "finished");
  const failedDownload = downloads.find((d) => d.state === "failed");
  if (failedDownload) throw new Error(`download failed: ${failedDownload.message ?? "unknown"}`);
  assert(startedDownload && finishedDownload, `download events ${JSON.stringify(downloads)}`);
  assert(startedDownload.id === finishedDownload.id, "download id changed between started and finished");
  assert(finishedDownload.filename === "mybro-download-test.txt", `download filename ${finishedDownload.filename}`);
  // The native side reads the finished file's metadata before emitting
  // `bytes`; NSH's test sandbox refuses even the app's own temporary data
  // directory to `fs/promises`, so the event byte count is the accessible
  // on-disk proof here.
  assert(typeof finishedDownload.bytes === "number" && finishedDownload.bytes === 23, `download byte count ${finishedDownload.bytes}`);
  assert(finishedDownload.path.includes("/downloads/") && finishedDownload.path.endsWith("/mybro-download-test.txt"), `unexpected download path ${finishedDownload.path}`);
  note(`download ${finishedDownload.bytes} bytes`);
}

async function dialogProbes() {
  assert(web, "web view ref missing");
  html.set(dialogHtml());
  await expectLoad(5);
  await evaluate<string>(`(() => {
    window.dialogResults = [];
    setTimeout(() => {
      alert('phase2-alert');
      window.dialogResults.push('alert');
      const confirmed = confirm('phase2-confirm');
      window.dialogResults.push('confirm:' + confirmed);
      const answer = prompt('phase2-prompt', 'phase2-default');
      window.dialogResults.push('prompt:' + answer);
    }, 0);
    return 'scheduled';
  })()`);
  await sleep(1800);
  let dialogResults: string[] = [];
  try {
    dialogResults = await evaluate<string[]>("window.dialogResults", 2500);
  } catch {
    // Without MYBRO_WEBVIEW_TEST_DIALOGS=1 the real modal sheets correctly
    // wait for a human; do not turn that into a hanging automated run.
  }
  if (dialogResults.length === 0) {
    note("dialogs manual/env-gated");
  } else {
    assert(dialogResults.includes("alert"), `alert did not complete: ${JSON.stringify(dialogResults)}`);
    assert(dialogResults.includes("confirm:true"), `confirm did not complete true: ${JSON.stringify(dialogResults)}`);
    assert(dialogResults.includes("prompt:phase2-default"), `prompt did not complete with default: ${JSON.stringify(dialogResults)}`);
    note("dialogs completed");
  }
}

async function spaNavigationProbe() {
  assert(web, "web view ref missing");
  html.set(spaHtml());
  await expectLoad(6);
  navStates.length = 0;
  await evaluate<string>(`document.title = 'SPA pushed'; history.pushState({}, '', '/spa?x=1#frag'); 'pushed'`);
  await until(() => navStates.some((n) => n.url === SPA_URL && n.title === "SPA pushed"), "same-document navigation state");
  const sameDocument = navStates.find((n) => n.url === SPA_URL && n.title === "SPA pushed");
  assert(sameDocument, `pushState states ${JSON.stringify(navStates)}`);
  note("pushState navigationStateChange");
}

async function connectionFailureProbe(): Promise<{ retryNonce: string | null | undefined; baseHtmlLoadsBeforeErrors: number }> {
  assert(web, "web view ref missing");
  errors.length = 0;
  retryHooks = 0;
  clearTabLoadError(SOURCE_TAB_ID);
  errorHtmlOverride.set(undefined);
  fixtureHtmlEnabled.set(false);
  const baseHtmlLoadsBeforeErrors = loadStartStates.filter((state) => state.url === BASE).length;
  web.load({ src: FAIL_URL });
  await until(() => errors.some((event) => event.url === FAIL_URL), "enriched navigation error", 8000);
  const failure = errors.find((event) => event.url === FAIL_URL);
  assert(failure, "missing failing-url error event");
  assert(failure.domain === "NSURLErrorDomain", `error domain ${failure.domain}`);
  assert(failure.nsError === -1004, `error code ${failure.nsError}`);
  assert(typeof failure.message === "string" && failure.message.length > 0, `error message ${failure.message}`);
  assert(failure.code === undefined, `navigation failure fabricated code ${failure.code}`);
  assert(failure.provisional === true, `provisional flag ${failure.provisional}`);
  assert(errorPageDecision(failure), "errorPageDecision rejected the connection failure");
  assert(tabLoadErrors()[SOURCE_TAB_ID]?.url === FAIL_URL, `stored error url ${tabLoadErrors()[SOURCE_TAB_ID]?.url}`);
  const retryNonce = tabLoadErrors()[SOURCE_TAB_ID]?.nonce;
  assert(typeof retryNonce === "string" && /^[0-9a-f]{32}$/.test(retryNonce), "missing 128-bit retry error nonce");
  note(`error ${failure.domain} ${failure.nsError} provisional`);
  return { retryNonce, baseHtmlLoadsBeforeErrors };
}

async function errorPageRetryProbe(retryNonce: string | null | undefined, baseHtmlLoadsBeforeErrors: number) {
  assert(web, "web view ref missing");

  const retryText = await evaluateUntil<string>(
    "document.getElementById('retry')?.textContent || ''",
    (text) => text === "Try Again",
    "generated error page content",
  );
  assert(retryText === "Try Again", `retry button text ${JSON.stringify(retryText)}`);
  const startsBeforeRetry = loadStarts;
  const stateClearsBeforeRetry = errorStateClears;
  const overrideClearsBeforeRetry = errorOverrideClears;
  try {
    await evaluate<string>("document.getElementById('retry').click(); 'retry clicked'", 1000);
  } catch {
    // clicking retry can navigate before the evaluation's own reply returns
  }
  await until(() => retryHooks === 1, "retry message through production webnav wiring");
  await until(() => tabLoadErrors()[SOURCE_TAB_ID]?.nonce === null || tabLoadErrors()[SOURCE_TAB_ID] === undefined, "retry nonce consumption");
  await until(() => loadStarts > startsBeforeRetry, "retry navigation loadStart");
  assert(errorStateClears > stateClearsBeforeRetry, `retry loadStart did not clear the error state; starts ${JSON.stringify(loadStartStates)} pending ${errorPageLoadPending}`);
  assert(errorOverrideClears > overrideClearsBeforeRetry, "retry loadStart did not remove the error html override");
  await until(() => errors.filter((event) => event.url === FAIL_URL).length >= 2, "second failure proving retry reload", 8000);
  const replacementRetryNonce = tabLoadErrors()[SOURCE_TAB_ID]?.nonce;
  assert(typeof replacementRetryNonce === "string" && replacementRetryNonce !== retryNonce, "failed retry did not receive a fresh nonce");
  // The connection failure and the generated-page load can race the harness
  // statements above. Count base-URL document loads from a checkpoint taken
  // before the first failure: the first and second generated error pages
  // are the two new loads. Titles cannot identify them because loadStart
  // reports the previous document's title.
  await until(
    () => loadStartStates.filter((state) => state.url === BASE).length >= baseHtmlLoadsBeforeErrors + 2,
    "second error page loadStart",
  );
  note("error page retry reloaded failing url");
}

async function htmlRemovalProbe() {
  assert(web, "web view ref missing");
  const removalProbe = "<!doctype html><html><head><title>removal probe</title></head><body>removal probe</body></html>";
  const startsBeforeRemovalProbe = loadStarts;
  errorHtmlOverride.set(removalProbe);
  await until(() => loadStarts > startsBeforeRemovalProbe, "removal probe html loadStart");
  const startsBeforeRemoval = loadStarts;
  errorHtmlOverride.set(undefined);
  await sleep(500);
  assert(loadStarts === startsBeforeRemoval, "removing html unexpectedly reloaded the stale src prop");
  note("html removal did not reload stale src");
}

async function tlsForgeryNegativeProbe() {
  assert(web, "web view ref missing");
  clearTabLoadError(SOURCE_TAB_ID);
  errorHtmlOverride.set(undefined);
  errorPageLoadPending = false;
  errors.length = 0;
  proceedHooks = 0;
  insecureCommands.length = 0;
  bridgeMessages.length = 0;
  // Reproduce the audit's attack shape: the old document spams both missing-
  // nonce and wrong-nonce commands while the TLS failure and generated error
  // page are racing into place. Neither may register an exception or reload.
  await evaluate<string>(`window.mybroForgeCount = 0; window.mybroForgeTimer = setInterval(function(){
    window.mybroForgeCount += 1;
    window.nsh.postMessage(JSON.stringify({type:"mybro:proceed-insecure"}));
    window.nsh.postMessage(JSON.stringify({type:"mybro:proceed-insecure",nonce:"ffffffffffffffffffffffffffffffff"}));
  }, 1); 'forgery armed'`);
  web.load({ src: TLS_URL });
  await until(() => errors.some((event) => event.url === TLS_URL), "self-signed TLS navigation error", 8000);
  // If the interval died with the old document before the error state was
  // visible, post the same forged messages directly from the active page.
  // Either path is page-controlled input over the production bridge.
  try {
    await evaluate<string>(`window.nsh.postMessage(JSON.stringify({type:"mybro:proceed-insecure"}));
      window.nsh.postMessage(JSON.stringify({type:"mybro:proceed-insecure",nonce:"ffffffffffffffffffffffffffffffff"}));
      'forged directly'`, 1000);
  } catch {
    // The generated page may replace the document mid-evaluation; the spam
    // above still counts as the same attacker-controlled input.
  }
  await sleep(500);
  const forgedCount = bridgeMessages.filter((data) => data.includes("mybro:proceed-insecure")).length;
  assert(forgedCount > 0, "TLS negative test did not receive any forged proceed messages");
  assert(insecureCommands.length === 0, `forged proceed registered certificate exceptions ${JSON.stringify(insecureCommands)}`);
  assert(errors.filter((event) => event.url === TLS_URL).length === 1, `forged proceed caused another TLS navigation/error ${JSON.stringify(errors)}`);
  assert(!navStates.some((state) => state.url === TLS_URL && state.loading === false), `forged proceed committed the TLS page ${JSON.stringify(navStates)}`);
  note(`forged proceed ignored ${forgedCount}x`);
  const tlsFailure = errors.find((event) => event.url === TLS_URL);
  assert(tlsFailure, "missing TLS failure event");
  assert(tlsFailure.domain === "NSURLErrorDomain", `TLS error domain ${tlsFailure.domain}`);
  assert(tlsFailure.nsError === -1200 || tlsFailure.nsError === -1202, `TLS error code ${tlsFailure.nsError}; start the self-signed test server on 127.0.0.1:18443`);
  assert(errorPageDecision(tlsFailure), "errorPageDecision rejected the TLS failure");
  assert(tabLoadErrors()[SOURCE_TAB_ID]?.url === TLS_URL, `stored TLS error url ${tabLoadErrors()[SOURCE_TAB_ID]?.url}`);
  assert(typeof tabLoadErrors()[SOURCE_TAB_ID]?.nonce === "string", "TLS error state lost its nonce before the real error-page action");
  note(`tls error ${tlsFailure.nsError}`);
}

async function tlsProceedAnywayProbe() {
  assert(web, "web view ref missing");

  const proceedText = await evaluateUntil<string>(
    "document.getElementById('proceed-insecure')?.textContent || ''",
    (text) => text === "Proceed anyway (unsafe)",
    "TLS proceed action",
  );
  assert(proceedText === "Proceed anyway (unsafe)", `proceed button text ${JSON.stringify(proceedText)}`);
  const loadsBeforeProceed = loads;
  const proceedHooksBeforeRealClick = proceedHooks;
  try {
    await evaluate<string>("document.getElementById('proceed-insecure').click(); 'proceed clicked'", 1000);
  } catch {
    // clicking proceed can navigate before the evaluation's own reply returns
  }
  await until(() => proceedHooks > proceedHooksBeforeRealClick, "proceed message through production webnav wiring");
  assert(insecureCommands.slice().length === 1, `real nonce did not reach allowInsecure exactly once ${JSON.stringify(insecureCommands)}`);
  await until(() => loads > loadsBeforeProceed, "TLS proceed-anyway load", 10000);
  let tlsLocation = "";
  try {
    tlsLocation = await evaluateUntil<string>("location.href", (url) => url === TLS_URL, "TLS final location");
  } catch (error) {
    let current = "<evaluate failed>";
    try {
      current = await evaluate<string>("location.href", 1000);
    } catch {}
    throw new Error(`${error instanceof Error ? error.message : String(error)}; current=${current}; errors=${JSON.stringify(errors)}; starts=${JSON.stringify(loadStartStates.slice(-8))}`);
  }
  assert(tlsLocation === TLS_URL, `TLS final location ${tlsLocation}`);
  assert(errors.filter((event) => event.url === TLS_URL).length === 1, `TLS navigation failed again after the exception ${JSON.stringify(errors)}`);
  note("TLS proceed anyway loaded self-signed host");
}

async function explicitDownloadProbes() {
  assert(web, "web view ref missing");
  const explicitDownloadStart = downloads.length;
  web.startDownload(TLS_URL);
  await until(() => downloads.slice(explicitDownloadStart).some((event) => event.state === "finished" || event.state === "failed"), "explicit startDownload terminal event", 10000);
  const explicitEvents = downloads.slice(explicitDownloadStart);
  const explicitStarted = explicitEvents.find((event) => event.state === "started");
  const explicitFinished = explicitEvents.find((event) => event.state === "finished");
  const explicitFailed = explicitEvents.find((event) => event.state === "failed");
  if (explicitFailed) throw new Error(`explicit startDownload failed: ${explicitFailed.message ?? "unknown"}`);
  assert(explicitStarted && explicitFinished, `explicit startDownload events ${JSON.stringify(explicitEvents)}`);
  assert(explicitStarted.id === explicitFinished.id, "explicit startDownload id changed");
  assert(explicitFinished.url === TLS_URL, `explicit startDownload url ${explicitFinished.url}`);
  note("startDownload finished through download delegate");

  const cancelDownloadStart = downloads.length;
  web.startDownload("http://127.0.0.1:18080/slow-download");
  await until(() => downloads.slice(cancelDownloadStart).some((event) => event.state === "started"), "slow download started event", 10000);
  const cancelStarted = downloads.slice(cancelDownloadStart).find((event) => event.state === "started");
  assert(cancelStarted, `slow download events ${JSON.stringify(downloads.slice(cancelDownloadStart))}`);
  web.cancelDownload(cancelStarted.id);
  await until(
    () => downloads.slice(cancelDownloadStart).some((event) => event.state === "cancelled" && event.id === cancelStarted.id),
    "cancelDownload cancellation event",
    10000,
  );
  const cancelEvents = downloads.slice(cancelDownloadStart).filter((event) => event.id === cancelStarted.id);
  assert(!cancelEvents.some((event) => event.state === "failed"), `cancel surfaced as failed ${JSON.stringify(cancelEvents)}`);
  assert(cancelEvents.find((event) => event.state === "cancelled")?.reason === "app", `cancel reason ${JSON.stringify(cancelEvents)}`);
  note("cancelDownload cancelled a slow transfer");
}
async function run() {
  try {
    seedIntegrationStore();
    await loadSiteSettings();
    for (const origin of [ZOOM_ORIGIN, "http://127.0.0.1:18080", "http://deny.localhost:18080", PRIVATE_NOTIFICATION_ORIGIN]) {
      forgetSiteSettings(origin);
    }
    assert(web, "web view ref missing");
    status.set("running");
    await expectLoad(1);
    await contentBlockingProbes();

    await until(() => privateNavStates.length > 0, "incognito navigation diagnostic");
    assert(privateNavStates.every((state) => state.dataStorePersistent === false), `incognito data store diagnostics ${JSON.stringify(privateNavStates)}`);
    assert(navStates.some((state) => state.dataStorePersistent === true), `default data store diagnostics ${JSON.stringify(navStates)}`);
    note("incognito data store non-persistent");
    // The thumbnail refusal probes need these diagnostic webviews still
    // mounted; they run before the teardown below on purpose.
    await thumbnailRefusalProbes();
    // The diagnostic is proven at birth; remove that second web view before the
    // rest of the harness so unrelated permission/process probes have only the
    // control component live.
    blockingProbeVisible.set(false);
    privateProbeVisible.set(false);
    await sleep(300);

    await zoomAndTrustedInputProbes();

    await geolocationProbe();

    await firstRealPopupProbe();

    const firstPopupCloseId = await simultaneousPopupProbes();

    await burstRefusalProbe();

    await popupCycleProbes(firstPopupCloseId);

    await nestedPopupProbe();

    await targetBlankAndBridgeProbes();

    await externalNavigationProbes();

    await plainLinkClickProbe();

    await downloadClickProbe();

    await pdfSaveProbe();

    await dialogProbes();

    await spaNavigationProbe();

    const failureCheckpoint = await connectionFailureProbe();

    await errorPageRetryProbe(failureCheckpoint.retryNonce, failureCheckpoint.baseHtmlLoadsBeforeErrors);

    await htmlRemovalProbe();

    await tlsForgeryNegativeProbe();

    await tlsProceedAnywayProbe();

    assert(progressEvents.length > 0, `no estimatedProgress events reached TS ${JSON.stringify(progressEvents)}`);
    assert(progressEvents.every((event) => event.progress >= 0 && event.progress <= 1), `progress out of range ${JSON.stringify(progressEvents)}`);
    note(`progress events ${progressEvents.length} in range`);

    await explicitDownloadProbes();

    await vaultProbes();

    await shellFileNavigationProbes();

    await notificationProbes();
    await zoomPersistenceProbes();
    await closeProtectionProbes();
    await closeFlowIntegrationProbes();
    await thumbnailProbes();
    await interactionStateProbes();
    // The blank probe runs last: it is measurement-only, its strip resizes
    // the window layout while mounted, and it must not perturb any earlier
    // probe's geometry or timing.
    await blankLoadProbes();
    for (const origin of [ZOOM_ORIGIN, "http://127.0.0.1:18080", "http://deny.localhost:18080", PRIVATE_NOTIFICATION_ORIGIN]) {
      forgetSiteSettings(origin);
    }
    await sleep(500);

    status.set("PHASE2 PASS");
  } catch (error) {
    fail(error);
  }
}

// The thumbnail decode probe element: mounted only while a probe run arms
// it, so a stray decode of empty state can never produce a bogus result.
// Structural switching goes through If — component-body branching does not
// reevaluate in this runtime.
function ThumbImageProbe() {
  return (
    <If when={thumbImageSrc() !== ""}>
      {() => (
        <Image
          testID="thumb-image-probe"
          src={thumbImageSrc()}
          style={{ width: 8, height: 8 }}
          onLoad={(event) => {
            thumbImageResult.pixels = { width: event.size.width, height: event.size.height };
          }}
          onError={(event) => {
            thumbImageResult.error = event.message;
          }}
        />
      )}
    </If>
  );
}

function harnessHtmlDocument(): string | undefined {
  return fixtureHtmlEnabled() ? (errorHtmlOverride() ?? html()) : errorHtmlOverride();
}

// The probe mounts stay in logical pairs. Besides keeping the outer harness
// readable, this prevents one giant conditional block from hiding a mistake in
// an unrelated probe behind complexity noise. Visual overlap is irrelevant —
// each fixed-size probe webview is mounted one at a time.
function InteractionMainProbeViews() {
  return (
    <View style={{ width: 0, height: 0, overflow: "visible" }}>
      {interactionSourceVisible() && interactionTestView("interaction-source-web", { src: interactionUrls.source })}
      {interactionRestoredVisible() && interactionTestView("interaction-restored-web", { src: interactionUrls.restored, interactionStateKey: "interaction-main" })}
    </View>
  );
}

function InteractionFallbackProbeViews() {
  return (
    <View style={{ width: 0, height: 0, overflow: "visible" }}>
      {interactionReuseVisible() && interactionTestView("interaction-reuse-web", { src: interactionUrls.reuse, interactionStateKey: "interaction-main" })}
      {interactionCorruptVisible() && interactionTestView("interaction-corrupt-web", { src: interactionUrls.corrupt, interactionStateKey: "interaction-corrupt" })}
    </View>
  );
}

function InteractionIncognitoProbeViews() {
  return (
    <View style={{ width: 0, height: 0, overflow: "visible" }}>
      {interactionIncognitoSourceVisible() && interactionTestView("interaction-incognito-source-web", { src: interactionUrls.incognitoSource, incognito: true })}
      {interactionIncognitoRestoredVisible() && interactionTestView("interaction-incognito-restored-web", { src: interactionUrls.incognitoRestored, interactionStateKey: "interaction-private" })}
    </View>
  );
}

function InteractionHtmlProbeViews() {
  return (
    <View style={{ width: 0, height: 0, overflow: "visible" }}>
      {interactionHtmlSourceVisible() && interactionTestView("interaction-html-source-web", { html: INTERACTION_HTML })}
      {interactionHtmlRestoredVisible() && interactionTestView("interaction-html-restored-web", { src: interactionUrls.htmlRestored, interactionStateKey: "interaction-html" })}
    </View>
  );
}

function InteractionFileProbeViews() {
  return (
    <View style={{ width: 0, height: 0, overflow: "visible" }}>
      {interactionFileSourceVisible() && interactionTestView("interaction-file-source-web", { src: FILE_URL })}
      {interactionFileRestoredVisible() && interactionTestView("interaction-file-restored-web", { src: interactionUrls.fileRestored, interactionStateKey: "interaction-file" })}
    </View>
  );
}

function InteractionProbeViews() {
  return (
    <View style={{ width: 0, height: 0, overflow: "visible" }}>
      <InteractionMainProbeViews />
      <InteractionFallbackProbeViews />
      <InteractionIncognitoProbeViews />
      <InteractionHtmlProbeViews />
      <InteractionFileProbeViews />
    </View>
  );
}

function MainProbeView() {
  return (
<MyBroWebView
  testID="phase2-web"
  style={{ flex: 1 }}
  html={harnessHtmlDocument()}
  baseUrl={BASE}
  pageZoom={zoom()}
  sitePermissions={sitePermissionSnapshot()}
  desktop={{ allowsBackForwardNavigationGestures: true }}
  injectedJavaScriptBeforeContentLoaded={NAV_BRIDGE_SCRIPT + "\n" + VAULT_CAPTURE_SCRIPT + "\n" + GEOLOCATION_SCRIPT + "\n" + NOTIFICATION_SCRIPT}
  ref={(node) => {
    web = node;
    if (node && !started) {
      started = true;
      setTimeout(() => void run(), 100);
    }
  }}
  onLoad={() => {
    loads += 1;
  }}
  onLoadStart={handleLoadStart}
  onError={handleError}
  onNavigationStateChange={(event) => navStates.push({ ...event })}
  onProgress={(event) => progressEvents.push({ ...event })}
  onPopup={(event) => {
    popups.push(event);
    openNavUrl(event.url, SOURCE_TAB_ID, {}, harnessExternalOpenDeps);
  }}
  onPopupWindow={(event) => popupWindows.push({ ...event })}
  onCloseProbe={(event) => handleCloseProbeResult(SOURCE_TAB_ID, event)}
  onVaultSavePrompt={(event) => vaultPrompts.push({ ...event })}
  onVaultFillPrompt={(event) => vaultFillPrompts.push({ ...event })}
  onVaultState={(event) => vaultStates.push({ ...event })}
  onVaultError={(event) => vaultErrors.push({ ...event })}
  onOpenInNewTab={(event) => {
    newTabs.push(event);
    openNavUrl(event.url, SOURCE_TAB_ID, { background: event.modifiers.command === true }, harnessExternalOpenDeps);
  }}
  onExternalNavigation={(event) => {
    externalNavigations.push({ ...event });
    requestExternalOpen(
      event.url,
      { tabId: SOURCE_TAB_ID, origin: event.origin ?? "" },
      harnessExternalOpenDeps,
    );
  }}
  onWebNotification={(event) => handleWebNotification(event, acknowledgeWebNotificationForHarness)}
  onSitePermission={recordSitePermission}
  onMessage={(event) => {
    bridgeMessages.push(event.data);
    handleBridgeMessage(event.data);
  }}
  onDownload={(event) => downloads.push({ ...event })}
  onPdfSaved={(event) => pdfSavedEvents.push({ ...event })}
  onPdfSaveFailed={(event) => pdfFailedEvents.push({ ...event })}
      />
  );
}

function PrivateProbeView() {
  return (
    <MyBroWebView
      testID="private-web"
      incognito
      src={contentProbeUrl("incognito")}
      // Sized past the degenerate-width capture refusal on purpose: the
      // thumbnail probe's missing incognito file can then be attributed
      // to the privacy gate alone. It unmounts seconds into the run.
      style={{ width: 96, height: 64 }}
      ref={(node) => {
        privateWeb = node;
      }}
      onNavigationStateChange={(event) => privateNavStates.push({ ...event })}
    />
  );
}

function VaultInsecureProbeView() {
  return (
    <MyBroWebView
      testID="vault-insecure-web"
      html={"<!doctype html><html><body>insecure vault fixture</body></html>"}
      baseUrl={VAULT_INSECURE_BASE}
      style={{ width: 1, height: 1 }}
      injectedJavaScriptBeforeContentLoaded={VAULT_CAPTURE_SCRIPT}
      ref={(node) => {
        vaultInsecureWeb = node;
      }}
      onLoad={() => {
        vaultInsecureProbeLoads += 1;
      }}
      onMessage={(event) => bridgeMessages.push(event.data)}
      onVaultSavePrompt={(event) => vaultPrompts.push({ ...event })}
      onVaultFillPrompt={(event) => vaultFillPrompts.push({ ...event })}
      onVaultState={(event) => vaultStates.push({ ...event })}
      onVaultError={(event) => vaultErrors.push({ ...event })}
    />
  );
}

function VaultPrivateProbeView() {
  return (
    <MyBroWebView
      testID="vault-private-web"
      incognito
      src={VAULT_PRIVATE_URL}
      style={{ width: 1, height: 1 }}
      injectedJavaScriptBeforeContentLoaded={VAULT_CAPTURE_SCRIPT}
      ref={(node) => {
        vaultPrivateWeb = node;
      }}
      onLoad={() => {
        vaultPrivateProbeLoads += 1;
      }}
      onMessage={(event) => bridgeMessages.push(event.data)}
      onVaultSavePrompt={(event) => vaultPrompts.push({ ...event })}
      onVaultFillPrompt={(event) => vaultFillPrompts.push({ ...event })}
      onVaultState={(event) => vaultStates.push({ ...event })}
      onVaultError={(event) => vaultErrors.push({ ...event })}
    />
  );
}

function PermissionProbeView() {
  return (
    <MyBroWebView
      testID="permission-memory-web"
      src={DENIED_NOTIFICATION_URL}
      style={{ width: 1, height: 1 }}
      injectedJavaScriptBeforeContentLoaded={NOTIFICATION_SCRIPT}
      sitePermissions={sitePermissionSnapshot()}
      ref={(node) => {
        permissionProbeWeb = node;
      }}
      onLoad={() => {
        permissionProbeLoads += 1;
      }}
      onSitePermission={recordSitePermission}
    />
  );
}

function PrivatePermissionProbeView() {
  return (
    <MyBroWebView
      testID="private-permission-memory-web"
      incognito
      src={PRIVATE_NOTIFICATION_URL}
      style={{ width: 1, height: 1 }}
      injectedJavaScriptBeforeContentLoaded={NOTIFICATION_SCRIPT}
      sitePermissions={sitePermissionSnapshot()}
      ref={(node) => {
        privatePermissionWeb = node;
      }}
      onLoad={() => {
        privatePermissionProbeLoads += 1;
      }}
      onSitePermission={recordPrivateSitePermission}
    />
  );
}

function ZoomFirstProbeView() {
  return (
    <MyBroWebView
      testID="zoom-persistence-first-web"
      src={zoomProbeUrl("first")}
      style={{ width: 320, height: 90 }}
      pageZoom={zoomFirstLevel()}
      ref={(node) => {
        zoomFirstWeb = node;
      }}
      onLoad={() => {
        zoomFirstProbeLoads += 1;
      }}
    />
  );
}

function ZoomSecondProbeView() {
  return (
    <MyBroWebView
      testID="zoom-persistence-second-web"
      src={zoomProbeUrl("second")}
      style={{ width: 320, height: 90 }}
      pageZoom={siteSettings().sites[ZOOM_ORIGIN]?.zoom ?? 1}
      ref={(node) => {
        zoomSecondWeb = node;
      }}
      onLoad={() => {
        zoomSecondProbeLoads += 1;
      }}
    />
  );
}

function Harness() {
  return (
    <View style={{ flex: 1, backgroundColor: "#ffffff" }}>
      <View style={{ height: 68, padding: 6 }}>
        <View style={{ height: 14, flexDirection: "row", alignItems: "center" }}>
          <Input
            testID="pdf-file-probe"
            defaultValue=""
            pasteBehavior="report"
            style={{ width: 30, height: 10, fontSize: 1 }}
            onPaste={(event) => {
              const uri = event.uris[0];
              if (uri) void verifyPastedPdf(uri);
              else pdfVerification.set("error:no file uri in paste");
            }}
          />
          <Input
            testID="blank-probe-ack"
            defaultValue=""
            pasteBehavior="report"
            style={{ width: 30, height: 10, fontSize: 1 }}
            onPaste={(event) => {
              if (event.text) blankAcks.push(event.text);
            }}
          />
          <Text testID="blank-stage" style={{ fontSize: 1 }}>{blankStage()}</Text>
          <Text testID="pdf-stage" style={{ fontSize: 1 }}>{pdfStage() ? `PDFSTAGE ${pdfStage()}` : ""}</Text>
          <Text testID="pdf-path" style={{ fontSize: 1 }}>{pdfProbePath() ? `PDFPATH ${pdfProbePath()}` : ""}</Text>
          <ThumbImageProbe />
        </View>
        <Text testID="status">{status()}</Text>
        <Text testID="details" style={{ fontSize: 10 }}>{details()}</Text>
      </View>
      {webviewsVisible() && blockingProbeVisible() && (
        <MyBroWebView
          testID="content-blocking-first-web"
          src={contentProbeUrl("first")}
          style={{ width: 1, height: 1 }}
          ref={(node) => {
            firstBlockingWeb = node;
          }}
          onNavigationStateChange={(event) => firstBlockingNavStates.push({ ...event })}
        />
      )}
      {webviewsVisible() && (
      <MainProbeView />
      )}
      {webviewsVisible() && privateProbeVisible() && (
        <PrivateProbeView />
      )}
      {vaultInsecureVisible() && (
        <VaultInsecureProbeView />
      )}
      {vaultPrivateVisible() && (
        <VaultPrivateProbeView />
      )}
      {permissionProbeVisible() && (
        <PermissionProbeView />
      )}
      {privatePermissionProbeVisible() && (
        <PrivatePermissionProbeView />
      )}
      {zoomPersistenceVisible() && (
        <ZoomFirstProbeView />
      )}
      {zoomSecondVisible() && (
        <ZoomSecondProbeView />
      )}
      <InteractionProbeViews />
      {blankProbeMounted() && (
        // The strip's geometry is the analyzer's coordinate system: the
        // magenta and cyan swatches are unique in the window, so offline PNG
        // analysis can locate the probe region between them regardless of
        // backing scale or layout shifts. The orange container is what a
        // correctly hidden webview leaves visible — a hidden-stage
        // screenshot that is not orange proves nothing about the webview.
        <View testID="blank-probe-strip" style={{ height: 110, flexDirection: "row", alignItems: "center", backgroundColor: "#ffffff" }}>
          <View testID="blank-marker-a" style={{ width: 10, height: 100, backgroundColor: "#ff00ff" }} />
          <View testID="blank-probe-container" style={{ width: 320, height: 100, backgroundColor: "#ff8000" }}>
            <View class={blankHidden() ? "hidden" : ""} style={{ flex: 1 }}>
              <MyBroWebView
                testID="blank-probe-web"
                src="about:blank"
                style={{ flex: 1 }}
                ref={(node) => {
                  blankWeb = node;
                }}
                onLoad={() => {
                  blankLoads += 1;
                  blankNavEvents.push({ cycle: blankCycleName, kind: "load", at: Date.now(), url: "" });
                }}
                onLoadStart={(event) => {
                  blankNavEvents.push({ cycle: blankCycleName, kind: "start", at: Date.now(), url: event.url ?? "" });
                }}
                onError={(event) => {
                  blankNavEvents.push({ cycle: blankCycleName, kind: `error:${event.message ?? "?"}`, at: Date.now(), url: event.url ?? "" });
                }}
                onNavigationStateChange={(event) => {
                  blankNavEvents.push({ cycle: blankCycleName, kind: event.loading ? "nav-loading" : "nav-idle", at: Date.now(), url: event.url ?? "" });
                }}
              />
            </View>
          </View>
          <View testID="blank-marker-b" style={{ width: 10, height: 100, backgroundColor: "#00ffff" }} />
        </View>
      )}
    </View>
  );
}

mount(() => (
  <Window id="main" title="mybro webview phase2 harness" defaultSize={{ width: 800, height: 600 }}>
    <Harness />
  </Window>
));
