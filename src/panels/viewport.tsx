// the browser viewport panel: webview + address bar + the in-page find engine.
// the find engine lives here because its UI is part of the viewport chrome.
import { signal, computed, linkedSignal, effect, View, Text, Image, Clipboard, keymap, type InputRef, type ViewRef, type WebViewNavigation } from "nsh";
import { Menu } from "nsh/desktop";
import { Button, Input } from "nsh/base";
import {
  tabs, tabLoadErrors, updateTab, panelKey,
  setTabLoadError, clearTabLoadError, consumeTabLoadErrorNonce, type TabLoadError,
  allGroupsInCenter, centerOf, findGroupOfPanel, unsplitGroup,
  splitViewportWithNewTab, tabOnScreen, focusedActiveTabId, extensionTabCreationToken,
} from "../store";
import { isIncognitoTab, type TabEntity } from "../state";
import { dragRegistryForWindow } from "../dnd";
import { handleTabDownload, clearTabDownloads, handlePdfSaved, handlePdfSaveFailed } from "../downloads";
import { claimRecovery, resetRecovery } from "../recovery";
import { GEOLOCATION_SCRIPT } from "../geolocation";
import { parsePageMessage, type PageMessage } from "../injectedscript";
import { NOTIFICATION_SCRIPT } from "../notificationshim";
import { VAULT_CAPTURE_SCRIPT } from "../vaultcapture";
import { handleWebNotification } from "../webnotifications";
import { NAV_BRIDGE_SCRIPT, handleWebNavMessage, openNavUrl, requestExternalOpen, type WebNavHooks } from "../webnav";
import { pageZoomOf } from "../zoom";
import { MyBroWebView, type MyBroWebViewError, type MyBroWebViewMediaCapture, type MyBroWebViewRef, type MyBroWebViewVaultState } from "./mybro-webview";
import { errorPageDecision, errorPageHtml, proceedInsecureErrorPageLoad, retryErrorPageLoad } from "../errorpage";
import { MEDIA_WATCHER_SCRIPT, applyTabMute, clearTabMediaCapture, clearTabMediaPlayback, handleMediaCaptureEvent, handleMediaMessage, mutedTabs } from "../media";
import { normalizeUrl } from "../searchengine";
import { contentBlockingEnabled } from "../contentblocking";
import { handleSitePermissionEvent, sitePermissionSnapshot } from "../sitesettings";
import { loadProgressPercent, loadProgressVisible } from "../loadprogress";
import { handleCloseProbeResult, invalidateCloseProbe } from "../closeflow";
import { reportPopupWindowDiagnostic, webRefs } from "../webrefs";
import {
  captureThumbnailNow, clearTabWoken, readThumbnailDataUrl, tabWokenPending, thumbnailCaptureAllowed,
} from "../thumbnails";
import type { BrowserWindowModel, WindowId } from "../windows";
import { consumeReopenedInteractionStateKey } from "../interactionstates";

function permissionSnapshotForTab(incognito: boolean) {
  return incognito ? {} : sitePermissionSnapshot();
}

function interactionStateKeyForMount(tabId: string): string | undefined {
  return tabWokenPending(tabId) ? tabId : consumeReopenedInteractionStateKey(tabId);
}
// address bar input refs by tab id
export const addrRefs = new Map<string, InputRef>();
// webview refs by tab id: app-level commands (back/forward/reload) reach the
// focused viewport's page through here. the map itself lives in the webrefs
// leaf module so closeflow can reach it without a viewport import cycle.
export { webRefs };

// the single viewport-level funnel for every Save-as-PDF entry point
export function savePdfForTab(tabId: string) {
  webRefs.get(tabId)?.savePdf();
}

// a ref callback keeping a per-tab map entry: registered on mount, dropped on
// unmount
function keyedRef<Ref>(map: Map<string, Ref>, tabId: string) {
  return (r: Ref | null) => {
    if (r) map.set(tabId, r);
    else map.delete(tabId);
  };
}

export const findBar = signal<{ tabId: string | null; open: boolean }>({ tabId: null, open: false });
let unbindFindKeys: (() => void) | null = null;
let findScanTimer: number | null = null;

// test seam, mirroring closeflow's hooks injection: production leaves this
// unset, so operations reach the page only through injectJavaScript; the
// headless harness records the exact operations a run produces.
let findExecHook: ((op: string) => void) | null = null;
export function setFindExecHookForTests(hook: ((op: string) => void) | null) {
  findExecHook = hook;
}

// ---------------- tab drag & drop onto viewports ----------------



function displayUrl(url: string): string {
  return url.startsWith("about:") ? "" : url;
}

// in-page find engine: scans text nodes into Ranges and paints them through the
// Custom Highlight API, so nothing in the page's DOM changes. reports exact
// count and position over the bridge after every operation.
const FIND_BOOTSTRAP = `
(function(){
  if (!window.__mybroFind) {
    var ranges = [], idx = 0, rectCache = [], cacheSx = 0, cacheSy = 0, scanGen = 0, badgeNodes = [], prevIdx = -1;
    function ensureStyle() {
      if (document.getElementById('mybro-find-style')) return;
      var st = document.createElement('style');
      st.id = 'mybro-find-style';
      st.textContent = '::highlight(mybro-find){background-color:rgba(255,213,0,0.45);color:inherit;}' +
        '::highlight(mybro-find-current){background-color:rgba(255,130,0,0.9);color:#111;}';
      (document.head || document.documentElement).appendChild(st);
    }
    function showMask() {
      clearMask();
      if (!ranges.length) return;
      // an SVG mask (white sheet, black holes) is the only cross-WebKit way:
      // clip-path:path() ignores the separate clip-rule property and would
      // fill the holes back in
      var dw = Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0);
      var dh = Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);
      var sx = cacheSx, sy = cacheSy;
      var NS = 'http://www.w3.org/2000/svg';
      var svg = document.createElementNS(NS, 'svg');
      svg.id = 'mybro-find-mask';
      svg.setAttribute('width', String(dw));
      svg.setAttribute('height', String(dh));
      svg.style.cssText = 'position:absolute;top:0;left:0;pointer-events:none;z-index:2147483646;';
      var defs = document.createElementNS(NS, 'defs');
      var mask = document.createElementNS(NS, 'mask');
      mask.setAttribute('id', 'mybro-find-holes');
      var full = document.createElementNS(NS, 'rect');
      full.setAttribute('x', '0'); full.setAttribute('y', '0');
      full.setAttribute('width', String(dw)); full.setAttribute('height', String(dh));
      full.setAttribute('fill', '#fff');
      mask.appendChild(full);
      var holes = 0;
      for (var i = 0; i < rectCache.length && holes < 200; i++) {
        var rects = rectCache[i];
        for (var j = 0; j < rects.length && holes < 200; j++) {
          var rc = rects[j];
          if (rc.width < 1 || rc.height < 1) continue;
          var h = document.createElementNS(NS, 'rect');
          h.setAttribute('x', String(rc.left + sx - 2));
          h.setAttribute('y', String(rc.top + sy - 2));
          h.setAttribute('width', String(rc.width + 4));
          h.setAttribute('height', String(rc.height + 4));
          h.setAttribute('rx', '3');
          h.setAttribute('fill', '#000');
          mask.appendChild(h);
          holes++;
        }
      }
      defs.appendChild(mask);
      svg.appendChild(defs);
      var dim = document.createElementNS(NS, 'rect');
      dim.setAttribute('x', '0'); dim.setAttribute('y', '0');
      dim.setAttribute('width', String(dw)); dim.setAttribute('height', String(dh));
      dim.setAttribute('fill', 'rgba(0,0,0,0.45)');
      dim.setAttribute('mask', 'url(#mybro-find-holes)');
      svg.appendChild(dim);
      // ordinal badges over the holes, painted after the dim so they sit on
      // top: the current match is orange, the rest a quiet dark grey. the
      // rects come from the scan-time cache: re-reading them here forced a
      // layout pass per badge on every step. nodes are kept by index so
      // stepping can recolor two badges instead of rebuilding the layer
      badgeNodes = [];
      for (var bi = 0; bi < rectCache.length && bi < 200; bi++) {
        var br = rectCache[bi];
        if (!br.length || br[0].width < 1) { badgeNodes[bi] = null; continue; }
        var cur = bi === idx;
        var label = String(bi + 1);
        var bw = 9 + label.length * 5.5, bh = 12;
        var bx = br[0].left + sx - 2, by = br[0].top + sy - bh - 1;
        if (by < 0) by = br[0].top + sy + br[0].height + 3;
        var badge = document.createElementNS(NS, 'rect');
        badge.setAttribute('x', String(bx)); badge.setAttribute('y', String(by));
        badge.setAttribute('width', String(bw)); badge.setAttribute('height', String(bh));
        badge.setAttribute('rx', '3');
        badge.setAttribute('fill', cur ? '#ff8200' : 'rgba(50,50,50,0.85)');
        badgeNodes[bi] = badge;
        svg.appendChild(badge);
        var bt = document.createElementNS(NS, 'text');
        bt.setAttribute('x', String(bx + bw / 2)); bt.setAttribute('y', String(by + bh - 3));
        bt.setAttribute('text-anchor', 'middle');
        bt.setAttribute('font-size', '9');
        bt.setAttribute('font-family', '-apple-system, system-ui, sans-serif');
        bt.setAttribute('fill', '#fff');
        bt.textContent = label;
        svg.appendChild(bt);
      }
      (document.documentElement || document.body).appendChild(svg);
    }
    function clearMask() {
      var old = document.getElementById('mybro-find-mask');
      if (old) old.remove();
    }
    function paint() {
      // mask-only mode: the holes reveal the matches, no text highlight
      try {
        if (window.CSS && CSS.highlights) {
          CSS.highlights.delete('mybro-find');
          CSS.highlights.delete('mybro-find-current');
        }
      } catch (e) {}
    }
    function report() {
      try { window.nsh.postMessage(JSON.stringify({ type: 'findcount', count: ranges.length, pos: ranges.length ? idx + 1 : 0 })); } catch (e) {}
    }
    function setCurrent(i) {
      var prev = prevIdx;
      idx = i;
      prevIdx = i;
      paint();
      // the svg stays put in document coordinates, so stepping only recolors
      // the two badges that changed; rebuilding it per step was the slow part
      if (badgeNodes[prev]) badgeNodes[prev].setAttribute('fill', 'rgba(50,50,50,0.85)');
      if (badgeNodes[idx]) badgeNodes[idx].setAttribute('fill', '#ff8200');
      var r = ranges[idx];
      if (r) {
        var el = r.startContainer && r.startContainer.parentElement;
        if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center', behavior: 'instant' in window ? 'instant' : 'auto' });
      }
    }
    window.__mybroFind = {
      run: function(query) {
        this.clear();
        var gen = ++scanGen;
        if (!query || !document.body) { report(); return; }
        ensureStyle();
        var q = query.toLowerCase();
        // only count what the page actually renders: anything under a
        // display:none or visibility:hidden ancestor is invisible. computed
        // styles are cached per element since siblings share their ancestors
        var visCache = new Map();
        function visible(el) {
          while (el && el !== document.body) {
            var v = visCache.get(el);
            if (v === undefined) {
              var cs = getComputedStyle(el);
              // screen-reader-only text is not display:none but clips to zero:
              // it must not count, or the first hits point nowhere visible
              var clipped = (cs.clip && cs.clip.indexOf('rect(0') === 0) ||
                (cs.clipPath && cs.clipPath.indexOf('inset(50%') === 0) ||
                (cs.clipPath && cs.clipPath.indexOf('inset(100%') === 0) ||
                cs.fontSize === '0px';
              v = (cs.display !== 'none' && cs.visibility !== 'hidden' && cs.visibility !== 'collapse' && !clipped) ? 1 : 0;
              visCache.set(el, v);
            }
            if (!v) return false;
            el = el.parentElement;
          }
          return true;
        }
        var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
          acceptNode: function(n) {
            if (!n.nodeValue || n.nodeValue.toLowerCase().indexOf(q) < 0) return NodeFilter.FILTER_REJECT;
            var p = n.parentElement;
            if (!p) return NodeFilter.FILTER_REJECT;
            var tag = p.tagName;
            if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'IFRAME') return NodeFilter.FILTER_REJECT;
            if (!visible(p)) return NodeFilter.FILTER_REJECT;
            return NodeFilter.FILTER_ACCEPT;
          }
        });
        // finishing freezes the geometry of at most 200 matches: reading a
        // thousand live client rects forced a layout pass nearly per rect,
        // which was most of the cost on match-heavy pages
        var node = null;
        function finish() {
          rectCache = [];
          cacheSx = window.scrollX || 0; cacheSy = window.scrollY || 0;
          for (var ci = 0; ci < ranges.length && ci < 200; ci++) {
            var crs = ranges[ci].getClientRects(), arr = [];
            for (var cj = 0; cj < crs.length; cj++) arr.push(crs[cj]);
            rectCache.push(arr);
          }
          if (ranges.length) { showMask(); setCurrent(0); } else { paint(); clearMask(); }
          report();
        }
        // the scan runs in 8ms slices so the page never freezes mid-typing;
        // the count reports as it grows, and a new query cancels stale slices
        function chunk() {
          if (gen !== scanGen) return;
          var t0 = Date.now();
          while (Date.now() - t0 < 8) {
            if (!node) node = walker.nextNode();
            if (!node) { finish(); return; }
            var text = node.nodeValue, lower = text.toLowerCase(), pos = 0;
            while ((pos = lower.indexOf(q, pos)) >= 0 && ranges.length < 1000) {
              var r = document.createRange();
              r.setStart(node, pos);
              r.setEnd(node, pos + q.length);
              ranges.push(r);
              pos += q.length;
            }
            node = null;
            if (ranges.length >= 1000) { finish(); return; }
          }
          report();
          setTimeout(chunk, 0);
        }
        chunk();
      },
      step: function(dir) {
        if (!ranges.length) { report(); return; }
        setCurrent((idx + dir + ranges.length) % ranges.length);
        report();
      },
      clear: function() {
        scanGen++;
        try {
          if (window.CSS && CSS.highlights) {
            CSS.highlights.delete('mybro-find');
            CSS.highlights.delete('mybro-find-current');
          }
        } catch (e) {}
        ranges = []; idx = 0; rectCache = []; prevIdx = -1; badgeNodes = [];
        clearMask();
      }
    };
  }
})();
`;

const SCROLL_REPORTER = `
(function(){
  if (window.__mybroScroll) return; window.__mybroScroll = true;
  var t = null;
  window.addEventListener('scroll', function(){
    if (t) return;
    t = setTimeout(function(){
      t = null;
      try { window.nsh.postMessage(JSON.stringify({ type: 'scroll', y: window.scrollY })); } catch (e) {}
    }, 400);
  }, { passive: true });
  var reportIcon = function(){
    try {
      var el = document.querySelector('link[rel~="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"]');
      var href = el ? el.href : '/favicon.ico';
      var u = new URL(href, location.href).href;
      window.nsh.postMessage(JSON.stringify({ type: 'favicon', url: u }));
    } catch (e) {}
  };
  var reportTitle = function(){
    try {
      if (document.title) window.nsh.postMessage(JSON.stringify({ type: 'title', title: document.title }));
    } catch (e) {}
  };
  if (document.readyState === 'complete') { reportIcon(); reportTitle(); }
  else window.addEventListener('load', function(){ reportIcon(); reportTitle(); });
})();
`;

// native navigation events are page-triggered, so they re-enter through the
// same sanitizing webnav helpers as the remaining script bridge. command-held
// activations open in the background; everything else opens in the foreground.
function nativeOpenInNewTab(tabId: string) {
  return (e: { url: string; modifiers: { command: boolean } }) => {
    openNavUrl(e.url, tabId, { background: e.modifiers.command === true });
  };
}

function nativePopup(tabId: string) {
  return (e: { url: string }) => {
    openNavUrl(e.url, tabId);
  };
}

function nativeExternalNavigation(tabId: string) {
  return (e: { url: string; origin?: string }) => {
    requestExternalOpen(e.url, { tabId, origin: e.origin ?? "" });
  };
}

function IconBtn(props: { label: string; onPress: () => void; dim?: boolean }) {
  return (
    <Button onPress={props.onPress} class="px-1.5 py-0.5 rounded hover:bg-muted" accessibilityLabel={props.label}>
      <Text class={"text-sm " + (props.dim ? "text-muted-foreground" : "text-foreground")}>{props.label}</Text>
    </Button>
  );
}

// what a page report or a navigation may change of its tab
type TabPatch = Parameters<typeof updateTab>[1];

// scroll/favicon/title reports share one shape: a single entity field that
// only patches when the value actually moved (scroll gets a noise threshold)
// a Map, not a record: the type string is page-controlled and must never
// resolve through the object prototype chain
const ENTITY_PATCHERS = new Map<string, (m: PageMessage, tt: TabEntity) => TabPatch | null>([
  ["scroll", (m, tt) =>
    typeof m.y === "number" && Math.abs((tt.scrollY ?? 0) - m.y) > 4 ? { scrollY: m.y } : null],
  ["favicon", (m, tt) =>
    typeof m.url === "string" && tt.favicon !== m.url ? { favicon: m.url } : null],
  ["title", (m, tt) =>
    typeof m.title === "string" && tt.title !== m.title ? { title: m.title } : null],
]);

function entityPatchFor(m: PageMessage, tt: TabEntity): TabPatch | null {
  return typeof m.type === "string" ? ENTITY_PATCHERS.get(m.type)?.(m, tt) ?? null : null;
}

function mediaMessageHandled(tabId: string, m: PageMessage, web: () => { injectJavaScript(script: string): void } | null): boolean {
  if (m.type !== "media") return false;
  handleMediaMessage(tabId, m);
  if (mutedTabs().has(tabId)) applyTabMute(web(), true);
  return true;
}

function findCountMessageHandled(m: PageMessage, findCount: { set(v: number): void }, findPos: { set(v: number): void }): boolean {
  if (m.type !== "findcount" || typeof m.count !== "number") return false;
  findCount.set(m.count);
  if (typeof m.pos === "number") findPos.set(m.pos);
  return true;
}

// one postMessage payload from a viewport's page: bare types are the scroll,
// favicon, title and find reports, media state goes to the media module, and
// "mybro:*" is the navigation bridge's own namespace
function handlePageMessage(
  tabId: string,
  data: string,
  tab: () => TabEntity | undefined,
  web: () => { injectJavaScript(script: string): void } | null,
  findCount: { set(v: number): void },
  findPos: { set(v: number): void },
  navHooks: WebNavHooks,
) {
  const m = parsePageMessage(data);
  if (!m || typeof m.type !== "string") return;
  if (m.type.startsWith("mybro:")) {
    handleWebNavMessage(tabId, m, navHooks);
    return;
  }
  if (mediaMessageHandled(tabId, m, web)) return;
  if (findCountMessageHandled(m, findCount, findPos)) return;
  const tt = tab();
  const patch = tt ? entityPatchFor(m, tt) : null;
  if (patch) updateTab(tabId, patch);
}

// Crash recovery is separate from navigation-error pages: a terminated web
// content process leaves no meaningful failing document to render.
function recoverTerminatedWebView(
  e: MyBroWebViewError,
  web: MyBroWebViewRef | null,
  tabId: string,
  currentUrl: () => string | undefined,
): boolean {
  if (e?.code !== "ERR_NSH_WEBVIEW_TERMINATED") return false;
  if (!web || !claimRecovery(tabId)) return true;
  try {
    web.reload();
  } catch {
    const url = currentUrl();
    if (url) try { web.load({ src: url }); } catch {}
  }
  return true;
}

function navigationLoadError(e: MyBroWebViewError, fallbackUrl: string | undefined): Omit<TabLoadError, "nonce"> | null {
  if (!errorPageDecision(e)) return null;
  return {
    url: e.url || fallbackUrl || "",
    message: e.message,
    domain: e.domain!,
    nsError: e.nsError!,
    provisional: e.provisional === true,
  };
}

function navigationUrlPatch(n: WebViewNavigation, tt: TabEntity): TabPatch {
  return n.url && n.url !== tt.url && !n.url.startsWith("about:") ? { url: n.url } : {};
}

function navigationTitlePatch(n: WebViewNavigation, tt: TabEntity): TabPatch {
  return n.title && n.title !== tt.title ? { title: n.title } : {};
}

function navigationEntityPatch(n: WebViewNavigation, tt: TabEntity | undefined): TabPatch | null {
  if (!tt) return null;
  const patch = { ...navigationUrlPatch(n, tt), ...navigationTitlePatch(n, tt) };
  return Object.keys(patch).length ? { ...patch, lastActiveAt: Date.now() } : null;
}

// loading a document or committing a spa navigation invalidates the target
// the pointer was over; title-only navigation state updates do not
function navigationClearsHover(n: WebViewNavigation, currentUrl: string | undefined): boolean {
  return n.loading || (!!n.url && n.url !== currentUrl);
}

function hoverOverlayVisible(tabId: string, url: string | null, windowId: WindowId): boolean {
  return url !== null && tabOnScreen(tabId, windowId);
}

function LinkHoverOverlay(props: { tabId: string; url: () => string | null; windowId: WindowId }) {
  return (
    <If when={hoverOverlayVisible(props.tabId, props.url(), props.windowId)}>
      <View
        class="absolute left-2 bottom-2 max-w-md rounded-md bg-muted px-2 py-1"
        style={{ overflow: "hidden", pointerEvents: "none" }}
      >
        <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1, textOverflow: "ellipsis" }}>
          {props.url()}
        </Text>
      </View>
    </If>
  );
}

function LoadProgressBar(props: { navigation: WebViewNavigation | null; progress: number }) {
  const loading = props.navigation?.loading === true;
  const percent = () => loadProgressPercent(loading, props.progress);
  return (
    <If when={loadProgressVisible(loading, props.progress)}>
      <View class="absolute left-0 top-0" style={{ width: "100%", height: 2, pointerEvents: "none" }}>
        <View class="bg-primary/80" style={{ width: `${percent()}%`, height: 2, pointerEvents: "none" }} />
      </View>
    </If>
  );
}

// the sleep-wake placeholder: the tab's last capture above the reloading
// webview, painted as a later sibling of it so paint order — never a z-index
// — puts it on top. cover+top keeps the page's top edge where the reloading
// document will paint its own, and nothing here is ever interactive.
function WakeThumbnailOverlay(props: { tabId: string; dataUrl: string }) {
  return (
    <View
      testID={`wake-thumb-${props.tabId}`}
      class="absolute inset-0"
      style={{ overflow: "hidden", pointerEvents: "none" }}
    >
      <Image
        src={props.dataUrl}
        style={{
          width: "100%",
          height: "100%",
          objectFit: "cover",
          objectPosition: "top",
          pointerEvents: "none",
        }}
      />
    </View>
  );
}

// the activation edge captures only a settled real page: the wake reload
// itself is loading when its tab becomes current, and about: pages carry
// nothing a sleeper would want back
function settledPageNav(n: WebViewNavigation | null): boolean {
  return !!n && !n.loading && !!n.url && !n.url.startsWith("about:");
}

// becoming browser-active captures only with a settled page already there;
// the reload of a wake is loading then and skips, as specified
function activationEdgeCaptures(n: WebViewNavigation | null, active: boolean, wasActive: boolean): boolean {
  return active && !wasActive && settledPageNav(n);
}

// a read resolution counts only while the panel it was started for is alive,
// its generation is still the current one — dismissal and unmount both
// invalidate — and the store actually answered with an image
function thumbnailReadAcceptable(isLive: boolean, gen: number, currentGen: number, url: string | null): boolean {
  return isLive && gen === currentGen && !!url;
}

// one panel's sleep-wake thumbnail bookkeeping. the effects register on the
// panel's reactive owner exactly as inline ones would: the activation-edge
// watcher lives and dies with the panel, and the unmount cleanup cancels the
// one debounce timer at most one pending capture ever occupies.
function setupWakeThumbnails(args: {
  tabId: string;
  windowId: WindowId;
  tab: () => TabEntity | undefined;
  nav: () => WebViewNavigation | null;
  isLive: () => boolean;
}) {
  const { tabId, windowId } = args;
  // the data url of this wake's placeholder once read; null means no overlay
  const wakeThumb = signal<string | null>(null);
  // one debounce timer per panel: a retrigger reschedules rather than stacking
  let thumbTimer: number | null = null;
  // generation of the in-flight placeholder read; dismissal and unmount
  // invalidate it so a late promise can never resurrect the overlay
  let thumbReadGen = 0;

  // capture of the settled page, debounced so load/activation bursts
  // coalesce. the fire-time gates are the live panel, on-screen and
  // settled-page checks of that moment: nothing is captured of a hidden,
  // already-unmounted or reloading view — a navigation restarting inside the
  // debounce window or an about: page finish must not overwrite the last
  // genuine capture with transitional or blank content. suppression never
  // loses the capture: the interrupting navigation's own finish re-arms one.
  const scheduleCapture = () => {
    if (!thumbnailCaptureAllowed(args.tab())) return;
    if (thumbTimer) clearTimeout(thumbTimer);
    thumbTimer = setTimeout(() => {
      thumbTimer = null;
      if (!args.isLive()) return;
      if (!tabOnScreen(tabId, windowId)) return;
      if (!settledPageNav(args.nav())) return;
      captureThumbnailNow(tabId);
    }, 650);
  };

  // the wake reload's end, whichever way it ends: first load completion or
  // load error both retire the placeholder for this awakening for good
  const dismissOverlay = () => {
    thumbReadGen += 1;
    clearTabWoken(tabId);
    if (wakeThumb() !== null) wakeThumb.set(null);
  };

  // a finished load both ends the wake reload and earns the debounced
  // capture when the tab is browser-active — unless what finished is the
  // generated error page: browser UI, not page content, and it must not
  // overwrite the last genuine capture.
  const noteLoadFinished = (showingError: boolean) => {
    dismissOverlay();
    if (!showingError && focusedActiveTabId(windowId) === tabId) scheduleCapture();
  };

  // this mount is the wake remount only when the session-only marker the
  // real wake paths set is still live. the read race-guards itself: a
  // resolution after dismissal or unmount is dropped, a missing or corrupt
  // file reads as null and simply never shows.
  if (tabWokenPending(tabId)) {
    const gen = ++thumbReadGen;
    void readThumbnailDataUrl(tabId).then((url) => {
      if (thumbnailReadAcceptable(args.isLive(), gen, thumbReadGen, url)) wakeThumb.set(url);
    });
  }

  // activation edge capture: becoming the browser-active tab with an
  // already-loaded page refreshes what sleep would show, without waiting for
  // the next navigation. the wake reload itself is loading then and skips.
  let wasBrowserActive = focusedActiveTabId(windowId) === tabId;
  effect(() => {
    const active = focusedActiveTabId(windowId) === tabId;
    if (activationEdgeCaptures(args.nav(), active, wasBrowserActive)) scheduleCapture();
    wasBrowserActive = active;
  });

  effect(() => () => {
    if (thumbTimer) clearTimeout(thumbTimer);
    thumbTimer = null;
  });

  return { overlayUrl: wakeThumb, dismissOverlay, noteLoadFinished };
}

// Error-page bridge messages are bearer-capability uses: exact-match the
// live error state's unguessable nonce, consume it so replay is inert, and
// only then command the owning webview. The proceed command additionally
// registers a session-only certificate exception, still only for the exact
// failing URL represented by that live error state. Browser-chrome reload
// remains trusted internal input and uses commandRetry below instead.
function errorPageMessageAction(
  view: MyBroWebViewRef | null,
  tabId: string,
  nonce: unknown,
  fallbackUrl: string,
  action: "retry" | "proceed",
): boolean {
  const error = consumeTabLoadErrorNonce(tabId, nonce);
  if (!error) return false;
  return action === "retry"
    ? retryErrorPageLoad(view, error, fallbackUrl)
    : proceedInsecureErrorPageLoad(view, error, fallbackUrl);
}

function makePageNavHooks(
  tabId: string,
  web: () => MyBroWebViewRef | null,
  retryErrorPage: (view: MyBroWebViewRef | null, nonce: unknown) => void,
  proceedInsecure: (view: MyBroWebViewRef | null, nonce: unknown) => void,
  hover: (url: string | null) => void,
): WebNavHooks {
  return {
    retryErrorPage: (nonce) => retryErrorPage(web(), nonce),
    proceedInsecure: (nonce) => proceedInsecure(web(), nonce),
    downloadFile: (url) => web()?.startDownload(url),
    savePdf: () => savePdfForTab(tabId),
    back: () => web()?.goBack(),
    forward: () => web()?.goForward(),
    reload: () => web()?.reload(),
    hover,
  };
}

const VAULT_FILL_FAILURE_NOTICES = new Map<string, string>([
  ["owner-auth-unavailable", "Password fill is unavailable because device authentication is unavailable"],
  ["owner-auth-busy", "Another authentication prompt is already open"],
  ["owner-auth-failed", "Device authentication failed"],
  ["no-login-fields", "No login fields found"],
  ["origin-changed", "Fill stopped because the site changed"],
  ["origin-mismatch", "Fill stopped because the site changed"],
]);

function vaultFillNotice(event: MyBroWebViewVaultState): string | null {
  if (event.action === "fillNoMatch") {
    return event.reason === "unsupported-origin"
      ? "Password fill is unavailable for this page"
      : "No logins for this site";
  }
  if (event.action === "filled") return "Password filled";
  if (event.action !== "fillFailed") return null;
  return VAULT_FILL_FAILURE_NOTICES.get(event.reason ?? "") ?? "Password could not be filled";
}

// persistent and label-driven on purpose: in nsh 0.10.0's macOS backend
// (source-inspected, not runtime-proven) a static text's content is its
// accessibility value, whose changes the live-region announce path never
// fires for, while a changed label on the region-holding view is what it
// announces — so the wrapper's own label carries the notice and the region
// stays mounted; idle it is an invisible, zero-width, non-interactive no-op
function VaultFillStatusRegion(props: { tabId: string; notice: () => string | null }) {
  return (
    <View
      testID={`vault-fill-status-${props.tabId}`}
      accessible={true}
      role="status"
      accessibilityLiveRegion="polite"
      accessibilityLabel={props.notice() ?? undefined}
      class={
        "absolute right-2 bottom-2" +
        (props.notice() === null ? "" : " max-w-sm rounded-md border border-border bg-muted px-3 py-2")
      }
      style={{ pointerEvents: "none" }}
    >
      <Text class="text-xs text-foreground">{props.notice() ?? ""}</Text>
    </View>
  );
}

// Runtime state of one native viewport ends with that viewport. Capture
// cannot transfer to a replacement webview; because native events can be
// queued behind synchronous close/sleep cleanup, the live flag also stops a
// late event from recreating the just-cleared exemption.
function clearViewportRuntimeState(tabId: string, vaultNoticeTimer: number | null) {
  if (vaultNoticeTimer) clearTimeout(vaultNoticeTimer);
  clearTabDownloads(tabId);
  clearTabMediaPlayback(tabId);
  clearTabMediaCapture(tabId);
  resetRecovery(tabId);
}

function handleLiveMediaCapture(tabId: string, event: MyBroWebViewMediaCapture, live: boolean) {
  if (!live) return;
  handleMediaCaptureEvent(tabId, event);
}

// the in-page find wiring of one viewport. the query/count/position/composing
// signals are linked to the open edge so reopening starts clean; the scan
// debounce timer and the enter keybindings stay module-global because the
// single global find bar can only be open for one tab at a time. effects
// register on the caller's owner exactly as inline ones would.
function setupFindInPage(args: { tabId: string; web: () => MyBroWebViewRef | null }) {
  // Boolean memoization keeps repeated mod+f object writes from resetting find state.
  const findOpen = computed(() => findBar().open && findBar().tabId === args.tabId);
  function resetWhenFindOpenChanges<T>(value: T) {
    findOpen();
    return value;
  }
  const findQuery = linkedSignal(() => resetWhenFindOpenChanges(""));
  const findCount = linkedSignal(() => resetWhenFindOpenChanges(0));
  const findPos = linkedSignal(() => resetWhenFindOpenChanges(0));
  // an input method's composition in the find field: the input unmounting on
  // close can cost the end event, so the flag shares the query's reset edge
  // rather than trusting the event stream alone
  const findComposing = linkedSignal(() => resetWhenFindOpenChanges(false));
  const findTextW = signal(0);
  const findFieldW = signal(240);
  let findFieldRef: ViewRef | null = null;
  // the in-page engine bootstraps itself once per page and reports count+pos
  const findExec = (op: string) => {
    findExecHook?.(op);
    try { args.web()?.injectJavaScript(FIND_BOOTSTRAP + "\nwindow.__mybroFind." + op); } catch {}
  };
  const doFind = () => {
    const q = findQuery();
    if (!q) { findExec("clear()"); return; }
    findExec("run(" + JSON.stringify(q) + ")");
  };
  const stepFind = (dir: 1 | -1) => {
    if (!findQuery()) return;
    findExec("step(" + dir + ")");
  };
  const clearFind = () => findExec("clear()");
  // every open/close edge (esc, button, keymap, switching tabs) drops the
  // highlights and the pending scan: a scan due then belongs to the closed bar
  let wasOpen = false;
  effect(() => {
    const open = findOpen();
    if (open !== wasOpen) {
      if (findScanTimer) { clearTimeout(findScanTimer); findScanTimer = null; }
      clearFind();
    }
    wasOpen = open;
  });

  // marked text reaches onChange before the commit on macOS; the scan waits
  // for the composition end instead of repainting the page on every
  // composing keystroke
  const onQueryChange = (value: string) => {
    findQuery.set(value);
    if (findComposing()) return;
    if (findScanTimer) clearTimeout(findScanTimer);
    findScanTimer = setTimeout(doFind, 150);
  };

  const onCompositionChange = (composing: boolean) => {
    findComposing.set(composing);
    // a scan debounced before the composition started would scan
    // the pre-composition query mid-composition
    if (findScanTimer) { clearTimeout(findScanTimer); findScanTimer = null; }
    // the committed text is already in the query when the end
    // event arrives, so one scan covers the whole composition
    if (!composing) doFind();
  };

  // the input's submit eats shift+return as a plain return, so both
  // directions are bound here while focused; "always" reaches into
  // the input, and the newest binding wins over the app-wide one
  const bindStepKeys = () => {
    unbindFindKeys?.();
    unbindFindKeys = keymap.bind({
      "enter": () => (findPos() === 0 ? doFind() : stepFind(1)),
      "shift+enter": () => stepFind(-1),
    }, { when: "always" });
  };
  const unbindStepKeys = () => { unbindFindKeys?.(); unbindFindKeys = null; };

  const submitFind = () => (findPos() === 0 ? doFind() : stepFind(1));
  const closeFind = () => { clearFind(); findBar.set({ tabId: null, open: false }); };

  return {
    findOpen, findQuery, findCount, findPos, findComposing, findTextW, findFieldW,
    doFind, stepFind, clearFind, onQueryChange, onCompositionChange,
    bindStepKeys, unbindStepKeys, submitFind, closeFind,
    setFieldRef: (r: ViewRef | null) => { findFieldRef = r; },
    fieldRef: () => findFieldRef,
  };
}

// per-viewport address bar: navigation buttons, the url/search field and the
// split controls. every dynamic read stays inside JSX expressions, which are
// the reactive positions in NSH
// NSH's host runtime does not mount fragment roots (measured: a fragment-
// returning component renders nothing at all), so every bar control here is
// its own single-root component instead of one fragment-returning cluster.
function NavStepButton(props: { nav: () => WebViewNavigation | null; web: () => MyBroWebViewRef | null; direction: "back" | "forward" }) {
  const { nav, web, direction } = props;
  const capability = direction === "back" ? "canGoBack" : "canGoForward";
  const step = () => {
    if (!nav()?.[capability]) return;
    if (direction === "back") web()?.goBack();
    else web()?.goForward();
  };
  return <IconBtn label={direction === "back" ? "◀" : "▶"} dim={!nav()?.[capability]} onPress={step} />;
}

function ReloadOrStopButton(props: { nav: () => WebViewNavigation | null; web: () => MyBroWebViewRef | null }) {
  const { nav, web } = props;
  return <IconBtn label={nav()?.loading ? "✕" : "⟳"} onPress={() => (nav()?.loading ? web()?.stopLoading() : web()?.reload())} />;
}

function splitBeside(tabId: string, axis: "horizontal" | "vertical") {
  const nid = splitViewportWithNewTab(tabId, axis);
  if (nid) setTimeout(() => { try { addrRefs.get(nid)?.focus?.(); } catch {} }, 100);
}

function UnsplitButton(props: { tabId: string; win: BrowserWindowModel }) {
  const { tabId, win } = props;
  const unsplitHere = () => {
    const l = win.layout();
    if (!l) return;
    const g = findGroupOfPanel(centerOf(l), panelKey(tabId));
    if (g) unsplitGroup(win.id, g.id as number);
  };
  return <IconBtn label="⧉" onPress={unsplitHere} />;
}

function SplitButton(props: { tabId: string; axis: "horizontal" | "vertical"; label: string }) {
  return <IconBtn label={props.label} onPress={() => splitBeside(props.tabId, props.axis)} />;
}

function ViewportAddressBar(props: {
  tabId: string;
  win: BrowserWindowModel;
  nav: () => WebViewNavigation | null;
  editing: { (): string | null; set(v: string | null): void };
  web: () => MyBroWebViewRef | null;
  submit: (text: string) => void;
}) {
  const { tabId, win, nav, editing, web, submit } = props;
  return (
    <View class="flex-row items-center gap-1 px-2 py-1 border-b border-border bg-background">
      <NavStepButton nav={nav} web={web} direction="back" />
      <NavStepButton nav={nav} web={web} direction="forward" />
      <ReloadOrStopButton nav={nav} web={web} />
      <View class="flex-1">
        <Input
          ref={keyedRef(addrRefs, tabId)}
          class="h-7 px-2 text-sm rounded-md bg-muted text-foreground"
          value={editing() ?? displayUrl(nav()?.url ?? tabs()[tabId]?.url ?? "")}
          placeholder="Search or enter address"
          testID="addr"
          selectTextOnFocus
          autoCorrect={false}
          autoCapitalize="none"
          submitBehavior="blurAndSubmit"
          onChange={(e) => editing.set(e.value)}
          onSubmit={(e) => submit(e.text)}
        />
      </View>
      {(() => { const l = win.layout(); return l && allGroupsInCenter(l).length > 1; })() && (
        <UnsplitButton tabId={tabId} win={win} />
      )}
      <SplitButton tabId={tabId} axis="horizontal" label="◫" />
      <SplitButton tabId={tabId} axis="vertical" label="⬒" />
    </View>
  );
}

type FindInPage = ReturnType<typeof setupFindInPage>;

// the measuring probe and mirror text exist because the count sits inside the
// field without overlapping the query: the input's own content size trims
// trailing whitespace, so an invisible mirror's layout measures it instead
function FindMeasureProbe(props: { find: FindInPage }) {
  return (
    <View
      ref={(r) => {
        if (!r) return;
        setTimeout(async () => {
          try {
            const [m, p] = await Promise.all([props.find.fieldRef()?.measure(), r.measure()]);
            if (m && p) {
              const w = p.pagePosition.x - m.pagePosition.x;
              if (w > 40) props.find.findFieldW.set(w);
            }
          } catch {}
        }, 60);
      }}
      style={{ position: "absolute", right: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: "none" }}
    />
  );
}

function FindInPageBar(props: { find: FindInPage }) {
  const find = props.find;
  return (
    <View class="flex-row items-center gap-1 px-2 py-1 border-b border-border bg-muted" captureKeys={["escape"]}>
      <View
        class="flex-1"
        style={{ position: "relative" }}
        ref={(r) => { find.setFieldRef(r); }}
      >
        <FindMeasureProbe find={find} />
        <Input
          class="h-6 px-2 text-sm rounded bg-background text-foreground"
          placeholder="Find in page"
          testID="find-in-page-input"
          onContentSizeChange={(e) => find.findTextW.set(e.size.width)}
          autoFocus
          defaultValue=""
          submitBehavior="submit"
          onChange={(e) => find.onQueryChange(e.value)}
          onCompositionChange={(e) => find.onCompositionChange(e.composing)}
          onSubmit={() => find.submitFind()}
          onKeyPress={(e) => {
            // a bare escape in a field reaches key_press before AppKit spends it on blur
            if (e.key === "Escape") find.closeFind();
          }}
          onFocus={() => find.bindStepKeys()}
          onBlur={() => find.unbindStepKeys()}
        />
        {/* invisible mirror of the query: its layout measures trailing whitespace too,
            which the input's own content size trims (the count then overlapped the text) */}
        <Text
          class="text-sm"
          style={{ position: "absolute", left: 0, top: -100, opacity: 0, pointerEvents: "none" }}
          onTextLayout={(e) => {
            const w = e.lines[0]?.bounds?.size?.width;
            if (typeof w === "number" && isFinite(w)) find.findTextW.set(w);
          }}
        >
          {find.findQuery() || " "}
        </Text>
        {find.findQuery() && (
          <Text
            class="text-xs text-muted-foreground"
            style={{
              position: "absolute",
              left: Math.min(10 + find.findTextW() + 6, find.findFieldW() - 44),
              top: 5, opacity: 0.7, fontVariant: ["tabular-nums"], pointerEvents: "none",
            }}
          >
            {find.findCount() === 0 ? "0/0" : `${find.findPos()}/${find.findCount()}`}
          </Text>
        )}
      </View>
      <IconBtn label="✕" onPress={() => find.closeFind()} />
    </View>
  );
}

export function ViewportPanel(props: { tabId: string; window: BrowserWindowModel }) {
  const tabId = props.tabId;
  const win = props.window;
  let web!: MyBroWebViewRef;
  const nav = signal<WebViewNavigation | null>(null);
  const editing = signal<string | null>(null);
  // session-only status-overlay target reported by this tab's page
  const hoverUrl = signal<string | null>(null);
  const loadProgress = signal(0);
  const vaultNotice = signal<string | null>(null);
  let vaultNoticeTimer: number | null = null;

  const tab = () => tabs()[tabId];
  const loadError = () => tabLoadErrors()[tabId];
  // loadHTMLString itself produces one loadStart. That start belongs to the
  // generated error page, not to recovery from the error, so consume it once.
  // Initialize from an existing error too: moving or sleeping this panel can
  // remount the webview while its session-only error state survives.
  let errorPageLoadPending = !!loadError();

  const commandRetry = (view: MyBroWebViewRef | null, error: TabLoadError | null) => {
    // Once the explicit replacement load is commanded, the next start is that
    // navigation's; clearing the html-backed error state still waits for loadStart.
    if (retryErrorPageLoad(view, error, tab()?.url ?? "")) {
      errorPageLoadPending = false;
    }
  };

  const retryErrorPage = (view: MyBroWebViewRef | null, nonce: unknown) => {
    if (errorPageMessageAction(view, tabId, nonce, tab()?.url ?? "", "retry")) errorPageLoadPending = false;
  };

  const proceedInsecure = (view: MyBroWebViewRef | null, nonce: unknown) => {
    if (errorPageMessageAction(view, tabId, nonce, tab()?.url ?? "", "proceed")) errorPageLoadPending = false;
  };

  const assignWebRef = (r: MyBroWebViewRef | null) => {
    // While an error page is shown, reload means retry the original URL: a
    // native reload would otherwise reload the generated HTML document itself.
    const view = r ? {
      ...r,
      reload: () => (loadError() ? commandRetry(r, loadError() ?? null) : r.reload()),
    } as MyBroWebViewRef : null;
    web = view as MyBroWebViewRef;
    if (view) {
      webRefs.set(tabId, view);
    } else {
      webRefs.delete(tabId);
      // the webview a pending close probe measured is gone: fail toward close
      invalidateCloseProbe(tabId, "unmounted");
    }
  };

  const errorHtml = () => {
    const error = loadError();
    return error ? errorPageHtml(error) : undefined;
  };

  const onWebError = (e: MyBroWebViewError) => {
    invalidateCloseProbe(tabId, "error");
    // a load error ends the wake reload just as completion does
    wakeThumbs.dismissOverlay();
    if (recoverTerminatedWebView(e, web, tabId, () => tab()?.url)) return;
    const error = navigationLoadError(e, tab()?.url);
    if (!error) return;
    errorPageLoadPending = true;
    setTabLoadError(tabId, error);
  };

  const pageNavHooks = makePageNavHooks(tabId, () => web, retryErrorPage, proceedInsecure, (url) => hoverUrl.set(url));

  const onPageMessage = (e: { data: string }) => {
    handlePageMessage(tabId, e.data, tab, () => web, findCount, findPos, pageNavHooks);
  };

  const onVaultState = (event: MyBroWebViewVaultState) => {
    const text = vaultFillNotice(event);
    if (!text) return;
    if (vaultNoticeTimer) clearTimeout(vaultNoticeTimer);
    vaultNotice.set(text);
    vaultNoticeTimer = setTimeout(() => {
      vaultNoticeTimer = null;
      vaultNotice.set(null);
    }, 3200);
  };

  const submit = (text: string) => {
    const url = normalizeUrl(text);
    if (!url) return;
    editing.set(null);
    const cur = tab()?.url;
    if (url === cur) {
      web?.reload();
      return;
    }
    updateTab(tabId, { url, scrollY: 0 });
    try {
      web?.load({ src: url });
    } catch {
      // webview not ready yet; src prop will pick it up
    }
  };

  const restoreScroll = () => {
    const y = tab()?.scrollY ?? 0;
    if (y > 0) {
      try { web?.injectJavaScript(`window.scrollTo(0, ${Math.round(y)});`); } catch {}
    }
  };

  const zoom = () => pageZoomOf(tab()?.zoom);
  const find = setupFindInPage({ tabId, web: () => web });
  const findOpen = find.findOpen;
  const findCount = find.findCount;
  const findPos = find.findPos;

  // in-flight downloads, playback state and crash-recovery attempts are runtime
  // state of this panel: they end with it
  let captureEventsLive = true;

  // capture scheduling and the wake placeholder of this panel
  const wakeThumbs = setupWakeThumbnails({ tabId, windowId: win.id, tab, nav, isLive: () => captureEventsLive });
  effect(() => () => {
    captureEventsLive = false;
    clearViewportRuntimeState(tabId, vaultNoticeTimer);
  });

  const t0 = tab();
  // Creation-time restore correlation. A waking sleeping tab keeps its entity
  // id, so its key is that id while the wake marker is live. A reopened closed
  // tab gets a fresh entity id and consumes its one-time correlation here.
  const interactionStateKey = interactionStateKeyForMount(tabId);
  let rootRef: ViewRef | null = null;
  return (
    <View
      ref={(r) => {
        rootRef = r;
        const registry = dragRegistryForWindow(win.id);
        if (r) registry.viewportRootRefs.set(tabId, r);
        else if (registry.viewportRootRefs.get(tabId) === rootRef) registry.viewportRootRefs.delete(tabId);
      }}
      class="flex-1 flex-col bg-background relative"
      style={{ flex: 1, overflow: "hidden" }}
    >
      {/* per-viewport address bar */}
      <ViewportAddressBar
        tabId={tabId}
        win={win}
        nav={nav}
        editing={editing}
        web={() => web}
        submit={submit}
      />
      {/* find bar */}
      {findOpen() && <FindInPageBar find={find} />}
      {/* web content */}
      <View class="flex-1 relative">
        <MyBroWebView
          ref={assignWebRef}
          testID={`webview-${tabId}`}
          src={t0?.url || "about:blank"}
          html={errorHtml()}
          class="flex-1"
          injectedJavaScript={SCROLL_REPORTER + "\n" + MEDIA_WATCHER_SCRIPT}
          injectedJavaScriptBeforeContentLoaded={NAV_BRIDGE_SCRIPT + "\n" + VAULT_CAPTURE_SCRIPT + "\n" + GEOLOCATION_SCRIPT + "\n" + NOTIFICATION_SCRIPT}
          desktop={{ allowsBackForwardNavigationGestures: true }}
          pageZoom={zoom()}
          incognito={isIncognitoTab(t0)}
          contentBlocking={contentBlockingEnabled()}
          sitePermissions={permissionSnapshotForTab(isIncognitoTab(t0))}
          browserActive={focusedActiveTabId(win.id) === tabId}
          browserOrder={tab()?.order ?? Number.MAX_SAFE_INTEGER}
          browserCreationToken={extensionTabCreationToken(tabId)}
          interactionStateKey={interactionStateKey}
          onLoadStart={() => {
            hoverUrl.set(null);
            loadProgress.set(0);
            invalidateCloseProbe(tabId, "navigation");
            if (errorPageLoadPending) {
              errorPageLoadPending = false;
              return;
            }
            clearTabLoadError(tabId);
          }}
          onNavigationStateChange={(n) => {
            nav.set(n);
            if (navigationClearsHover(n, tab()?.url)) hoverUrl.set(null);
            if (!n.loading) editing.set(null);
            const patch = navigationEntityPatch(n, tab());
            if (patch) updateTab(tabId, patch);
          }}
          onLoad={() => {
            resetRecovery(tabId);
            restoreScroll();
            wakeThumbs.noteLoadFinished(!!loadError());
            if (mutedTabs().has(tabId)) applyTabMute(web, true);
          }}
          onError={onWebError}
          onDownload={(e) => handleTabDownload(tabId, e)}
          onPdfSaved={(e) => handlePdfSaved(e, tabId)}
          onPdfSaveFailed={(e) => handlePdfSaveFailed(e, tabId)}
          onProgress={(e) => loadProgress.set(e.progress)}
          onMediaCapture={(event) => handleLiveMediaCapture(tabId, event, captureEventsLive)}
          onOpenInNewTab={nativeOpenInNewTab(tabId)}
          onPopup={nativePopup(tabId)}
          onPopupWindow={(event) => reportPopupWindowDiagnostic(tabId, event)}
          onExternalNavigation={nativeExternalNavigation(tabId)}
          onWebNotification={(event) => handleWebNotification(event, (ack) => web?.acknowledgeWebNotification(ack))}
          onSitePermission={(event) => handleSitePermissionEvent(event, isIncognitoTab(tab()))}
          onMessage={onPageMessage}
          onCloseProbe={(e) => handleCloseProbeResult(tabId, e)}
          onVaultState={onVaultState}
        />
        <If when={wakeThumbs.overlayUrl()}>
          {(dataUrl) => <WakeThumbnailOverlay tabId={tabId} dataUrl={dataUrl()} />}
        </If>
        <LoadProgressBar navigation={nav()} progress={loadProgress()} />
        <LinkHoverOverlay tabId={tabId} url={hoverUrl} windowId={win.id} />
        <VaultFillStatusRegion tabId={tabId} notice={vaultNotice} />
      </View>
      {/* bottom-right probe: drag hit-testing derives this viewport's size from its position */}
      <View
        ref={(r) => {
          const registry = dragRegistryForWindow(win.id);
          if (r) registry.viewportProbeRefs.set(tabId, r);
          else registry.viewportProbeRefs.delete(tabId);
        }}
        class="absolute"
        style={{ right: 0, bottom: 0, width: 1, height: 1, opacity: 0, pointerEvents: "none" }}
      />
    </View>
  );
}

