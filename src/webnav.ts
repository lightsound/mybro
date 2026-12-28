// web content navigation bridge: the before-content script captures middle
// clicks and page context menus inside pages and reports them over the
// same window.nsh.postMessage channel as the scroll,
// title and favicon reports. its message types are "mybro:*" namespaced so
// they never collide with the bare names those reports use.
import { Clipboard, openUrl, signal } from "nsh";
import { Menu, type MenuItem } from "nsh/desktop";
import { AlertDialog } from "nsh/base";
import { openUrlInNewTab, tabs } from "./store";
import { fieldOf, serializedInstallerSource, type PageMessage, type PageObject } from "./injectedscript";
import { cleanLinkUrl } from "./linkclean";
import type { ContextMenuReport, NavElement, NavEvent, NavWindow } from "./navpage";

// runs before the page's own scripts on every document. the guard keeps a
// second run in the same window (a document the engine revisits) from
// stacking listeners; window.nsh may land a beat after the script, so the
// install retries briefly before giving up. the body stays self-contained
// because the injected source below is its compiled .toString()
export function installNavBridge(win: NavWindow): void {
  if (win.__mybroNav) return;
  win.__mybroNav = true;
  var install = function() {
    var post = function(m: PageObject) {
      try { win.nsh!.postMessage!(JSON.stringify(m)); } catch (e) {}
    };
    var SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
    var BLOCKED: Record<string, number> = { javascript: 1, data: 1, file: 1, blob: 1, vbscript: 1, filesystem: 1, about: 1, chrome: 1, "chrome-extension": 1 };
    var schemeOf = function(url: string) {
      var m = SCHEME.exec(url);
      return m ? m[1].toLowerCase() : "";
    };
    var isWeb = function(url: string) { var s = schemeOf(url); return s === "http" || s === "https"; };
    var isExternal = function(url: string) { var s = schemeOf(url); return !!s && !isWeb(url) && !BLOCKED[s]; };
    // SVG links expose href/target as SVGAnimatedString, not strings
    var hrefOf = function(a: NavElement) {
      var h = a.href;
      return typeof h === "string" ? h : (h && h.baseVal) || "";
    };
    var closestOf = function(t: NavElement | null | undefined, selector: string) {
      if (!t || !t.closest) return null;
      try { return t.closest(selector); } catch (e) { return null; }
    };
    var anchorOf = function(t: NavElement | null | undefined) { return closestOf(t, "a[href],area[href]"); };
    var imageOf = function(t: NavElement | null | undefined) { return closestOf(t, "img"); };
    var editableOf = function(t: NavElement | null | undefined) { return closestOf(t, "input,textarea,[contenteditable]"); };
    var selectionHasText = function() {
      try {
        var selection = win.getSelection && win.getSelection();
        return !!(selection && !selection.isCollapsed && String(selection).length);
      } catch (e) { return false; }
    };
    var postOpen = function(url: string, background: boolean) {
      if (isWeb(url)) post({ type: "mybro:open-tab", url: url, background: !!background });
      else if (isExternal(url)) post({ type: "mybro:open-external", url: url });
    };
    // the status overlay's page-side state: only transitions across the
    // link/no-link boundary (or between different urls) are worth a post
    var hoverUrl = "";
    var usableHoverUrl = function(t: NavElement | null | undefined) {
      var a = anchorOf(t);
      if (!a) return "";
      var url = hrefOf(a);
      return url && (isWeb(url) || isExternal(url)) ? url : "";
    };
    var postHover = function(url: string) {
      if (url === hoverUrl) return;
      hoverUrl = url;
      if (url) post({ type: "mybro:hover", url: url });
      else post({ type: "mybro:hover" });
    };
    var onHoverOver = function(e: NavEvent) {
      postHover(usableHoverUrl(e.target));
    };
    var onHoverOut = function(e: NavEvent) {
      if (!anchorOf(e.target)) return;
      // the related target is where the pointer actually went: inside the
      // same anchor this is a no-op, in another anchor it is that url once,
      // and outside anchors it clears — no clear/post pair between links
      postHover(usableHoverUrl(e.relatedTarget));
    };
    var onAux = function(e: NavEvent) {
      if (e.button !== 1) return; // middle click only; the right button is contextmenu
      var a = anchorOf(e.target);
      if (!a) return;
      var url = hrefOf(a);
      if (!url) return;
      if (isWeb(url) && a.hasAttribute && a.hasAttribute("download")) return;
      e.preventDefault();
      postOpen(url, true);
    };
    var menuImageUrlOf = function(img: NavElement | null) {
      if (!img) return "";
      var u = img.currentSrc || img.src || "";
      return isWeb(u) || isExternal(u) ? u : "";
    };
    var menuLinkPayloadOf = function(a: NavElement | null) {
      var url = a ? hrefOf(a) : "";
      if (!url || !(isWeb(url) || isExternal(url))) return null;
      return { url: url, text: ((a!.textContent || "").replace(/\s+/g, " ")).trim().slice(0, 200) };
    };
    var onMenu = function(e: NavEvent) {
      if (e.defaultPrevented) return; // the page already handled its own menu
      // text editing and selected text keep the platform's own menu; other
      // page surfaces get mybro's menu so page-level actions are available
      if (editableOf(e.target) || selectionHasText()) return;
      e.preventDefault();
      var m: ContextMenuReport = { type: "mybro:context-menu" };
      var link = menuLinkPayloadOf(anchorOf(e.target));
      if (link) m.link = link;
      var imgUrl = menuImageUrlOf(imageOf(e.target));
      if (imgUrl) m.image = { url: imgUrl };
      post(m);
    };
    win.addEventListener("auxclick", onAux, true);
    win.addEventListener("contextmenu", onMenu, false);
    win.addEventListener("mouseover", onHoverOver, true);
    win.addEventListener("mouseout", onHoverOut, true);
  };
  var tries = 0;
  var boot = function() {
    if (win.nsh && win.nsh.postMessage) { install(); return; }
    if (++tries < 100 && win.setTimeout) win.setTimeout(boot, 50);
  };
  boot();
}

export const NAV_BRIDGE_SCRIPT = `(${serializedInstallerSource(installNavBridge)})(window);`;

const NAV_SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
// schemes that must never become a mybro tab or an external open
const NAV_BLOCKED = new Set(["javascript", "data", "file", "blob", "vbscript", "filesystem", "about", "chrome", "chrome-extension"]);

// what mybro does with an absolute url: web pages become tabs, other
// registered-app schemes go to the OS, anything else is dropped
export function classifyNavUrl(url: string): "tab" | "external" | "ignore" {
  const m = NAV_SCHEME.exec(url);
  if (!m) return "ignore";
  const scheme = m[1].toLowerCase();
  if (scheme === "http" || scheme === "https") return "tab";
  if (NAV_BLOCKED.has(scheme)) return "ignore";
  return "external";
}

// a url reported by the page becomes a safe absolute url or null. the page
// resolves hrefs itself; anything without a scheme or on the blocked list
// is refused here again. this is the scheme boundary, while confirmation is
// the trust boundary for the external schemes it accepts
export function sanitizeNavUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const url = raw.trim();
  const m = NAV_SCHEME.exec(url);
  if (!m || NAV_BLOCKED.has(m[1].toLowerCase())) return null;
  return url;
}

export type ExternalOpener = (url: string) => Promise<unknown>;

export type ExternalOpenSource = {
  tabId?: string;
  origin?: string;
};

export type ExternalOpenPrompt = {
  id: number;
  url: string;
  scheme: string;
  tabId: string;
  origin: string;
};

export type ExternalOpenConfirmer = (prompt: ExternalOpenPrompt) => Promise<boolean>;
export type ExternalOpenDeps = {
  opener?: ExternalOpener;
  confirm?: ExternalOpenConfirmer;
  now?: () => number;
};
export type ExternalOpenOutcome = "prompt" | "invalid" | "busy" | "burst";

// the browser-chrome pending state is deliberately inspectable: it lets the
// real-machine harness prove that activation reaches confirmation rather than
// reaching the OS open call directly. pages cannot read this module state.
export const externalOpenPrompts = signal<ExternalOpenPrompt[]>([]);
const pendingExternalOpens = new Map<string, ExternalOpenPrompt>();
let recentExternalOpenRequests: number[] = [];
let nextExternalOpenPromptId = 1;

function publishExternalOpenPrompts() {
  externalOpenPrompts.set([...pendingExternalOpens.values()]);
}

const BURST_WINDOW_MS = 10_000;
const BURST_LIMIT = 3;

// pure sliding-window admission. the first BURST_LIMIT requests are admitted;
// further requests are dropped without extending the window, so the limiter
// clears as the admitted requests age out.
export function burstWindowAdmission(recent: readonly number[], now: number): { admitted: boolean; recent: number[] } {
  const kept = recent.filter((at) => now - at < BURST_WINDOW_MS);
  if (kept.length >= BURST_LIMIT) return { admitted: false, recent: kept };
  return { admitted: true, recent: [...kept, now] };
}

// test isolation for the module-level burst/pending state. production callers
// must not reset another tab's live prompt.
export function resetExternalOpenStateForTests() {
  recentExternalOpenRequests = [];
  pendingExternalOpens.clear();
  publishExternalOpenPrompts();
}

function truncateExternalOpenUrl(url: string, max = 480): string {
  if (url.length <= max) return url;
  const head = Math.ceil((max - 1) * 0.72);
  const tail = max - 1 - head;
  return `${url.slice(0, head)}…${url.slice(url.length - tail)}`;
}

export function externalOpenPromptText(prompt: Pick<ExternalOpenPrompt, "url" | "scheme" | "origin">) {
  const requester = prompt.origin || "A page";
  return {
    title: "Open external application?",
    description: `${requester} wants to open this link in another application:\n\nScheme: ${prompt.scheme}\n\n${truncateExternalOpenUrl(prompt.url)}`,
  };
}

async function confirmExternalOpen(prompt: ExternalOpenPrompt): Promise<boolean> {
  const text = externalOpenPromptText(prompt);
  const result = await AlertDialog.show({
    title: text.title,
    description: text.description,
    actions: [
      { label: "Cancel", id: "cancel", role: "cancel" },
      { label: "Open", id: "open", role: "default" },
    ],
    closeOnEscape: true,
  });
  return result.action === "open";
}

function finishExternalOpen(prompt: ExternalOpenPrompt, opener: ExternalOpener, open: boolean) {
  const key = prompt.tabId;
  if (pendingExternalOpens.get(key)?.id !== prompt.id) return;
  pendingExternalOpens.delete(key);
  publishExternalOpenPrompts();
  if (!open) return;
  try {
    void opener(prompt.url).catch(() => {});
  } catch {
    // an opener failure must not reopen or corrupt the cleared prompt state
  }
}

function originOfTabUrl(tabId: string): string {
  try {
    const origin = new URL(tabs()[tabId]?.url ?? "").origin;
    return origin === "null" ? "" : origin;
  } catch {
    return "";
  }
}

function externalSourceForTab(tabId: string): ExternalOpenSource {
  return { tabId, origin: originOfTabUrl(tabId) };
}

// the single funnel for every external-application launch. webkit's
// navigationType cannot distinguish a human click from a script-synthesized
// element.click(), and mybro:open-external is page-forgeable by design, so
// this browser-chrome confirmation is the actual trust boundary. sanitize the
// URL again here even when a producer already did.
function externalOpenSchemeOf(url: string): string {
  return NAV_SCHEME.exec(url)?.[1]?.toLowerCase() ?? "";
}

// The confirmation is awaited out of band: a synchronous throw of a hostile
// or broken confirmer is a denial, and every settled decision finishes the
// prompt exactly once, open or not.
function awaitExternalOpenDecision(prompt: ExternalOpenPrompt, deps: ExternalOpenDeps) {
  const confirm = deps.confirm ?? confirmExternalOpen;
  const opener = deps.opener ?? openUrl;
  let decision: Promise<boolean>;
  try {
    decision = Promise.resolve(confirm(prompt));
  } catch {
    decision = Promise.resolve(false);
  }
  void decision.then(
    (open) => finishExternalOpen(prompt, opener, open === true),
    () => finishExternalOpen(prompt, opener, false),
  );
}

export function requestExternalOpen(
  raw: unknown,
  source: ExternalOpenSource = {},
  deps: ExternalOpenDeps = {},
): ExternalOpenOutcome {
  const url = sanitizeNavUrl(raw);
  if (!url || classifyNavUrl(url) !== "external") return "invalid";
  const now = deps.now?.() ?? Date.now();
  const admission = burstWindowAdmission(recentExternalOpenRequests, now);
  recentExternalOpenRequests = admission.recent;
  const scheme = externalOpenSchemeOf(url);
  if (!admission.admitted) {
    console.warn(`mybro: dropped external-open burst request (scheme ${scheme})`);
    return "burst";
  }
  const tabId = source.tabId ?? "";
  if (pendingExternalOpens.has(tabId)) {
    console.warn(`mybro: dropped concurrent external-open request (scheme ${scheme})`);
    return "busy";
  }
  const prompt: ExternalOpenPrompt = {
    id: nextExternalOpenPromptId++,
    url,
    scheme,
    tabId,
    origin: source.origin ?? "",
  };
  pendingExternalOpens.set(tabId, prompt);
  publishExternalOpenPrompts();
  awaitExternalOpenDecision(prompt, deps);
  return "prompt";
}

// one untrusted url reported by page content or the native webview. web urls
// become tabs of the source tab's group; external schemes enter the shared
// confirmation funnel. the classification is repeated here even when the
// native side already filtered because both producers are ultimately
// page-triggered.
export function openNavUrl(raw: unknown, sourceTabId: string, opts: { background?: boolean } = {}, externalDeps: ExternalOpenDeps = {}): string | null {
  const url = sanitizeNavUrl(raw);
  if (!url) return null;
  if (classifyNavUrl(url) === "tab") return openUrlInNewTab(url, sourceTabId, opts);
  requestExternalOpen(url, externalSourceForTab(sourceTabId), externalDeps);
  return null;
}

export function markdownLink(text: string, url: string): string {
  return `- [${text || url}](${url})`;
}

export type WebMenuActions = {
  downloadFile?: (url: string) => void;
  savePdf?: () => void;
  back?: () => void;
  forward?: () => void;
  reload?: () => void;
  // test seam observing what the copy rows write; production leaves it unset
  // so the rows write to the real clipboard
  copyText?: (text: string) => void;
};

function copyWriter(actions: WebMenuActions): (text: string) => void {
  return actions.copyText ?? ((text) => { void Clipboard.writeText(text); });
}

function linkMenuItems(sourceTabId: string, url: string, text: string, actions: WebMenuActions): MenuItem[] {
  const external = classifyNavUrl(url) === "external";
  const copy = copyWriter(actions);
  const items: MenuItem[] = [
    external
      ? { label: "Open Link", onSelect: () => { requestExternalOpen(url, externalSourceForTab(sourceTabId)); } }
      : { label: "Open Link in New Tab", onSelect: () => { openUrlInNewTab(url, sourceTabId); } },
  ];
  if (!external) {
    items.push({ label: "Open Link in Background Tab", onSelect: () => { openUrlInNewTab(url, sourceTabId, { background: true }); } });
    const download = actions.downloadFile;
    if (download) items.push({ label: "Download Linked File", onSelect: () => download(url) });
  }
  items.push({ label: "Copy Link", onSelect: () => copy(url) });
  if (!external) {
    items.push({ label: "Copy Link Without Tracking", onSelect: () => copy(cleanLinkUrl(url)) });
  }
  // markdown rows are sharing copy, written for other people, so they carry
  // the cleaned url; the exact url stays available as Copy Link. cleaning is
  // a no-op pass-through for external schemes
  items.push({ label: "Copy Link as Markdown", onSelect: () => copy(markdownLink(text, cleanLinkUrl(url))) });
  return items;
}

function imageMenuItems(sourceTabId: string, image: string, actions: WebMenuActions): MenuItem[] {
  const copy = copyWriter(actions);
  const items: MenuItem[] = [
    { label: "Open Image in New Tab", onSelect: () => { openUrlInNewTab(image, sourceTabId); } },
  ];
  const download = actions.downloadFile;
  if (download) items.push({ label: "Save Image", onSelect: () => download(image) });
  items.push({ label: "Copy Image URL", onSelect: () => copy(image) });
  return items;
}

const PAGE_NAV_ITEMS: Array<["back" | "forward" | "reload", string]> = [
  ["back", "Back"],
  ["forward", "Forward"],
  ["reload", "Reload"],
];

function navigationMenuItems(actions: WebMenuActions): MenuItem[] {
  return PAGE_NAV_ITEMS.flatMap(([key, label]) => {
    const onSelect = actions[key];
    if (!onSelect) return [];
    return [{ label, onSelect }];
  });
}

function pageMenuItems(actions: WebMenuActions): MenuItem[] {
  const items = navigationMenuItems(actions);
  const savePdf = actions.savePdf;
  if (!savePdf) return items;
  if (items.length) items.push({ type: "separator" });
  items.push({ label: "Save Page as PDF", onSelect: savePdf });
  return items;
}

function appendMenuSection(items: MenuItem[], section: MenuItem[]) {
  if (!section.length) return;
  if (items.length) items.push({ type: "separator" });
  items.push(...section);
}

// the context menu's items for what the page reported; empty when neither a
// usable target nor a page-level action came through
export function webMenuItems(sourceTabId: string, linkUrl: string | null, linkText: string, imageUrl: string | null, actions: WebMenuActions = {}): MenuItem[] {
  const items: MenuItem[] = [];
  const link = linkUrl ? sanitizeNavUrl(linkUrl) : null;
  const image = imageUrl ? sanitizeNavUrl(imageUrl) : null;
  if (link) items.push(...linkMenuItems(sourceTabId, link, linkText, actions));
  // only web images get the section: an external-scheme picture URL is not
  // something a tab or the OS opens meaningfully
  const imageSection = image && classifyNavUrl(image) === "tab" ? imageMenuItems(sourceTabId, image, actions) : [];
  appendMenuSection(items, imageSection);
  appendMenuSection(items, pageMenuItems(actions));
  return items;
}

// page postMessage payloads are strings that may or may not be JSON. all
// consumers share this non-throwing first step before looking at `type`.
export type WebNavHooks = {
  // implemented by the viewport because only it owns the live WebViewRef
  retryErrorPage?: (nonce: unknown) => void;
  proceedInsecure?: (nonce: unknown) => void;
  // starts a download through the owning viewport's live webview
  downloadFile?: (url: string) => void;
  // saves the owning viewport's current page as a PDF
  savePdf?: () => void;
  // navigation commands of the owning viewport's live webview
  back?: () => void;
  forward?: () => void;
  reload?: () => void;
  // session-only status text of the owning viewport; null clears it
  hover?: (url: string | null) => void;
  // test/harness seam for the shared external-open funnel; production
  // viewports leave this unset so the real opener and AlertDialog are used
  externalOpen?: ExternalOpenDeps;
};

// Error-page actions are commands to the owning viewport only. They are
// unforgeable without the per-error nonce embedded only in the generated error
// page; the viewport hooks exact-match and consume it before acting. Without
// that hook they are deliberately inert, so web content cannot use them as a
// general navigation or certificate-bypass primitive.
function routeErrorPageMessage(m: PageMessage, hooks: WebNavHooks): boolean {
  if (m.type === "mybro:retry-error-page") {
    hooks.retryErrorPage?.(m.nonce);
    return true;
  }
  if (m.type === "mybro:proceed-insecure") {
    hooks.proceedInsecure?.(m.nonce);
    return true;
  }
  return false;
}

// the hover report is display-only, but it is still page-controlled input:
// the same absolute-url sanitizer as navigation messages decides what may be shown
function routeHoverMessage(m: PageMessage, hooks: WebNavHooks): boolean {
  if (m.type !== "mybro:hover") return false;
  const raw = typeof m.url === "string" ? m.url : "";
  const url = raw ? sanitizeNavUrl(raw) : null;
  if (!raw || url) hooks.hover?.(url);
  return true;
}

function routeOpenMessage(sourceTabId: string, m: PageMessage, hooks: WebNavHooks): boolean {
  if (m.type !== "mybro:open-tab" && m.type !== "mybro:open-external") return false;
  openNavUrl(m.url, sourceTabId, { background: m.background === true }, hooks.externalOpen);
  return true;
}

function contextMenuActions(hooks: WebNavHooks): WebMenuActions {
  return {
    downloadFile: hooks.downloadFile,
    savePdf: hooks.savePdf,
    back: hooks.back,
    forward: hooks.forward,
    reload: hooks.reload,
  };
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function stringOrEmpty(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function routeContextMenuMessage(sourceTabId: string, m: PageMessage, hooks: WebNavHooks): boolean {
  if (m.type !== "mybro:context-menu") return false;
  const items = webMenuItems(
    sourceTabId,
    stringOrNull(fieldOf(m.link, "url")),
    stringOrEmpty(fieldOf(m.link, "text")),
    stringOrNull(fieldOf(m.image, "url")),
    contextMenuActions(hooks),
  );
  // no position: the menu opens at the pointer, where the right click was
  if (items.length) void Menu.popup(items);
  return true;
}

// one "mybro:*" message from a viewport's webview. returns nothing; bad or
// unknown payloads are dropped silently
export function handleWebNavMessage(sourceTabId: string, m: PageMessage, hooks: WebNavHooks = {}) {
  if (routeErrorPageMessage(m, hooks)) return;
  if (routeHoverMessage(m, hooks)) return;
  if (routeOpenMessage(sourceTabId, m, hooks)) return;
  routeContextMenuMessage(sourceTabId, m, hooks);
}
