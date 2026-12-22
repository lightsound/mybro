// mybro operations: every mutation of tabs, spaces and the dock layout.
// the entities and root signals live in ./state (a leaf), pure tree
// operations in ./tree, save/load in ./persist — this module is the verbs.
import { batch } from "nsh";
import { walkNodes, centerOf, findGroupOfPanel, allGroupsInCenter, withPanelInserted, withPanelAppended, withPanelRemoved, extractArrangement, isTabsTree, type SplitNode, type Tree, type TabsTree } from "./tree";
import {
  TabEntity, Space, TabKind, TabLoadError, tabs, tabLoadErrors, spaces, booted,
  isIncognitoTab, panelKey, tabIdOf, newId, newOrder, newNodeId, panelVisibleInSpace, panelsOptionsForSpace, awakeKeysOfSpace, TOOL_PANELS, newTabLoadErrorNonce,
  closedStack, touchTabMru, forgetTabMru, mruFocusCandidate, CLOSED_TAB_CAP,
} from "./state";
import {
  browserPanelKeysInLayout, claimTabInWindow, ensureMainBrowserWindow, focusOwningWindow, forgetIncognitoWindowResidence, isTabOwnedElsewhere,
  lastFocusedBrowserWindowId, mainBrowserWindowSuppressed, orderedWindowModels, ownerOfTab, releaseTabOwnership, sanitizeLayoutForWindow, windowModels, windowOfTabOrNull, windowOrder,
  type BrowserWindowModel, type WindowId,
} from "./windows";
import { scheduleSave, bootstrap } from "./persist";
import { downloadingTabs } from "./downloads";
import { clearTabMedia, mediaCaptureTabs, mediaPlayingTabs } from "./media";
import { autoSleepDueIds } from "./autosleep";
import { history, recordVisit, updateVisitTitle } from "./history";
import { nextSearchEngine, searchEngine, type SearchEngineId } from "./searchengine";
import { contentBlockingEnabled } from "./contentblocking";
import { canonicalSiteKey, siteZoomAtBirth, siteZoomForUrl, rememberSiteZoom } from "./sitesettings";
import { nextPageZoom, pageZoomOf, type PageZoomCommand } from "./zoom";
import { signalBrowserClose, webRefs } from "./webrefs";
import {
  captureThumbnailNow, clearTabWoken, noteTabPatchForWake, removeThumbnail,
} from "./thumbnails";
import {
  consumeReopenedInteractionStateKey, discardInteractionStates, rememberReopenedInteractionState,
} from "./interactionstates";
import type { DockAreaLayout } from "nsh/base";

// consumers keep a single import site: the domain modules re-export through here
export { centerOf, findGroupOfPanel, allGroupsInCenter };
export {
  tabs, tabLoadErrors, spaces, booted, panelKey, tabIdOf,
  newNodeId, panelsOptionsForSpace, scheduleSave, bootstrap, closedStack, touchTabMru, history,
};
export type { TabEntity, Space, TabKind, TabLoadError };

// ---------- settings operations ----------

function setSearchEngine(next: SearchEngineId) {
  if (next === searchEngine()) return;
  searchEngine.set(next);
  scheduleSave();
}

// the palette's single settings row cycles the presets; each pick is saved
// with the regular session-state write rather than a settings-side channel
export function cycleSearchEngine(): SearchEngineId {
  const next = nextSearchEngine();
  setSearchEngine(next);
  return next;
}

// the palette row is a boolean rather than a cycle; live webviews receive the
// prop, and the caller reloads the focused tab because WebKit rule-list changes
// affect future resource loads/navigations rather than already-loaded resources
export function toggleContentBlocking(): boolean {
  const next = !contentBlockingEnabled();
  contentBlockingEnabled.set(next);
  scheduleSave();
  return next;
}

// changing zoom is a tab mutation plus a full-origin memory write. inherited
// zoom itself never writes memory, so applying a stored level cannot feed back
// into the store as a fresh user choice.
export function zoomTab(id: string, command: PageZoomCommand) {
  const t = tabs()[id];
  if (!t) return;
  const zoom = nextPageZoom(t.zoom, command);
  batch(() => {
    updateTab(id, { zoom });
    rememberSiteZoom(t.url, zoom, isIncognitoTab(t));
  });
}

function birthZoomPatch(url: string, incognito: boolean): Pick<TabEntity, "zoom"> {
  const zoom = siteZoomAtBirth(url, incognito);
  return zoom === 1 ? {} : { zoom };
}

function zoomAfterNavigation(t: TabEntity, nextUrl: string): number {
  const from = canonicalSiteKey(t.url);
  const to = canonicalSiteKey(nextUrl);
  if (from !== null && from === to) return pageZoomOf(t.zoom);
  if (isIncognitoTab(t)) return 1;
  return siteZoomForUrl(nextUrl) ?? 1;
}

function patchWithNavigationZoom(t: TabEntity, patch: Partial<Omit<TabEntity, "id" | "incognito">>) {
  if (typeof patch.url !== "string" || patch.url === t.url || typeof patch.zoom === "number") return patch;
  const inherited = zoomAfterNavigation(t, patch.url);
  return inherited === pageZoomOf(t.zoom) ? patch : { ...patch, zoom: inherited };
}

// ---------- tab operations ----------
// NOTE: layout mutations happen through the layout signal; App passes it to DockArea.

// Every error instance receives a fresh nonce here, at the point its runtime
// state is created. A retry that fails again is a new error instance and
// therefore a new nonce; the consumed nonce of the previous page cannot be
// replayed against it.
export function setTabLoadError(id: string, error: Omit<TabLoadError, "nonce">): TabLoadError | null {
  if (!tabs()[id]) return null;
  const stored: TabLoadError = { ...error, nonce: newTabLoadErrorNonce() };
  tabLoadErrors.set({ ...tabLoadErrors(), [id]: stored });
  return stored;
}

// Validates and consumes the bearer nonce of the tab's live error state.
// Exact string equality is required; missing, malformed, stale or replayed
// nonces are ignored silently. The mutation is deliberately in place: the
// nonce is a non-rendered capability, and publishing a state update here would
// regenerate/reload the error HTML in the instant before the commanded retry
// navigation starts. The error details themselves remain immutable UI state.
export function consumeTabLoadErrorNonce(id: string, nonce: unknown): TabLoadError | null {
  const error = tabLoadErrors()[id];
  if (!error?.nonce || typeof nonce !== "string" || nonce !== error.nonce) return null;
  const consumed = { ...error };
  error.nonce = null;
  return consumed;
}

export function clearTabLoadError(id: string) {
  if (!(id in tabLoadErrors())) return;
  const next = { ...tabLoadErrors() };
  delete next[id];
  tabLoadErrors.set(next);
}

// incognito and id are birth identity, not mutable tab state.
export function updateTab(id: string, patch: Partial<Omit<TabEntity, "id" | "incognito">>) {
  const t = tabs()[id];
  if (!t) return;
  // the choke point of every wake path: a real sleeping→awake transition
  // marks the wake session-only before the entity flips (see thumbnails.ts)
  noteTabPatchForWake(t, patch.sleeping);
  const nextUrl = typeof patch.url === "string" ? patch.url : null;
  const urlChanged = nextUrl !== null && nextUrl !== t.url;
  const nextPatch = patchWithNavigationZoom(t, patch);
  batch(() => {
    tabs.set({ ...tabs(), [id]: { ...t, ...nextPatch } });
    if (urlChanged) {
      clearTabLoadError(id);
      recordVisit(id, nextUrl, patch.title ?? t.title, t.spaceId);
    } else if (typeof patch.title === "string") {
      updateVisitTitle(id, t.url, patch.title);
    }
    scheduleSave();
  });
}

function operationWindow(windowId: WindowId): BrowserWindowModel | null {
  const existing = windowModels()[windowId];
  if (existing) return existing;
  return windowId === "main" && !mainBrowserWindowSuppressed() ? ensureMainBrowserWindow() : null;
}

function operationWindows(): BrowserWindowModel[] {
  const models = orderedWindowModels();
  if (models.length || mainBrowserWindowSuppressed()) return models;
  return [ensureMainBrowserWindow()];
}

function fallbackActiveSpaceId(): string {
  return windowModels().main?.activeSpaceId() ?? spaces()[0]?.id ?? "";
}

function panelVisibleInWindow(key: string, win: BrowserWindowModel): boolean {
  return panelVisibleInSpace(key, win.activeSpaceId());
}

function panelOnScreenInWindow(l: DockAreaLayout | null, key: string, win: BrowserWindowModel): boolean {
  const grp = l ? findGroupOfPanel(centerOf(l), key) : null;
  return !!grp && panelVisibleInWindow(key, win) && (grp.panels ?? [])[grp.activeIndex ?? 0] === key;
}

function fallbackWindowIdForUnownedSource(): WindowId {
  if (windowModels().main) return "main";
  const focused = lastFocusedBrowserWindowId();
  if (windowModels()[focused]) return focused;
  return windowOrder().find((id) => windowModels()[id]) ?? "main";
}

function ownerOrFallbackWindowId(tabId: string): WindowId {
  const owner = ownerOfTab(tabId);
  const ownerWindow = windowOfTabOrNull(tabId);
  if (ownerWindow) return ownerWindow.id;
  if (owner) releaseTabOwnership(tabId, owner);
  const host = windowIdHostingPanel(tabId);
  if (host) {
    claimTabInWindow(tabId, host);
    return host;
  }
  return fallbackWindowIdForUnownedSource();
}

function windowIdHostingPanel(tabId: string): WindowId | null {
  const key = panelKey(tabId);
  for (const win of operationWindows()) {
    if (browserPanelKeysInLayout(win.layout()).includes(key)) return win.id;
  }
  return null;
}

function removePanelFromWindowLayouts(key: string): WindowId | null {
  let host: WindowId | null = null;
  for (const win of operationWindows()) {
    const l = win.layout();
    if (!l || !browserPanelKeysInLayout(l).includes(key)) continue;
    if (!host) host = win.id;
    win.layout.set(withPanelRemoved(l, key));
  }
  return host;
}

function detachTabFromWindows(id: string) {
  removePanelFromWindowLayouts(panelKey(id));
  releaseTabOwnership(id);
  clearTabMedia(id);
}

function awakeTabIdOfKey(key: string): string | null {
  const tabId = tabIdOf(key);
  const entity = tabId ? tabs()[tabId] : null;
  if (!tabId || !entity || entity.sleeping) return null;
  return tabId;
}

function claimHostedUnownedTabs(win: BrowserWindowModel) {
  for (const key of browserPanelKeysInLayout(win.layout())) {
    const tabId = awakeTabIdOfKey(key);
    if (!tabId) continue;
    if (ownerOfTab(tabId) !== win.id && !isTabOwnedElsewhere(tabId, win.id)) claimTabInWindow(tabId, win.id);
  }
}

function claimKeysInWindow(keys: Iterable<string>, windowId: WindowId) {
  for (const key of keys) {
    const tabId = awakeTabIdOfKey(key);
    if (!tabId || ownerOfTab(tabId) === windowId) continue;
    claimTabInWindow(tabId, windowId);
  }
}

function canHostTabInWindow(tabId: string, windowId: WindowId): boolean {
  return !!tabs()[tabId] && !isTabOwnedElsewhere(tabId, windowId);
}

function operationWindowLayout(windowId: WindowId): { win: BrowserWindowModel; l: DockAreaLayout } | null {
  const win = operationWindow(windowId);
  const l = win?.layout();
  if (!win || !l) return null;
  return { win, l };
}

// on screen in some viewport of this window right now (each split group has one active panel)
export function tabOnScreen(tabId: string, windowId: WindowId): boolean {
  const wl = operationWindowLayout(windowId);
  if (!wl) return false;
  const key = panelKey(tabId);
  return allGroupsInCenter(wl.l).some((g) => (g.panels ?? [])[(g.activeIndex ?? 0)] === key);
}

// focused viewport group: tracked group id if it still exists in center, else first visible browser group in center
export function targetGroupId(windowId: WindowId): number | null {
  const win = operationWindow(windowId);
  const l = win?.layout();
  if (!win || !l) return null;
  const groups = allGroupsInCenter(l);
  const usable = (g: TabsTree) => (g.panels ?? []).some((k) => panelVisibleInWindow(k, win));
  const fg = win.focusedGroupId();
  if (fg != null) {
    const g = groups.find((x) => x.id === fg);
    if (g && usable(g)) return fg;
  }
  for (const g of groups) {
    if (usable(g)) return g.id;
  }
  return null; // caller creates a fresh group
}

// active browser tab id of the focused viewport group, shared by keyboard
// commands and command-palette actions
export function focusedActiveTabId(windowId: WindowId): string | null {
  const win = windowModels()[windowId] ?? null;
  const l = win?.layout();
  if (!win || !l) return null;
  const groups = allGroupsInCenter(l);
  const fg = win.focusedGroupId();
  const g = groups.find((x) => x.id === fg) ?? groups.find((x) => (x.panels ?? []).some((k: string) => tabIdOf(k)));
  if (!g) return null;
  const keys = (g.panels ?? []) as string[];
  const idx = Math.min(g.activeIndex ?? 0, keys.length - 1);
  return keys[idx] ? tabIdOf(keys[idx]) : null;
}

function activateTabAfterLayoutChange(win: BrowserWindowModel, id: string, next: DockAreaLayout, groupId: number | null = null) {
  batch(() => {
    win.layout.set(next);
    if (groupId != null) win.focusedGroupId.set(groupId);
    touchTabMru(id);
    updateTab(id, { sleeping: false, lastActiveAt: Date.now() });
    scheduleSave();
  });
}

function openTabInGroup(tabId: string, windowId: WindowId, groupId: number | null) {
  const win = operationWindow(windowId);
  const l = win?.layout();
  if (!win || !l || !canHostTabInWindow(tabId, windowId)) return;
  const key = panelKey(tabId);
  let next: DockAreaLayout;
  if (groupId != null) {
    next = withPanelInserted(l, groupId, key);
  } else {
    // no usable group: create one in the center, preserving any existing center as a sibling
    const copy: DockAreaLayout = JSON.parse(JSON.stringify(l));
    const g: TabsTree = { type: "tabs", id: newNodeId(), panels: [key], activeIndex: 0 };
    const cur = copy.center;
    if (cur && allGroupsInCenter(copy).length > 0) {
      copy.center = { type: "split", id: newNodeId(), axis: "horizontal", children: [g, cur], sizes: [null, null] };
    } else {
      copy.center = { type: "split", id: newNodeId(), axis: "horizontal", children: [g], sizes: [null] };
    }
    next = copy;
  }
  batch(() => {
    if (!claimTabInWindow(tabId, windowId)) return;
    activateTabAfterLayoutChange(win, tabId, next, groupId);
  });
}

function appendTabInGroup(tabId: string, windowId: WindowId, groupId: number): boolean {
  const win = operationWindow(windowId);
  const l = win?.layout();
  if (!win || !l || !canHostTabInWindow(tabId, windowId)) return false;
  return batch(() => {
    if (!claimTabInWindow(tabId, windowId)) return false;
    win.layout.set(withPanelAppended(l, groupId, panelKey(tabId)));
    scheduleSave();
    return true;
  });
}

export function createTab(url: string, opts: { kind?: TabKind; spaceId?: string; activate?: boolean; incognito?: boolean } = {}, windowId: WindowId) {
  const win = operationWindow(windowId);
  const id = newId();
  const spaceId = opts.spaceId ?? win?.activeSpaceId() ?? fallbackActiveSpaceId();
  const ent: TabEntity = {
    id,
    url,
    title: "",
    kind: opts.kind ?? "normal",
    spaceId,
    sleeping: false,
    scrollY: 0,
    lastActiveAt: Date.now(),
    order: newOrder(),
    favicon: "",
    incognito: opts.incognito === true,
    ...birthZoomPatch(url, opts.incognito === true),
  };
  batch(() => {
    tabs.set({ ...tabs(), [id]: ent });
    recordVisit(id, url, "", spaceId);
    if (opts.activate !== false) {
      openTabInGroup(id, windowId, targetGroupId(windowId));
    }
    scheduleSave();
  });
  return id;
}

// a url activated inside web content (link click, window.open, the page's
// context menu): opens as a new tab of the source tab's space, placed in the
// group the source panel sits in — the clicked webview is not necessarily the
// focused one, so targetGroupId() alone would pick the wrong group.
// background appends the panel without activating it.
export function openUrlInNewTab(url: string, sourceTabId: string, opts: { background?: boolean } = {}): string | null {
  const source = tabs()[sourceTabId];
  if (!source) return null;
  return batch(() => {
    const windowId = ownerOrFallbackWindowId(sourceTabId);
    const id = createTab(url, { activate: false, spaceId: source.spaceId, incognito: isIncognitoTab(source) }, windowId);
    const win = operationWindow(windowId);
    const l = win?.layout() ?? null;
    const grp = l ? findGroupOfPanel(centerOf(l), panelKey(sourceTabId)) : null;
    const groupId = grp ? (grp.id as number) : targetGroupId(windowId);
    if (opts.background && groupId != null && l) {
      appendTabInGroup(id, windowId, groupId);
    } else {
      openTabInGroup(id, windowId, groupId);
    }
    return id;
  });
}

// one-time correlation tokens of extension `tabs.create` requests, keyed by
// the tab created for each. Ephemeral by design: a token is meaningful only
// until the first webview mount consumes it natively, and harmless after —
// the parked completion it correlates with is long gone, so a re-mounted
// (slept, then woken) webview carrying it again cannot complete anything.
const extensionCreationTokens = new Map<string, string>();

export function extensionTabCreationToken(tabId: string): string | undefined {
  return extensionCreationTokens.get(tabId);
}

// chrome.tabs.create requested by an extension, mediated through the native
// open-new-tab delegate: the entity is created inactive, the correlation
// token rides to the first webview mount as a creation-time prop, and the
// panel is placed like a link-opened tab — appended in the target group for
// a background request, opened (activated) there for an active one. Never
// incognito: incognito webviews never register as extension tabs, so the
// request would fail closed into the native timeout.
export function createExtensionRequestedTab(url: string, active: boolean, token: string): void {
  const windowId = fallbackWindowIdForUnownedSource();
  const id = createTab(url || "about:blank", { activate: false }, windowId);
  extensionCreationTokens.set(id, token);
  const groupId = targetGroupId(windowId);
  if (active || groupId == null) {
    openTabInGroup(id, windowId, groupId);
  } else {
    appendTabInGroup(id, windowId, groupId);
  }
}

function mruFocusCandidateForWindow(win: BrowserWindowModel, excludeId: string): string | null {
  return mruFocusCandidate(win.activeSpaceId(), excludeId, (id) => {
    const ownerWindow = windowOfTabOrNull(id);
    return !ownerWindow || ownerWindow.id === win.id;
  });
}

// after the on-screen tab closes, focus goes to the most recently used tab
// still usable in that window's active space; nothing happens when there is none
function focusMruAfterClose(closedId: string, wasActive: boolean, windowId: WindowId) {
  if (!wasActive) return;
  const win = operationWindow(windowId);
  if (!win) return;
  const next = mruFocusCandidateForWindow(win, closedId);
  if (next) activateTab(next, windowId);
}

function rememberClosedTab(t: TabEntity) {
  if (t.incognito) return;
  const entry = {
    url: t.url,
    title: t.title,
    favicon: t.favicon,
    order: t.order,
    spaceId: t.spaceId,
    // session-only correlation into the native registry; persist.ts strips it
    interactionStateKey: t.id,
  };
  const next = [...closedStack(), entry];
  const evicted = next.slice(0, Math.max(0, next.length - CLOSED_TAB_CAP));
  closedStack.set(next.slice(-CLOSED_TAB_CAP));
  discardInteractionStates(evicted.map((closed) => closed.interactionStateKey));
}

function normalTabEntity(id: string): TabEntity | null {
  const t = tabs()[id];
  return t && t.kind === "normal" ? t : null;
}

function closeableNormalTab(id: string): TabEntity | null {
  const t = normalTabEntity(id);
  if (!t) return null;
  signalBrowserClose(id, !isIncognitoTab(t));
  return t;
}

function deleteTabEntity(id: string, preserveInteractionState = false) {
  // If this entity was created by reopenClosedTab but died before its first
  // viewport mount consumed the correlation, the captured state is still
  // named after the older closed tab. Nothing can reach that key through the
  // new entity id, so entity death must discard it too.
  const unrestoredReopenKey = consumeReopenedInteractionStateKey(id);
  const m = { ...tabs() };
  delete m[id];
  tabs.set(m);
  forgetIncognitoWindowResidence(id);
  // entity death is the single file-teardown choke point: close, favorite
  // duplicate swallowing and favorite removal all end here. the native side
  // additionally invalidates in-flight captures so a racing completion
  // cannot recreate the file after this. The interaction-state key is the
  // same lifecycle boundary except for a normal close, whose state is handed
  // to the closed-stack entry rememberClosedTab writes immediately after.
  removeThumbnail(id);
  clearTabWoken(id);
  if (!preserveInteractionState) discardInteractionStates([id]);
  discardInteractionStates([unrestoredReopenKey]);
}

// entity teardown once a closing normal tab's panel is already out of the
// layout: closeTab removes the panel itself, the dock UI's remove path has
// DockArea do it — both end here so the closed stack and the runtime
// bookkeeping never diverge
function finalizeClosedTabAfterSignal(id: string, signalClose: boolean) {
  const t = signalClose ? closeableNormalTab(id) : normalTabEntity(id);
  if (!t) return;
  batch(() => {
    forgetTabMru(id);
    clearTabMedia(id);
    clearTabLoadError(id);
    releaseTabOwnership(id);
    deleteTabEntity(id, !isIncognitoTab(t));
    rememberClosedTab(t);
    scheduleSave();
  });
}

export function finalizeClosedTab(id: string) {
  finalizeClosedTabAfterSignal(id, true);
}

export function closeTab(id: string) {
  const t = closeableNormalTab(id);
  if (!t) return; // pinned/favorites cannot close
  const key = panelKey(id);
  const ownerWindow = windowOfTabOrNull(id);
  const panelHost = windowIdHostingPanel(id);
  const hostWindowId = ownerWindow?.id ?? panelHost ?? fallbackWindowIdForUnownedSource();
  const hostWindow = operationWindow(hostWindowId);
  const wasActive = hostWindow ? panelOnScreenInWindow(hostWindow.layout(), key, hostWindow) : false;
  batch(() => {
    removePanelFromWindowLayouts(key);
    // closeTab already sent the synchronous close/capture signal above, while
    // the live webview was guaranteed to exist. The shared finalize path must
    // not send a second browserClose or capture over the first one.
    finalizeClosedTabAfterSignal(id, false);
    focusMruAfterClose(id, wasActive, hostWindowId);
  });
}

// restores the most recently closed tab at its original order position
export function reopenClosedTab(windowId: WindowId): string | null {
  const win = operationWindow(windowId);
  if (!win) return null;
  const stack = closedStack();
  const c = stack[stack.length - 1];
  if (!c) return null;
  const id = newId();
  // reopens into the space the user is looking at; keeps the original
  // order position unless a living tab already holds it
  const taken = Object.values(tabs()).some((t) => t.order === c.order);
  const ent: TabEntity = {
    id, url: c.url, title: c.title, kind: "normal", spaceId: win.activeSpaceId(),
    sleeping: false, scrollY: 0, lastActiveAt: Date.now(),
    order: taken ? Math.max(0, ...Object.values(tabs()).map((t) => t.order)) + 1 : c.order,
    favicon: c.favicon,
    ...birthZoomPatch(c.url, false),
  };
  batch(() => {
    closedStack.set(stack.slice(0, -1));
    if (c.interactionStateKey) rememberReopenedInteractionState(id, c.interactionStateKey);
    tabs.set({ ...tabs(), [id]: ent });
    recordVisit(id, c.url, c.title, ent.spaceId);
    openTabInGroup(id, windowId, targetGroupId(windowId));
    scheduleSave();
  });
  return id;
}

// pin flips a tab between the normal and pinned sections of its space;
// favorites are global and untouched. order and spaceId are preserved.
export function togglePin(id: string) {
  const t = tabs()[id];
  if (!t || t.kind === "favorite") return;
  updateTab(id, { kind: t.kind === "pinned" ? "normal" : "pinned" });
}

// close every normal tab of the active space except the kept ids;
export function sleepTab(id: string) {
  const t = tabs()[id];
  if (!t || t.sleeping) return;
  // best-effort refresh capture while the webview is fully live, ahead of
  // every teardown signal. sleep deliberately does not wait for the async
  // snapshot: an immediate re-wake may show the previous debounced capture.
  captureThumbnailNow(id);
  signalBrowserClose(id, !isIncognitoTab(t));
  batch(() => {
    detachTabFromWindows(id);
    clearTabWoken(id);
    updateTab(id, { sleeping: true });
  });
}

function wakeTab(id: string, windowId: WindowId) {
  const t = tabs()[id];
  if (!t || isTabOwnedElsewhere(id, windowId)) return;
  batch(() => {
    updateTab(id, { sleeping: false });
    openTabInGroup(id, windowId, targetGroupId(windowId));
  });
}

function isTargetTabsGroup(node: Tree, groupId: number): boolean {
  return node.type === "tabs" && node.id === groupId;
}

function newSplitBesideWrapper(node: Tree, newGroup: Tree, axis: "horizontal" | "vertical", after: boolean): SplitNode {
  return {
    type: "split",
    id: newNodeId(),
    axis,
    children: after ? [node, newGroup] : [newGroup, node],
    sizes: [null, null],
  };
}

function spliceNewGroupBeside(parent: SplitNode, indexInParent: number, newGroup: Tree, after: boolean) {
  const at = indexInParent + (after ? 1 : 0);
  parent.children.splice(at, 0, newGroup);
  if (Array.isArray(parent.sizes)) parent.sizes.splice(at, 0, null);
}

function wrapChildBeside(parent: SplitNode, indexInParent: number, newGroup: Tree, axis: "horizontal" | "vertical", after: boolean) {
  const node = parent.children[indexInParent];
  parent.children[indexInParent] = newSplitBesideWrapper(node, newGroup, axis, after);
}

function placeNewGroupBesideTarget(parent: SplitNode, indexInParent: number, newGroup: Tree, axis: "horizontal" | "vertical", after: boolean) {
  if (parent.axis === axis) spliceNewGroupBeside(parent, indexInParent, newGroup, after);
  else wrapChildBeside(parent, indexInParent, newGroup, axis, after);
}

type SplitTargetLocation = {
  node: Tree;
  parent: SplitNode | null;
  indexInParent: number;
};

function findSplitTargetLocation(node: Tree, parent: SplitNode | null, indexInParent: number, groupId: number): SplitTargetLocation | null {
  if (isTargetTabsGroup(node, groupId)) return { node, parent, indexInParent };
  if (node.type !== "split") return null;
  const children = node.children ?? [];
  for (let childIndex = 0; childIndex < children.length; childIndex += 1) {
    const found = findSplitTargetLocation(children[childIndex], node, childIndex, groupId);
    if (found) return found;
  }
  return null;
}

// insert a fresh group holding `key` beside the group `groupId`, along axis ("horizontal" = left/right, "vertical" = above/below).
// `after` places the new group after (right/below) or before (left/above) the target.
// returns the new layout, or null when the group is not in the center.
function withGroupSplitBeside(l: DockAreaLayout, groupId: number, key: string, axis: "horizontal" | "vertical", after: boolean = true): DockAreaLayout | null {
  const copy: DockAreaLayout = JSON.parse(JSON.stringify(l));
  const newGroup: Tree = { type: "tabs", id: newNodeId(), panels: [key], activeIndex: 0 };
  const center = copy.center;
  if (!center) return null;
  const target = findSplitTargetLocation(center, null, 0, groupId);
  if (!target) return null;
  if (!target.parent) {
    copy.center = newSplitBesideWrapper(target.node, newGroup, axis, after);
    return copy;
  }
  placeNewGroupBesideTarget(target.parent, target.indexInParent, newGroup, axis, after);
  return copy;
}

const ROW_ORDER_STEP = 0.001;

function interpolatedFractionalOrder(prev: number | undefined, next: number | undefined, moverIndex: number, moverCount: number): number | null {
  if (prev == null || next == null) return null;
  return prev + ((next - prev) * (moverIndex + 1)) / (moverCount + 1);
}

function edgeFractionalOrder(prev: number | undefined, next: number | undefined, moverIndex: number, moverCount: number): number | null {
  if (prev != null) return prev + ROW_ORDER_STEP * (moverIndex + 1);
  if (next != null) return next - ROW_ORDER_STEP * (moverCount - moverIndex);
  return null;
}

function fractionalOrder(prev: number | undefined, next: number | undefined, moverIndex: number, moverCount: number): number | null {
  return interpolatedFractionalOrder(prev, next, moverIndex, moverCount) ?? edgeFractionalOrder(prev, next, moverIndex, moverCount);
}

function orderOf(row: TabEntity | undefined): number | undefined {
  return row?.order;
}

function singleInsertionOrder(rows: readonly TabEntity[], insertIndex: number): number {
  const idx = Math.max(0, Math.min(insertIndex, rows.length));
  return fractionalOrder(orderOf(rows[idx - 1]), orderOf(rows[idx]), 0, 1) ?? 1;
}

function reorderRowsAtFractionalIndex(rowFilter: (t: TabEntity) => boolean, moverIds: string[], insertIndex: number) {
  const moverSet = new Set(moverIds);
  const rowsAll = Object.values(tabs())
    .filter(rowFilter)
    .sort((a, b) => a.order - b.order);
  const stationary = rowsAll.filter((t) => !moverSet.has(t.id));
  const movers = rowsAll.filter((t) => moverSet.has(t.id));
  const idx = Math.max(0, Math.min(insertIndex, stationary.length));
  const prev = orderOf(stationary[idx - 1]);
  const next = orderOf(stationary[idx]);
  batch(() => {
    movers.forEach((m, i) => {
      const order = fractionalOrder(prev, next, i, movers.length);
      if (order !== null && order !== m.order) updateTab(m.id, { order });
    });
    scheduleSave();
  });
}

// move a tab into a NEW group split off the target group's side ("left" | "right" | "top" | "bottom").
// favorites reorder among themselves only; the panel shows them across spaces
export function reorderFavorites(moverIds: string[], insertIndex: number) {
  if (!moverIds.length) return;
  reorderRowsAtFractionalIndex((t) => t.kind === "favorite", moverIds, insertIndex);
}

// a favorite dragged back into the vertical list becomes a normal tab at that
// position, awake in the focused viewport
export function convertToNormal(id: string, insertIndex: number, windowId: WindowId) {
  const t = tabs()[id];
  const win = operationWindow(windowId);
  if (!t || t.kind !== "favorite" || !win || isTabOwnedElsewhere(id, windowId)) return;
  const spaceId = win.activeSpaceId();
  const normalsAll = Object.values(tabs())
    .filter((x) => x.kind === "normal" && x.spaceId === spaceId)
    .sort((a, b) => a.order - b.order);
  const order = singleInsertionOrder(normalsAll, insertIndex);
  batch(() => {
    updateTab(id, { kind: "normal", sleeping: false, spaceId, order, lastActiveAt: Date.now() });
    openTabInGroup(id, windowId, targetGroupId(windowId));
    scheduleSave();
  });
}

// remove empty tab groups and single-child splits, bottom-up
function pruneTree(node: Tree | null | undefined): Tree | null {
  if (!node) return null;
  if (node.type === "tabs") return (node.panels ?? []).length ? node : null;
  if (node.type === "split") {
    const kids = (node.children ?? []).map(pruneTree).filter((kid): kid is Tree => kid !== null);
    if (!kids.length) return null;
    if (kids.length === 1) return kids[0];
    node.children = kids;
    node.sizes = kids.map((_, i) => node.sizes?.[i] ?? null);
    return node;
  }
  return node;
}

// reorder rows inside their section: movers keep their relative order and
// are distributed into the fractional order gap at insertIndex, which counts
// only the stationary rows (as the drag hit-test does).
export function reorderRowsWithinSection(moverIds: string[], insertIndex: number, windowId: WindowId) {
  if (!moverIds.length) return;
  const win = operationWindow(windowId);
  const kind = tabs()[moverIds[0]]?.kind;
  if (!kind || !win) return;
  reorderRowsAtFractionalIndex((t) => t.kind === kind && t.spaceId === win.activeSpaceId(), moverIds, insertIndex);
}

// merge every panel of `sourceId` into the first other center group, then
// collapse the emptied group out of the tree — the inverse of splitting.
export function unsplitGroup(windowId: WindowId, sourceId: number): boolean {
  const wl = operationWindowLayout(windowId);
  if (!wl) return false;
  const l = wl.l;
  const groups = allGroupsInCenter(l);
  const source = groups.find((g) => g.id === sourceId);
  const target = groups.find((g) => g.id !== sourceId);
  if (!source || !target) return false;
  let next: DockAreaLayout = JSON.parse(JSON.stringify(l));
  for (const key of [...(source.panels ?? [])]) {
    next = withPanelRemoved(next, key);
    next = withPanelInserted(next, target.id as number, key);
  }
  const copy: DockAreaLayout = JSON.parse(JSON.stringify(next));
  copy.center = pruneTree(copy.center)!;
  batch(() => {
    wl.win.layout.set(copy);
    wl.win.focusedGroupId.set(target.id as number);
    scheduleSave();
  });
  return true;
}

type MovableTabPlacement = {
  win: BrowserWindowModel;
  key: string;
  l: DockAreaLayout;
  cur: TabsTree | null;
};

function movableTabPlacement(id: string, windowId: WindowId): MovableTabPlacement | null {
  const t = tabs()[id];
  const win = operationWindow(windowId);
  if (!t || !win || isTabOwnedElsewhere(id, windowId)) return null;
  const key = panelKey(id);
  const l = win.layout();
  if (!l) return null;
  const cur = findGroupOfPanel(centerOf(l), key);
  return { win, key, l, cur };
}

function tabMovePlacement(id: string, windowId: WindowId, groupId: number, currentTargetBehavior: "activate" | "split"): MovableTabPlacement | null {
  const placement = movableTabPlacement(id, windowId);
  if (!placement) return null;
  if (placement.cur && placement.cur.id === groupId) {
    // already active in that group: nothing to do
    if (currentTargetBehavior === "activate") {
      activateTab(id, windowId);
      return null;
    }
    // meaningless when the tab is alone in the target group already
    if ((placement.cur.panels ?? []).filter((p: string) => p !== placement.key).length === 0) return null;
  }
  if (placement.cur) placement.l = withPanelRemoved(placement.l, placement.key);
  return placement;
}

export function moveTabToSplit(id: string, windowId: WindowId, groupId: number, side: "left" | "right" | "top" | "bottom") {
  const placement = tabMovePlacement(id, windowId, groupId, "split");
  if (!placement) return;
  const axis = side === "left" || side === "right" ? "horizontal" : "vertical";
  const after = side === "right" || side === "bottom";
  const next = withGroupSplitBeside(placement.l, groupId, placement.key, axis, after);
  batch(() => {
    if (!next || !claimTabInWindow(id, windowId)) return;
    activateTabAfterLayoutChange(placement.win, id, next);
  });
}

// split the viewport showing `tabId`: a fresh empty tab opens in a new group beside it.
// returns the new tab id, or null when the source group is missing.
export function splitViewportWithNewTab(tabId: string, axis: "horizontal" | "vertical"): string | null {
  return batch(() => {
    const windowId = ownerOrFallbackWindowId(tabId);
    const win = operationWindow(windowId);
    const l = win?.layout();
    if (!win || !l) return null;
    const grp = findGroupOfPanel(centerOf(l), panelKey(tabId));
    if (!grp) return null;
    const id = createTab("", { activate: false, incognito: isIncognitoTab(tabs()[tabId]) }, windowId);
    const next = withGroupSplitBeside(l, grp.id, panelKey(id), axis);
    if (!next || !claimTabInWindow(id, windowId)) return null;
    activateTabAfterLayoutChange(win, id, next);
    return id;
  });
}

// move a tab into the given group (from another group, or wake+place when sleeping/unplaced), and activate it there.
export function moveTabToGroup(id: string, windowId: WindowId, groupId: number) {
  const placement = tabMovePlacement(id, windowId, groupId, "activate");
  if (!placement) return;
  batch(() => {
    if (!claimTabInWindow(id, windowId)) return;
    activateTabAfterLayoutChange(placement.win, id, withPanelInserted(placement.l, groupId, placement.key), groupId);
  });
}

function activatePlacedTabInWindow(id: string, win: BrowserWindowModel, groupId: number, key: string): boolean {
  const l = win.layout();
  if (!l) return false;
  return batch(() => {
    if (!claimTabInWindow(id, win.id)) return false;
    const copy: DockAreaLayout = JSON.parse(JSON.stringify(l));
    walkNodes(copy.center, (n) => {
      if (n.type === "tabs" && n.id === groupId) {
        const idx = (n.panels ?? []).indexOf(key);
        if (idx >= 0) n.activeIndex = idx;
      }
    });
    win.layout.set(copy);
    win.focusedGroupId.set(groupId);
    touchTabMru(id);
    updateTab(id, { lastActiveAt: Date.now() });
    return true;
  });
}

// clicking a tab in the vertical list: focus-follows-tab within ownership rules
export function activateTab(id: string, windowId: WindowId) {
  const t = tabs()[id];
  const win = operationWindow(windowId);
  if (!t || !win) return;
  const key = panelKey(id);
  const owner = ownerOfTab(id);
  const ownerWindow = windowOfTabOrNull(id);
  if (owner && ownerWindow && owner !== windowId) {
    batch(() => {
      if (t.kind !== "favorite" && ownerWindow.activeSpaceId() !== t.spaceId) switchSpace(owner, t.spaceId);
      const ownerLayout = ownerWindow.layout();
      const ownerGroup = ownerLayout ? findGroupOfPanel(centerOf(ownerLayout), key) : null;
      if (ownerGroup) activatePlacedTabInWindow(id, ownerWindow, ownerGroup.id as number, key);
    });
    focusOwningWindow(id);
    return;
  }
  batch(() => {
    if (owner && !ownerWindow) releaseTabOwnership(id, owner);
    if (t.sleeping) {
      wakeTab(id, windowId);
      return;
    }
    const l = win.layout();
    if (!l) return;
    const grp = findGroupOfPanel(centerOf(l), key);
    if (grp) {
      activatePlacedTabInWindow(id, win, grp.id as number, key);
    } else {
      // awake but not placed (edge case): place into target group
      openTabInGroup(id, windowId, targetGroupId(windowId));
    }
  });
}

// open urls as new tabs inserted right below `afterId`'s position in the list order
// (or at the end when afterId is null). urls must already be validated. returns the last id.
export function createTabsBelow(urls: string[], afterId: string | null, windowId: WindowId): string | null {
  if (!urls.length) return null;
  const win = operationWindow(windowId);
  if (!win) return null;
  const at = afterId ? tabs()[afterId] : null;
  let order = at ? at.order : 0;
  if (!at) {
    for (const t of Object.values(tabs())) order = Math.max(order, t.order);
  }
  const step = 0.001; // fractional insertion keeps every other order untouched
  let last: string | null = null;
  batch(() => {
    urls.forEach((u, i) => {
      const id = newId();
      const ent: TabEntity = {
        id, url: u, title: "", kind: "normal", spaceId: win.activeSpaceId(),
        sleeping: false, scrollY: 0, lastActiveAt: Date.now(),
        order: at ? order + step * (i + 1) : order + 1 + i,
        favicon: "",
        incognito: isIncognitoTab(at),
        ...birthZoomPatch(u, isIncognitoTab(at)),
      };
      tabs.set({ ...tabs(), [id]: ent });
      recordVisit(id, u, "", ent.spaceId);
      last = id;
    });
    if (last) openTabInGroup(last, windowId, targetGroupId(windowId));
    scheduleSave();
  });
  return last;
}

// duplicate: a normal copy of the same page, listed right after the source
// and opened in the focused viewport
export function duplicateTab(id: string): string | null {
  const t = tabs()[id];
  if (!t) return null;
  return batch(() => {
    const windowId = ownerOrFallbackWindowId(id);
    const successor = Object.values(tabs())
      .filter((x) => x.kind === "normal" && x.spaceId === t.spaceId && x.order > t.order)
      .sort((a, b) => a.order - b.order)[0];
    const nid = newId();
    const ent: TabEntity = {
      id: nid, url: t.url, title: t.title, kind: "normal", spaceId: t.spaceId,
      sleeping: false, scrollY: 0, lastActiveAt: Date.now(),
      order: successor ? (t.order + successor.order) / 2 : t.order + 0.001,
      favicon: t.favicon,
      incognito: isIncognitoTab(t),
      ...birthZoomPatch(t.url, isIncognitoTab(t)),
    };
    tabs.set({ ...tabs(), [nid]: ent });
    recordVisit(nid, t.url, t.title, t.spaceId);
    openTabInGroup(nid, windowId, targetGroupId(windowId));
    scheduleSave();
    return nid;
  });
}

// lines of a clipboard text that are web urls; anything else is rejected
export function urlsOfClipboardText(text: string): string[] {
  return text.split(/\r?\n/).map((s) => s.trim()).filter((s) => /^https?:\/\/\S+$/.test(s));
}

// ---------- spaces ----------

function arrangementTemplateGroups(nextKeys: Set<string>, arrangement: string[][] | null): { groups: TabsTree[]; placed: Set<string> } {
  const placed = new Set<string>();
  const groups: TabsTree[] = [];
  if (!arrangement) return { groups, placed };
  for (const groupKeys of arrangement) {
    const keys = groupKeys.filter((k) => nextKeys.has(k) && !placed.has(k));
    if (!keys.length) continue;
    keys.forEach((k) => placed.add(k));
    groups.push({ type: "tabs", id: newNodeId(), panels: keys, activeIndex: 0 });
  }
  return { groups, placed };
}

function appendRestToFirstGroup(groups: TabsTree[], rest: string[]) {
  if (!rest.length) return;
  if (groups.length) groups[0].panels.push(...rest);
  else groups.push({ type: "tabs", id: newNodeId(), panels: rest, activeIndex: 0 });
}

function toolPanelStrays(l: DockAreaLayout): string[] {
  const strays: string[] = [];
  walkNodes(centerOf(l), (n) => {
    if (n.type !== "tabs") return;
    for (const k of n.panels ?? []) {
      if (TOOL_PANELS.has(k)) strays.push(k);
    }
  });
  return strays;
}

function awakeKeysOfSpaceForWindow(spaceId: string, windowId: WindowId): Set<string> {
  const out = new Set<string>();
  for (const key of awakeKeysOfSpace(spaceId)) {
    const tabId = tabIdOf(key);
    if (tabId && canHostTabInWindow(tabId, windowId)) out.add(key);
  }
  return out;
}

function sanitizeAndClaimLayoutForWindow(copy: DockAreaLayout, windowId: WindowId): DockAreaLayout {
  const sanitized = sanitizeLayoutForWindow(copy, windowId) ?? copy;
  claimKeysInWindow(browserPanelKeysInLayout(sanitized), windowId);
  return sanitized;
}

// center tree for a space becoming visible: its saved arrangement first,
// unplaced awake tabs of the space in the first group, then parking groups
// for this window's other awake tabs and any tool panels dragged into the center
function rebuiltCenterForSpace(l: DockAreaLayout, nextId: string, arrangement: string[][] | null, windowId: WindowId): Tree {
  const nextKeys = awakeKeysOfSpaceForWindow(nextId, windowId);
  const ownedAwake = new Set<string>();
  for (const t of Object.values(tabs())) {
    if (!t.sleeping && ownerOfTab(t.id) === windowId) ownedAwake.add(panelKey(t.id));
  }

  const { groups, placed } = arrangementTemplateGroups(nextKeys, arrangement);
  // incoming tabs not in template go into first group (or new one)
  const rest = [...nextKeys].filter((k) => !placed.has(k));
  appendRestToFirstGroup(groups, rest);
  // parking: everything this window owns but did not place — invisible panels keep webviews alive
  const parked = [...ownedAwake].filter((k) => !placed.has(k) && !rest.includes(k));
  if (parked.length) groups.push({ type: "tabs", id: newNodeId(), panels: parked, activeIndex: 0 });
  // tool panels the user dragged into the center must survive the rebuild
  const strays = toolPanelStrays(l);
  if (strays.length) groups.push({ type: "tabs", id: newNodeId(), panels: strays, activeIndex: 0 });
  // ensure at least one group exists so center never vanishes
  if (!groups.length) groups.push({ type: "tabs", id: newNodeId(), panels: [], activeIndex: 0 });
  return { type: "split", id: newNodeId(), axis: "horizontal", children: groups, sizes: groups.map(() => null) };
}

function firstTabsNode(node: Tree): TabsTree | null {
  let found: TabsTree | null = null;
  walkNodes(node, (n) => {
    if (!found && isTabsTree(n)) found = n;
  });
  return found;
}

function activatePanelInTree(node: Tree, key: string): boolean {
  let found = false;
  walkNodes(node, (n) => {
    if (n.type !== "tabs") return;
    const index = (n.panels ?? []).indexOf(key);
    if (index >= 0) {
      n.activeIndex = index;
      found = true;
    }
  });
  return found;
}

function newToolGroup(key: string): Tree {
  return { type: "tabs", id: newNodeId(), panels: [key], activeIndex: 0 };
}

function openDockIfToolPanel(copy: DockAreaLayout, edge: "left" | "right" | "bottom", key: string): boolean {
  const dock = copy[edge];
  if (!dock?.layout || !activatePanelInTree(dock.layout, key)) return false;
  dock.open = true;
  if (edge === "bottom") dock.size = Math.max(typeof dock.size === "number" ? dock.size : 0, 220);
  return true;
}

function activateToolPanelInDocks(copy: DockAreaLayout, key: string): boolean {
  let found = false;
  for (const edge of ["left", "right", "bottom"] as const) {
    if (openDockIfToolPanel(copy, edge, key)) found = true;
  }
  return found;
}

function appendToToolGroup(group: TabsTree, key: string) {
  group.panels = (group.panels ?? []).filter((panel: string) => panel !== key);
  group.panels.push(key);
  group.activeIndex = group.panels.length - 1;
}

function openBottomToolDock(copy: DockAreaLayout, key: string) {
  const bottom = (copy.bottom ??= { layout: newToolGroup(key), size: 220, open: true });
  if (!bottom.layout) bottom.layout = newToolGroup(key);
  const group = firstTabsNode(bottom.layout);
  if (!group) bottom.layout = newToolGroup(key);
  else appendToToolGroup(group, key);
  bottom.open = true;
  bottom.size = Math.max(typeof bottom.size === "number" ? bottom.size : 0, 220);
}

// Open and activate a persistent tool panel even when the user's saved layout
// predates it. Existing placements win; a missing panel is appended to the
// bottom dock, which is opened wide enough to be useful for list rows.
export function showToolPanel(windowId: WindowId, key: string): boolean {
  if (!TOOL_PANELS.has(key)) return false;
  const win = operationWindow(windowId);
  const l = win?.layout();
  if (!win || !l) return false;
  const copy: DockAreaLayout = JSON.parse(JSON.stringify(l));
  let found = activatePanelInTree(copy.center, key);
  if (activateToolPanelInDocks(copy, key)) found = true;
  if (!found) openBottomToolDock(copy, key);
  win.layout.set(copy);
  scheduleSave();
  return true;
}

export function switchSpace(windowId: WindowId, nextId: string) {
  const win = operationWindow(windowId);
  if (!win) return;
  const cur = win.activeSpaceId();
  if (cur === nextId) return;
  const l = win.layout();
  if (!l) {
    win.activeSpaceId.set(nextId);
    return;
  }
  batch(() => {
    claimHostedUnownedTabs(win);
    // 1. save current arrangement (visible browser groups of current space incl. favorites)
    const curKeys = awakeKeysOfSpaceForWindow(cur, windowId);
    const arr = extractArrangement(l, curKeys);
    const arrangements = { ...win.arrangementsBySpace() };
    if (arr.length) arrangements[cur] = arr;

    // 2. build new center: this window's incoming arrangement + ownership-filtered parking
    const center = rebuiltCenterForSpace(l, nextId, arrangements[nextId] ?? null, windowId);

    const copy: DockAreaLayout = JSON.parse(JSON.stringify(l));
    copy.center = center;
    const nextLayout = sanitizeAndClaimLayoutForWindow(copy, windowId);
    win.arrangementsBySpace.set(arrangements);
    win.layout.set(nextLayout);
    win.activeSpaceId.set(nextId);
    win.focusedGroupId.set(null);
    scheduleSave();
  });
}

export function createSpace(name: string, icon: string) {
  const sp: Space = { id: newId(), name, icon };
  spaces.set([...spaces(), sp]);
  scheduleSave();
  return sp.id;
}

function patchSpace(spaceId: string, patch: Partial<Pick<Space, "name" | "icon">>) {
  spaces.set(spaces().map((s) => (s.id === spaceId ? { ...s, ...patch } : s)));
  scheduleSave();
}

function patchSpaceIfTrimmed(spaceId: string, key: "name" | "icon", value: string) {
  const trimmed = value.trim();
  if (trimmed) patchSpace(spaceId, { [key]: trimmed });
}

export function renameSpace(spaceId: string, name: string) {
  patchSpaceIfTrimmed(spaceId, "name", name);
}

export function setSpaceIcon(spaceId: string, icon: string) {
  patchSpaceIfTrimmed(spaceId, "icon", icon);
}

function deleteTargetOf(sps: Space[], index: number): { remaining: Space[]; target: Space } {
  const remaining = sps.filter((s) => s.id !== sps[index]?.id);
  const existing = remaining[index] ?? remaining[index - 1];
  if (existing) return { remaining, target: existing };
  const target: Space = { id: newId(), name: "Main", icon: "🏠" };
  return { remaining: [...remaining, target], target };
}

function tabsMovedToSpace(spaceId: string, targetId: string): { nextTabs: Record<string, TabEntity>; movedAwake: boolean } {
  let movedAwake = false;
  const nextTabs: Record<string, TabEntity> = {};
  for (const [id, t] of Object.entries(tabs())) {
    if (t.kind !== "favorite" && t.spaceId === spaceId) {
      nextTabs[id] = { ...t, spaceId: targetId };
      if (!t.sleeping) movedAwake = true;
    } else {
      nextTabs[id] = t;
    }
  }
  return { nextTabs, movedAwake };
}

function arrangementAfterSpaceDelete(
  cur: string,
  nextActiveId: string,
  activeArrangement: string[][] | null,
  arrangements: Record<string, string[][]>,
): string[][] | null {
  if (nextActiveId !== cur) return arrangements[nextActiveId] ?? null;
  return activeArrangement?.length ? activeArrangement : arrangements[nextActiveId] ?? null;
}

function rebuildAfterSpaceDelete(
  win: BrowserWindowModel,
  l: DockAreaLayout | null,
  cur: string,
  nextActiveId: string,
  targetId: string,
  movedAwake: boolean,
  activeArrangement: string[][] | null,
  arrangements: Record<string, string[][]>,
) {
  const shouldRebuild = nextActiveId !== cur || (movedAwake && targetId === nextActiveId);
  if (!l || !shouldRebuild) return;
  const arrangement = arrangementAfterSpaceDelete(cur, nextActiveId, activeArrangement, arrangements);
  const copy: DockAreaLayout = JSON.parse(JSON.stringify(l));
  copy.center = rebuiltCenterForSpace(l, nextActiveId, arrangement, win.id);
  win.layout.set(sanitizeAndClaimLayoutForWindow(copy, win.id));
  win.focusedGroupId.set(null);
}

// delete a space without closing its tabs: normal and pinned tabs keep their
// order values and move into the next remaining space (the previous one when
// there is no next, a fresh Main space when none remains); favorites are global
export function deleteSpace(spaceId: string): boolean {
  const win = operationWindow("main");
  const sps = spaces();
  const index = sps.findIndex((s) => s.id === spaceId);
  if (!win || index < 0) return false;
  const cur = win.activeSpaceId();
  const { remaining, target } = deleteTargetOf(sps, index);
  const nextActiveId = remaining.some((s) => s.id === cur) ? cur : target.id;
  batch(() => {
    claimHostedUnownedTabs(win);
    const arrangements = { ...win.arrangementsBySpace() };
    delete arrangements[spaceId];
    const l = win.layout();
    const activeArrangement = l && nextActiveId === cur ? extractArrangement(l, awakeKeysOfSpaceForWindow(cur, win.id)) : null;
    const { nextTabs, movedAwake } = tabsMovedToSpace(spaceId, target.id);
    tabs.set(nextTabs);
    spaces.set(remaining);
    win.activeSpaceId.set(nextActiveId);
    win.arrangementsBySpace.set(arrangements);
    rebuildAfterSpaceDelete(win, l, cur, nextActiveId, target.id, movedAwake, activeArrangement, arrangements);
    scheduleSave();
  });
  return true;
}

// reorder spaces within their row: the array order is the display order, and
// insertIndex counts only the stationary spaces (as the drag hit-test does)
export function reorderSpaces(spaceId: string, insertIndex: number) {
  const mover = spaces().find((s) => s.id === spaceId);
  if (!mover) return;
  const stationary = spaces().filter((s) => s.id !== spaceId);
  const idx = Math.max(0, Math.min(insertIndex, stationary.length));
  spaces.set([...stationary.slice(0, idx), mover, ...stationary.slice(idx)]);
  scheduleSave();
}

// ---------- favorites ----------

// turn a live tab into a favorite: it leaves its viewport and goes to sleep
// in the favorites panel. a favorite of the same url already existing swallows it.
// conversion removes the live webview exactly like sleep does, so a favorite
// that survives conversion earns the same best-effort refresh capture first.
// the duplicate path swallows the entity entirely instead, where a capture
// could only race its own deletion.
function captureBeforeFavoriteTeardown(dup: TabEntity | undefined, id: string) {
  const surviving = !dup;
  if (surviving) captureThumbnailNow(id);
  // Favorite conversion removes the live webview into the same sleep state a
  // surviving favorite later wakes from. A duplicate swallow is entity death
  // instead, so it closes without retaining restorable state.
  signalBrowserClose(id, surviving && !isIncognitoTab(tabs()[id]));
}

export function convertToFavorite(id: string) {
  const t = tabs()[id];
  if (!t || t.kind !== "normal") return;
  const dup = Object.values(tabs()).find((x) => x.kind === "favorite" && x.url === t.url);
  captureBeforeFavoriteTeardown(dup, id);
  batch(() => {
    detachTabFromWindows(id);
    if (dup) {
      deleteTabEntity(id);
    } else {
      updateTab(id, { kind: "favorite", sleeping: true });
    }
    scheduleSave();
  });
}

export function addFavorite(url: string, title: string) {
  // dedupe by url
  for (const t of Object.values(tabs())) {
    if (t.kind === "favorite" && t.url === url) return t.id;
  }
  const id = newId();
  const ent: TabEntity = {
    id, url, title, kind: "favorite", spaceId: fallbackActiveSpaceId(), sleeping: true, scrollY: 0, lastActiveAt: 0, order: newOrder(), favicon: "",
    ...birthZoomPatch(url, false),
  };
  tabs.set({ ...tabs(), [id]: ent });
  scheduleSave();
  return id;
}

export function removeFavorite(id: string) {
  const t = tabs()[id];
  if (!t || t.kind !== "favorite") return;
  batch(() => {
    detachTabFromWindows(id);
    deleteTabEntity(id);
    scheduleSave();
  });
}

// ---------- auto sleep ----------

const AUTO_SLEEP_MS = 30 * 60 * 1000;

// the normal tabs a sleep pass would take right now: awake, idle past the
// threshold, no download in flight, no playing media, no camera/microphone
// capture, and not the panel actually on screen in any window — a group's
// active panel counts only while it is visible in that window's active space
// (a parked group's index panel is not showing)
type ActivePanelScan = {
  activeIds: Set<string>;
  sawLayout: boolean;
};

function panelsOfGroup(group: TabsTree): string[] {
  return group.panels ?? [];
}

function activeIndexOf(group: TabsTree, panelCount: number): number {
  return Math.min(group.activeIndex ?? 0, panelCount - 1);
}

function activePanelKeyOfGroup(group: TabsTree): string | null {
  const keys = panelsOfGroup(group);
  return keys[activeIndexOf(group, keys.length)] ?? null;
}

function visibleActiveTabIdOfGroup(group: TabsTree, win: BrowserWindowModel): string | null {
  const key = activePanelKeyOfGroup(group);
  if (!key) return null;
  if (!panelVisibleInWindow(key, win)) return null;
  return tabIdOf(key);
}

function visibleActiveTabIdsInWindow(win: BrowserWindowModel): string[] | null {
  const l = win.layout();
  if (!l) return null;
  return allGroupsInCenter(l)
    .map((group) => visibleActiveTabIdOfGroup(group, win))
    .filter((id): id is string => id !== null);
}

function scanVisibleActivePanels(): ActivePanelScan {
  const activeIds = new Set<string>();
  let sawLayout = false;
  for (const win of operationWindows()) {
    const ids = visibleActiveTabIdsInWindow(win);
    if (!ids) continue;
    sawLayout = true;
    ids.forEach((id) => activeIds.add(id));
  }
  return { activeIds, sawLayout };
}

export function autoSleepDue(now: number = Date.now()): string[] {
  const scan = scanVisibleActivePanels();
  if (!scan.sawLayout) return [];
  return autoSleepDueIds(Object.values(tabs()), scan.activeIds, downloadingTabs(), mediaPlayingTabs(), mediaCaptureTabs(), now, AUTO_SLEEP_MS);
}

export function startAutoSleep() {
  const loop = () => {
    for (const id of autoSleepDue()) sleepTab(id);
    setTimeout(loop, 60_000);
  };
  setTimeout(loop, 60_000);
}
