import { batch, signal, type Signal } from "nsh";
import type { DockAreaLayout } from "nsh/base";
import { Window, focusedWindow, type WindowRef } from "nsh/desktop";
import {
  forgetTabMru, isIncognitoTab, sleepingTabIdsOf, tabIdOf, tabLoadErrors, tabs, tabOwners,
  type TabEntity, type TabLoadError,
} from "./state";
import { walkNodes, type TabsNode, type Tree } from "./tree";
import { clearTabMedia } from "./media";
import { signalBrowserClose, webRefs } from "./webrefs";

export { tabOwners } from "./state";

export type WindowId = string;

export interface BrowserWindowModel {
  id: WindowId;
  ref: WindowRef | null;
  layout: Signal<DockAreaLayout | null>;
  activeSpaceId: Signal<string>;
  arrangementsBySpace: Signal<Record<string, string[][]>>;
  focusedGroupId: Signal<number | null>;
  selectedTabIds: Signal<Set<string>>;
  selectionAnchor: Signal<string | null>;
  commandPaletteOpen: Signal<boolean>;
  commandPaletteQuery: Signal<string>;
  commandPalettePrivate: Signal<boolean>;
  commandPaletteHighlight: Signal<string | null>;
  closing?: boolean;
}

export function createBrowserWindowModel(id: WindowId): BrowserWindowModel {
  return {
    id,
    ref: null,
    layout: signal(null),
    activeSpaceId: signal(""),
    arrangementsBySpace: signal({}),
    focusedGroupId: signal(null),
    selectedTabIds: signal(new Set<string>()),
    selectionAnchor: signal(null),
    commandPaletteOpen: signal(false),
    commandPaletteQuery: signal(""),
    commandPalettePrivate: signal(false),
    commandPaletteHighlight: signal(null),
  };
}

export const windowModels = signal<Record<WindowId, BrowserWindowModel>>({});
export const windowOrder = signal<WindowId[]>([]);
export const lastFocusedBrowserWindowId = signal<WindowId>("main");
const incognitoWindowResidence = new Map<string, WindowId>();

export function forgetIncognitoWindowResidence(tabId: string) {
  incognitoWindowResidence.delete(tabId);
}

let mainBrowserWindowSuppressedState = false;

export function mainBrowserWindowSuppressed(): boolean {
  return mainBrowserWindowSuppressedState;
}

export function registerBrowserWindow(model: BrowserWindowModel): BrowserWindowModel {
  const existing = windowModels()[model.id];
  if (existing) {
    if (existing !== model) console.warn(`mybro: browser window '${model.id}' is already registered`);
    return existing;
  }
  batch(() => {
    windowModels.set({ ...windowModels(), [model.id]: model });
    if (!windowOrder().includes(model.id)) windowOrder.set([...windowOrder(), model.id]);
  });
  if (model.id === "main") mainBrowserWindowSuppressedState = false;
  return model;
}

export function unregisterBrowserWindow(windowId: WindowId): BrowserWindowModel | null {
  const existing = windowModels()[windowId];
  if (!existing) return null;
  if (windowId === "main") mainBrowserWindowSuppressedState = true;
  const nextModels = { ...windowModels() };
  delete nextModels[windowId];
  batch(() => {
    windowModels.set(nextModels);
    windowOrder.set(windowOrder().filter((id) => id !== windowId));
    if (lastFocusedBrowserWindowId() === windowId) {
      lastFocusedBrowserWindowId.set(windowOrder()[windowOrder().length - 1] ?? "main");
    }
  });
  return existing;
}

export function setBrowserWindowRef(windowId: WindowId, ref: WindowRef | null) {
  const model = windowModels()[windowId];
  if (model) model.ref = ref;
}

// implicit main creation is mostly a test convenience: arrangements start empty;
// callers seed the window model's canonical arrangementsBySpace signal directly.
export function ensureMainBrowserWindow(): BrowserWindowModel {
  const existing = windowModels().main;
  if (existing) return existing;
  return registerBrowserWindow(createBrowserWindowModel("main"));
}

export function noteBrowserWindowFocused(windowId: WindowId) {
  if (windowModels()[windowId]) lastFocusedBrowserWindowId.set(windowId);
}

export function resolveTargetWindowId(
  focusedWindowId: WindowId | null,
  models: Readonly<Record<WindowId, unknown>> = windowModels(),
  lastFocused: WindowId = lastFocusedBrowserWindowId(),
): WindowId {
  if (focusedWindowId && models[focusedWindowId]) return focusedWindowId;
  return lastFocused in models ? lastFocused : "main";
}

export function targetWindowId(): WindowId {
  const focused = focusedWindow();
  return resolveTargetWindowId(focused?.id ?? null);
}

export function focusedBrowserWindowId(): WindowId | null {
  const focused = focusedWindow();
  return focused && windowModels()[focused.id] ? focused.id : null;
}

export function closeTabMenuShortcut(focusedBrowserId: WindowId | null): "mod+w" | null {
  return focusedBrowserId ? "mod+w" : null;
}

export function suppressImplicitMainBrowserWindow() {
  mainBrowserWindowSuppressedState = true;
}

export function resetWindowRegistryForTests() {
  batch(() => {
    windowModels.set({});
    windowOrder.set([]);
    tabOwners.set({});
    lastFocusedBrowserWindowId.set("main");
  });
  mainBrowserWindowSuppressedState = false;
  incognitoWindowResidence.clear();
}

function eachLayoutNode(current: DockAreaLayout | null, fn: (node: Tree) => void) {
  if (!current) return;
  walkNodes(current.center, fn);
  for (const edge of ["left", "right", "bottom"] as const) walkNodes(current[edge]?.layout, fn);
}

export function browserPanelKeysInLayout(current: DockAreaLayout | null): string[] {
  const keys: string[] = [];
  eachLayoutNode(current, (node) => {
    if (node.type !== "tabs") return;
    for (const key of node.panels ?? []) if (tabIdOf(key)) keys.push(key);
  });
  return keys;
}

export interface BrowserWindowLayoutSource {
  id: WindowId;
  layout: DockAreaLayout | null;
}

export interface BrowserPanelPlacement {
  windowId: WindowId;
  occurrence: number;
}

export function browserPanelPlacements(windows: readonly BrowserWindowLayoutSource[]): Map<string, BrowserPanelPlacement[]> {
  const out = new Map<string, BrowserPanelPlacement[]>();
  for (const window of windows) {
    const counts = new Map<string, number>();
    for (const key of browserPanelKeysInLayout(window.layout)) {
      const occurrence = counts.get(key) ?? 0;
      counts.set(key, occurrence + 1);
      const placements = out.get(key) ?? [];
      placements.push({ windowId: window.id, occurrence });
      out.set(key, placements);
    }
  }
  return out;
}

export function duplicateBrowserPanels(windows: readonly BrowserWindowLayoutSource[]): Map<string, BrowserPanelPlacement[]> {
  const duplicates = new Map<string, BrowserPanelPlacement[]>();
  for (const [key, placements] of browserPanelPlacements(windows)) {
    if (placements.length > 1) duplicates.set(key, placements);
  }
  return duplicates;
}

function clampActiveIndex(node: TabsNode) {
  node.activeIndex = Math.max(0, Math.min((node.panels ?? []).length - 1, node.activeIndex ?? 0));
}

function keepPanelOccurrence(panel: string, key: string, keepFirst: boolean, state: { kept: boolean }): boolean {
  if (panel !== key) return true;
  if (!keepFirst || state.kept) return false;
  state.kept = true;
  return true;
}

function withBrowserPanelRemovedFully(current: DockAreaLayout | null, key: string, opts: { keepFirst?: boolean } = {}): DockAreaLayout | null {
  if (!current) return current;
  const copy: DockAreaLayout = JSON.parse(JSON.stringify(current));
  const state = { kept: false };
  eachLayoutNode(copy, (node) => {
    if (node.type !== "tabs" || !Array.isArray(node.panels)) return;
    node.panels = node.panels.filter((panel: string) => keepPanelOccurrence(panel, key, opts.keepFirst === true, state));
    clampActiveIndex(node);
  });
  return copy;
}

function repeatedKeys(keys: string[]): string[] {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) repeated.add(key);
    seen.add(key);
  }
  return [...repeated];
}

function dedupeBrowserPanelsInLayout(current: DockAreaLayout | null): DockAreaLayout | null {
  let next = current;
  for (const key of repeatedKeys(browserPanelKeysInLayout(current))) {
    next = withBrowserPanelRemovedFully(next, key, { keepFirst: true });
  }
  return next;
}

export function sanitizeLayoutForWindow(
  current: DockAreaLayout | null,
  windowId: WindowId,
  owners: Readonly<Record<string, WindowId>> = tabOwners(),
  validTabIds: ReadonlySet<string> = new Set(Object.keys(tabs())),
): DockAreaLayout | null {
  let next = current;
  for (const key of new Set(browserPanelKeysInLayout(current))) {
    const tabId = tabIdOf(key);
    const owner = tabId ? owners[tabId] : null;
    if (!tabId || !validTabIds.has(tabId) || (owner != null && owner !== windowId)) {
      next = withBrowserPanelRemovedFully(next, key);
    }
  }
  return dedupeBrowserPanelsInLayout(next);
}

export interface OwnershipNormalizationInput {
  windows: readonly BrowserWindowLayoutSource[];
  owners: Readonly<Record<string, WindowId>>;
  tabIds: ReadonlySet<string>;
  sleepingTabIds?: ReadonlySet<string>;
}

export interface OwnershipNormalization {
  owners: Record<string, WindowId>;
  layouts: Record<WindowId, DockAreaLayout | null>;
  staleOwnerTabIds: string[];
  stalePanelKeys: string[];
  duplicatePanelKeys: string[];
  conflictPanelKeys: string[];
  changed: boolean;
}

function sameStringRecord(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean {
  const aKeys = Object.keys(a);
  return aKeys.length === Object.keys(b).length && aKeys.every((key) => a[key] === b[key]);
}

function layoutRecord(windows: readonly BrowserWindowLayoutSource[]): Record<WindowId, DockAreaLayout | null> {
  return Object.fromEntries(windows.map((window) => [window.id, window.layout]));
}

function currentSources(windows: readonly BrowserWindowLayoutSource[], layouts: Record<WindowId, DockAreaLayout | null>): BrowserWindowLayoutSource[] {
  return windows.map((window) => ({ id: window.id, layout: layouts[window.id] ?? null }));
}

function staleOwnerEntries(input: OwnershipNormalizationInput, windowIds: ReadonlySet<string>): string[] {
  return Object.entries(input.owners)
    .filter(([tabId, windowId]) => !input.tabIds.has(tabId) || !windowIds.has(windowId) || input.sleepingTabIds?.has(tabId) === true)
    .map(([tabId]) => tabId);
}

function invalidPanelKeysInLayout(current: DockAreaLayout | null, input: OwnershipNormalizationInput): string[] {
  return [...new Set(browserPanelKeysInLayout(current))].filter((key) => {
    const tabId = tabIdOf(key);
    return !tabId || !input.tabIds.has(tabId) || input.sleepingTabIds?.has(tabId) === true;
  });
}

function removeInvalidPanels(input: OwnershipNormalizationInput, layouts: Record<WindowId, DockAreaLayout | null>): string[] {
  const removed = new Set<string>();
  for (const source of input.windows) {
    for (const key of invalidPanelKeysInLayout(layouts[source.id] ?? null, input)) {
      layouts[source.id] = withBrowserPanelRemovedFully(layouts[source.id] ?? null, key);
      removed.add(key);
    }
  }
  return [...removed];
}

function duplicateWinner(key: string, placements: BrowserPanelPlacement[], owners: Readonly<Record<string, WindowId>>): WindowId {
  const tabId = tabIdOf(key);
  const owner = tabId ? owners[tabId] : null;
  if (owner && placements.some((placement) => placement.windowId === owner)) return owner;
  return placements[0].windowId;
}

function retainKeyOnlyInWinner(
  input: OwnershipNormalizationInput,
  layouts: Record<WindowId, DockAreaLayout | null>,
  key: string,
  winner: WindowId,
) {
  for (const source of input.windows) {
    const current = layouts[source.id] ?? null;
    if (!browserPanelKeysInLayout(current).includes(key)) continue;
    layouts[source.id] = withBrowserPanelRemovedFully(current, key, { keepFirst: source.id === winner });
  }
}

function normalizeDuplicatePanels(input: OwnershipNormalizationInput, layouts: Record<WindowId, DockAreaLayout | null>, owners: Record<string, WindowId>): string[] {
  const duplicates = [...duplicateBrowserPanels(currentSources(input.windows, layouts)).keys()];
  for (const key of duplicates) {
    const placements = browserPanelPlacements(currentSources(input.windows, layouts)).get(key);
    if (!placements?.length) continue;
    const winner = duplicateWinner(key, placements, owners);
    retainKeyOnlyInWinner(input, layouts, key, winner);
    const tabId = tabIdOf(key);
    if (tabId) owners[tabId] = winner;
  }
  return duplicates;
}

function normalizeHostOwnership(input: OwnershipNormalizationInput, layouts: Record<WindowId, DockAreaLayout | null>, owners: Record<string, WindowId>): string[] {
  const conflicts: string[] = [];
  for (const [key, placements] of browserPanelPlacements(currentSources(input.windows, layouts))) {
    const tabId = tabIdOf(key);
    const host = placements[0]?.windowId;
    if (!tabId || !host || owners[tabId] === host) continue;
    if (!owners[tabId]) {
      owners[tabId] = host;
      continue;
    }
    layouts[host] = withBrowserPanelRemovedFully(layouts[host] ?? null, key);
    conflicts.push(key);
  }
  return conflicts;
}

export function normalizeOwnershipState(input: OwnershipNormalizationInput): OwnershipNormalization {
  const owners = { ...input.owners };
  const layouts = layoutRecord(input.windows);
  const windowIds = new Set(input.windows.map((window) => window.id));
  const staleOwners = staleOwnerEntries(input, windowIds);
  for (const tabId of staleOwners) delete owners[tabId];
  const stalePanelKeys = removeInvalidPanels(input, layouts);
  const duplicatePanelKeys = normalizeDuplicatePanels(input, layouts, owners);
  const conflictPanelKeys = normalizeHostOwnership(input, layouts, owners);
  const layoutChanged = input.windows.some((window) => window.layout !== layouts[window.id]);
  const ownersChanged = !sameStringRecord(input.owners, owners);
  return {
    owners,
    layouts,
    staleOwnerTabIds: staleOwners,
    stalePanelKeys,
    duplicatePanelKeys,
    conflictPanelKeys,
    changed: layoutChanged || ownersChanged,
  };
}

export function orderedWindowModels(): BrowserWindowModel[] {
  const models = windowModels();
  const ordered = windowOrder().filter((id) => models[id]);
  const unordered = Object.keys(models).filter((id) => !ordered.includes(id)).sort();
  return [...ordered, ...unordered].map((id) => models[id]);
}

function liveOwnershipInput(): OwnershipNormalizationInput {
  const entities = tabs();
  return {
    windows: orderedWindowModels().map((model) => ({ id: model.id, layout: model.layout() })),
    owners: tabOwners(),
    tabIds: new Set(Object.keys(entities)),
    sleepingTabIds: sleepingTabIdsOf(entities),
  };
}

function logOwnershipNormalization(normalized: OwnershipNormalization) {
  if (normalized.duplicatePanelKeys.length) {
    console.warn("mybro: normalized duplicate browser panels", normalized.duplicatePanelKeys.join(", "));
  }
  if (normalized.conflictPanelKeys.length) {
    console.warn("mybro: normalized browser panel ownership conflicts", normalized.conflictPanelKeys.join(", "));
  }
}

export function reconcileTabOwners(): void {
  const input = liveOwnershipInput();
  const normalized = normalizeOwnershipState(input);
  batch(() => {
    if (!sameStringRecord(tabOwners(), normalized.owners)) tabOwners.set(normalized.owners);
    for (const model of orderedWindowModels()) {
      const nextLayout = normalized.layouts[model.id] ?? null;
      if (model.layout() !== nextLayout) model.layout.set(nextLayout);
    }
  });
  logOwnershipNormalization(normalized);
}

export function allLiveBrowserPanelKeys(): Map<string, WindowId> {
  const out = new Map<string, WindowId>();
  for (const model of orderedWindowModels()) {
    for (const key of browserPanelKeysInLayout(model.layout())) {
      if (!out.has(key)) out.set(key, model.id);
    }
  }
  return out;
}

export function ownerOfTab(tabId: string): WindowId | null {
  return tabOwners()[tabId] ?? null;
}

export function windowOfTabOrNull(tabId: string): BrowserWindowModel | null {
  const owner = ownerOfTab(tabId);
  return owner ? windowModels()[owner] ?? null : null;
}

export function isTabOwnedElsewhere(tabId: string, windowId: WindowId): boolean {
  const owner = windowOfTabOrNull(tabId);
  return owner != null && owner.id !== windowId;
}

export function claimTabInWindow(tabId: string, windowId: WindowId): boolean {
  const entity = tabs()[tabId];
  if (!entity || !windowModels()[windowId] || isTabOwnedElsewhere(tabId, windowId)) return false;
  if (ownerOfTab(tabId) !== windowId) tabOwners.set({ ...tabOwners(), [tabId]: windowId });
  if (isIncognitoTab(entity)) incognitoWindowResidence.set(tabId, windowId);
  return true;
}

export function releaseTabOwnership(tabId: string, expectedWindowId?: WindowId): boolean {
  const owner = ownerOfTab(tabId);
  if (!owner || (expectedWindowId != null && owner !== expectedWindowId)) return false;
  if (isIncognitoTab(tabs()[tabId])) incognitoWindowResidence.set(tabId, owner);
  const next = { ...tabOwners() };
  delete next[tabId];
  tabOwners.set(next);
  return true;
}

export interface ReleasedWindowTabs {
  released: string[];
  destroyed: string[];
}

type WindowReleaseState = {
  owners: Record<string, WindowId>;
  entities: Record<string, TabEntity>;
  errors: Record<string, TabLoadError>;
};

function teardownWindowCloseTab(tabId: string, state: WindowReleaseState) {
  delete state.owners[tabId];
  signalBrowserClose(tabId);
  webRefs.delete(tabId);
  clearTabMedia(tabId);
}

function destroyWindowCloseIncognito(tabId: string, state: WindowReleaseState, destroyed: string[]) {
  teardownWindowCloseTab(tabId, state);
  delete state.entities[tabId];
  delete state.errors[tabId];
  forgetTabMru(tabId);
  incognitoWindowResidence.delete(tabId);
  destroyed.push(tabId);
}

function releaseOwnedWindowTabs(windowId: WindowId, state: WindowReleaseState, released: string[], destroyed: string[]) {
  for (const [tabId, owner] of Object.entries(tabOwners())) {
    if (owner !== windowId) continue;
    const entity = state.entities[tabId];
    if (entity && isIncognitoTab(entity)) {
      destroyWindowCloseIncognito(tabId, state, destroyed);
      continue;
    }
    teardownWindowCloseTab(tabId, state);
    if (entity) released.push(tabId);
  }
}

function destroyResidentIncognitoTabs(windowId: WindowId, state: WindowReleaseState, destroyed: string[]) {
  for (const [tabId, entity] of Object.entries(tabs())) {
    if (!isIncognitoTab(entity) || incognitoWindowResidence.get(tabId) !== windowId) continue;
    if (!state.entities[tabId]) continue;
    destroyWindowCloseIncognito(tabId, state, destroyed);
  }
}

export function releaseTabsOfWindow(windowId: WindowId): ReleasedWindowTabs {
  const released: string[] = [];
  const destroyed: string[] = [];
  const state: WindowReleaseState = {
    owners: { ...tabOwners() },
    entities: { ...tabs() },
    errors: { ...tabLoadErrors() },
  };
  releaseOwnedWindowTabs(windowId, state, released, destroyed);
  destroyResidentIncognitoTabs(windowId, state, destroyed);
  batch(() => {
    tabOwners.set(state.owners);
    if (destroyed.length) {
      tabs.set(state.entities);
      tabLoadErrors.set(state.errors);
    }
  });
  return { released, destroyed };
}

export function focusOwningWindow(tabId: string): boolean {
  const owner = ownerOfTab(tabId);
  if (!owner || !windowModels()[owner]) return false;
  const target = Window.get(owner);
  if (!target) return false;
  target.focus();
  return true;
}
