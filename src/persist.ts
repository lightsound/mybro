// save/load of the whole app state, plus the first-run seed. depends only
// on the leaf state module; the operations in store.ts drive scheduleSave
// as they mutate.
import { Storage, batch } from "nsh";
import type { DockAreaLayout } from "nsh/base";
import {
  TabEntity, Space, ClosedTab, tabs, spaces, booted, closedStack,
  newId, newOrder, seedOrderSeq, ensureNodeIds, tabIdOf, tabOwners, CLOSED_TAB_CAP,
} from "./state";
import { walkNodes } from "./tree";
import {
  browserPanelKeysInLayout, createBrowserWindowModel, normalizeOwnershipState,
  orderedWindowModels, registerBrowserWindow, suppressImplicitMainBrowserWindow, unregisterBrowserWindow, windowModels,
  windowOrder,
} from "./windows";
import { loadHistory } from "./history";
import { loadDownloadRecords } from "./downloads";
import { searchEngine, searchEngineIdFrom, type SearchEngineId } from "./searchengine";
import { contentBlockingEnabled, contentBlockingEnabledFrom } from "./contentblocking";
import { loadSiteSettings } from "./sitesettings";
import { activateCachedContentBlockingRules } from "./contentblocking-update";
import { cleanupOrphanThumbnails } from "./thumbnails";

const SAVE_KEY_V4 = "mybro-state-v4";
export const SAVE_KEY_V5 = "mybro-state-v5";
const CLOSED_KEY = "mybro-closed-v1";

export interface PersistedV4Space {
  id: string;
  name: string;
  icon: string;
  arrangement: string[][] | null;
}

export interface PersistedV4 {
  tabs: Record<string, TabEntity>;
  spaces: PersistedV4Space[];
  activeSpaceId: string;
  layout: DockAreaLayout | null;
  searchEngine?: SearchEngineId;
  contentBlocking?: boolean;
}

export interface PersistedSpace {
  id: string;
  name: string;
  icon: string;
}

export interface PersistedWindow {
  id: string;
  activeSpaceId: string;
  layout: DockAreaLayout | null;
  arrangementsBySpace: Record<string, string[][]>;
}

export interface PersistedV5 {
  tabs: Record<string, TabEntity>;
  spaces: PersistedSpace[];
  windows: PersistedWindow[];
  tabOwners: Record<string, string>;
  searchEngine?: SearchEngineId;
  contentBlocking?: boolean;
}

function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function privateTabIdsOf(allTabs: Record<string, TabEntity>): Set<string> {
  const ids = new Set<string>();
  for (const [key, t] of Object.entries(allTabs)) {
    if (t?.incognito) {
      if (typeof t.id === "string") ids.add(t.id);
      ids.add(key);
    }
  }
  return ids;
}

function panelKeyIsPrivate(key: string, privateIds: ReadonlySet<string>): boolean {
  const id = tabIdOf(key);
  return !!id && privateIds.has(id);
}

function tabPanelsOf(node: any): string[] | null {
  if (node.type !== "tabs") return null;
  if (!Array.isArray(node.panels)) return null;
  return node.panels;
}

function scrubTabPanels(node: any, privateIds: ReadonlySet<string>) {
  const panels = tabPanelsOf(node);
  if (!panels) return;
  node.panels = panels.filter((key) => !panelKeyIsPrivate(key, privateIds));
  node.activeIndex = Math.max(0, Math.min(node.panels.length - 1, node.activeIndex ?? 0));
}

function edgeLayout(current: DockAreaLayout, edge: "left" | "right" | "bottom") {
  return current[edge]?.layout;
}

// a persisted layout must not even carry a private tab's id. only those exact
// panel keys are stripped; unknown stale keys and tool panels keep the existing
// restore behavior. the copy leaves the live layout object untouched.
function scrubLayoutPrivateTabs(current: DockAreaLayout | null, privateIds: ReadonlySet<string>): DockAreaLayout | null {
  if (!current) return current;
  if (!privateIds.size) return current;
  const copy: DockAreaLayout = JSON.parse(JSON.stringify(current));
  const scrub = (node: any) => scrubTabPanels(node, privateIds);
  walkNodes(copy.center, scrub);
  (["left", "right", "bottom"] as const).forEach((edge) => walkNodes(edgeLayout(copy, edge), scrub));
  return copy;
}

function scrubArrangementPrivateTabs(arrangement: string[][] | null, privateIds: ReadonlySet<string>): string[][] | null {
  if (!arrangement) return null;
  if (!privateIds.size) return arrangement;
  // an empty template is equivalent to none when the center is rebuilt.
  return arrangement
    .map((keys) => keys.filter((key) => !panelKeyIsPrivate(key, privateIds)))
    .filter((keys) => keys.length > 0);
}

function scrubArrangementsBySpacePrivateTabs(
  arrangements: Record<string, string[][]>,
  privateIds: ReadonlySet<string>,
): Record<string, string[][]> {
  const out: Record<string, string[][]> = {};
  for (const [spaceId, arrangement] of Object.entries(arrangements)) {
    const scrubbed = scrubArrangementPrivateTabs(arrangement, privateIds);
    if (scrubbed?.length) out[spaceId] = scrubbed;
  }
  return out;
}

function persistentSpacesOf(allSpaces: Space[]): PersistedSpace[] {
  return allSpaces.map((space) => ({ id: space.id, name: space.name, icon: space.icon }));
}

function persistentTabsOf(allTabs: Record<string, TabEntity>): Record<string, TabEntity> {
  const persistent: Record<string, TabEntity> = {};
  for (const [id, tab] of Object.entries(allTabs)) if (!tab?.incognito) persistent[id] = tab;
  return persistent;
}

function persistentOwnersOf(owners: Readonly<Record<string, string>>, privateIds: ReadonlySet<string>): Record<string, string> {
  const persistent: Record<string, string> = {};
  for (const [tabId, windowId] of Object.entries(owners)) {
    if (!privateIds.has(tabId)) persistent[tabId] = windowId;
  }
  return persistent;
}

// the serializable session, with private tabs absent in every representation:
// entity map, owner map, dock panels and per-space arrangement templates.
// restoring such a tab would both leak its identity and violate its
// non-persistent-store semantics.
export function sessionSnapshot(
  allTabs: Record<string, TabEntity>,
  allSpaces: Space[],
  windows: readonly PersistedWindow[],
  owners: Readonly<Record<string, string>>,
  engine: SearchEngineId,
  blockingEnabled = true,
): PersistedV5 {
  const privateIds = privateTabIdsOf(allTabs);
  const persistentTabs = persistentTabsOf(allTabs);
  const persistentOwners = persistentOwnersOf(owners, privateIds);
  return {
    tabs: persistentTabs,
    spaces: persistentSpacesOf(allSpaces),
    windows: windows.map((window) => ({
      id: window.id,
      activeSpaceId: window.activeSpaceId,
      layout: scrubLayoutPrivateTabs(window.layout, privateIds),
      arrangementsBySpace: scrubArrangementsBySpacePrivateTabs(window.arrangementsBySpace, privateIds),
    })),
    tabOwners: persistentOwners,
    searchEngine: engine,
    contentBlocking: blockingEnabled,
  };
}

function currentSessionSnapshot(): PersistedV5 {
  const windows = orderedWindowModels().map((model) => ({
    id: model.id,
    activeSpaceId: model.activeSpaceId(),
    layout: model.layout(),
    arrangementsBySpace: model.arrangementsBySpace(),
  }));
  return sessionSnapshot(
    tabs(),
    spaces(),
    windows,
    tabOwners(),
    searchEngine(),
    contentBlockingEnabled(),
  );
}

let saveTimer: any = null;

// Closed entries persist only the user-visible reopen metadata. The
// interactionStateKey correlation is session-only native-registry metadata
// and is stripped here even if a runtime entry carries it.
export function persistentClosedTabs(entries: ClosedTab[]): ClosedTab[] {
  return entries.map((entry) => ({
    url: entry.url,
    title: entry.title,
    favicon: entry.favicon,
    order: entry.order,
    spaceId: entry.spaceId,
  }));
}

function writeSessionSave() {
  Storage.setItem(SAVE_KEY_V5, JSON.stringify(currentSessionSnapshot()));
  Storage.setItem(CLOSED_KEY, JSON.stringify(persistentClosedTabs(closedStack())));
}

export function saveNow() {
  if (!booted()) return;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  writeSessionSave();
}

export function scheduleSave() {
  if (!booted()) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    writeSessionSave();
  }, 400);
}

async function readStorageJson(key: string): Promise<unknown | null> {
  try {
    const raw = await Storage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function loadClosedStack(): Promise<ClosedTab[]> {
  try {
    const raw = await Storage.getItem(CLOSED_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return persistentClosedTabs(
      parsed
        .filter((c: any) => c && typeof c.url === "string")
        .slice(-CLOSED_TAB_CAP) as ClosedTab[],
    );
  } catch {
    return [];
  }
}

function recordOrEmpty(value: unknown): Record<string, any> | null {
  if (value == null) return {};
  return isRecord(value) ? value : null;
}

function stringRecordOf(value: unknown): Record<string, string> | null {
  const record = recordOrEmpty(value);
  if (!record) return null;
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry === "string") out[key] = entry;
  }
  return out;
}

function arrangementIsValid(value: unknown): value is string[][] {
  return Array.isArray(value)
    && value.every((group) => Array.isArray(group) && group.every((key) => typeof key === "string"));
}

function arrangementOf(value: unknown): string[][] | null {
  return arrangementIsValid(value) ? value : null;
}

function arrangementsBySpaceFromV4Spaces(allSpaces: readonly PersistedV4Space[]): Record<string, string[][]> {
  const arrangements: Record<string, string[][]> = {};
  for (const space of allSpaces) {
    if (space.arrangement?.length) arrangements[space.id] = space.arrangement;
  }
  return arrangements;
}

function arrangementsRecordOf(value: unknown): Record<string, string[][]> | null {
  if (value == null) return {};
  if (!isRecord(value)) return null;
  const out: Record<string, string[][]> = {};
  for (const [spaceId, arrangement] of Object.entries(value)) {
    if (!arrangementIsValid(arrangement)) return null;
    out[spaceId] = arrangement;
  }
  return out;
}

function optionalSettingsOf(input: Record<string, any>): Pick<PersistedV5, "searchEngine" | "contentBlocking"> {
  const out: Pick<PersistedV5, "searchEngine" | "contentBlocking"> = {};
  if ("searchEngine" in input) out.searchEngine = input.searchEngine;
  if ("contentBlocking" in input) out.contentBlocking = input.contentBlocking;
  return out;
}

function persistedSpacesOf(value: unknown): PersistedSpace[] | null {
  if (!Array.isArray(value) || !value.length) return null;
  const out: PersistedSpace[] = [];
  for (const raw of value) {
    if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.name !== "string" || typeof raw.icon !== "string") return null;
    out.push({ id: raw.id, name: raw.name, icon: raw.icon });
  }
  return out;
}

function persistedV4SpacesOf(value: unknown): PersistedV4Space[] | null {
  const base = persistedSpacesOf(value);
  if (!base || !Array.isArray(value)) return null;
  return value.map((raw, index) => ({ ...base[index], arrangement: arrangementOf(raw.arrangement) }));
}

function layoutOf(value: unknown): DockAreaLayout | null {
  return isRecord(value) ? value as DockAreaLayout : null;
}

function persistedWindowOf(value: unknown): PersistedWindow | null {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id) return null;
  const arrangementsBySpace = arrangementsRecordOf(value.arrangementsBySpace);
  if (!arrangementsBySpace) return null;
  return {
    id: value.id,
    activeSpaceId: typeof value.activeSpaceId === "string" ? value.activeSpaceId : "",
    layout: layoutOf(value.layout),
    arrangementsBySpace,
  };
}

function v4ShapeOf(input: unknown): PersistedV4 | null {
  if (!isRecord(input)) return null;
  const tabRecord = recordOrEmpty(input.tabs);
  const spaceRows = persistedV4SpacesOf(input.spaces);
  if (!tabRecord || !spaceRows) return null;
  return {
    tabs: tabRecord,
    spaces: spaceRows,
    activeSpaceId: typeof input.activeSpaceId === "string" ? input.activeSpaceId : "",
    layout: layoutOf(input.layout),
    ...optionalSettingsOf(input),
  };
}

function v5ShapeOf(input: unknown): PersistedV5 | null {
  if (!isRecord(input)) return null;
  const tabRecord = recordOrEmpty(input.tabs);
  const spaceRows = persistedSpacesOf(input.spaces);
  const ownerRecord = stringRecordOf(input.tabOwners);
  if (!tabRecord || !spaceRows || !ownerRecord) return null;
  let rawWindows: unknown[] = [];
  if (input.windows != null) {
    if (!Array.isArray(input.windows)) return null;
    rawWindows = input.windows;
  }
  const windows: PersistedWindow[] = [];
  for (const rawWindow of rawWindows) {
    const window = persistedWindowOf(rawWindow);
    if (!window) return null;
    windows.push(window);
  }
  return {
    tabs: tabRecord,
    spaces: spaceRows,
    windows,
    tabOwners: ownerRecord,
    ...optionalSettingsOf(input),
  };
}

function scrubPersistedV5PrivateTabs(state: PersistedV5): PersistedV5 {
  const privateIds = privateTabIdsOf(state.tabs);
  const persistentTabs = persistentTabsOf(state.tabs);
  const persistentOwners = persistentOwnersOf(state.tabOwners, privateIds);
  return {
    tabs: persistentTabs,
    spaces: state.spaces.map((space) => ({ ...space })),
    windows: state.windows.map((window) => ({
      ...window,
      layout: scrubLayoutPrivateTabs(window.layout, privateIds),
      arrangementsBySpace: scrubArrangementsBySpacePrivateTabs(window.arrangementsBySpace, privateIds),
    })),
    tabOwners: persistentOwners,
    ...(state.searchEngine !== undefined ? { searchEngine: state.searchEngine } : {}),
    ...(state.contentBlocking !== undefined ? { contentBlocking: state.contentBlocking } : {}),
  };
}

function normalizeWindowRows(windows: readonly PersistedWindow[], firstSpaceId: string, spaceIds: ReadonlySet<string>): PersistedWindow[] {
  const seen = new Set<string>();
  const out: PersistedWindow[] = [];
  for (const window of windows) {
    if (seen.has(window.id)) continue;
    seen.add(window.id);
    out.push({
      ...window,
      activeSpaceId: spaceIds.has(window.activeSpaceId) ? window.activeSpaceId : firstSpaceId,
    });
  }
  if (!out.length) {
    out.push({ id: "main", activeSpaceId: firstSpaceId, layout: null, arrangementsBySpace: {} });
  }
  return out;
}

// v5 restore validation. the ownership/layout part deliberately reuses the
// milestone-1 invariant normalizer; this wrapper adds the persisted-window
// shape normalization (missing windows, duplicate ids and dangling spaces)
// plus arrangement/private-data scrubbing around it.
export function normalizePersistedV5(input: unknown): PersistedV5 | null {
  const shaped = v5ShapeOf(input);
  if (!shaped) return null;
  const scrubbed = scrubPersistedV5PrivateTabs(shaped);
  const spaceIds = new Set(scrubbed.spaces.map((space) => space.id));
  const windows = normalizeWindowRows(scrubbed.windows, scrubbed.spaces[0].id, spaceIds);
  const sleepingTabIds = new Set<string>();
  for (const [key, tab] of Object.entries(scrubbed.tabs)) {
    if (tab?.sleeping !== true) continue;
    sleepingTabIds.add(key);
    if (typeof tab.id === "string") sleepingTabIds.add(tab.id);
  }
  const normalized = normalizeOwnershipState({
    windows: windows.map((window) => ({ id: window.id, layout: window.layout })),
    owners: scrubbed.tabOwners,
    tabIds: new Set(Object.keys(scrubbed.tabs)),
    sleepingTabIds,
  });
  return {
    ...scrubbed,
    windows: windows.map((window) => ({ ...window, layout: normalized.layouts[window.id] ?? null })),
    tabOwners: normalized.owners,
  };
}

// v4 is the migration source only. the conversion moves arrangements off the
// space rows into the synthesized main window, then lets the regular v5
// normalizer reject stale ownership/layout references before anything is written.
export function migratePersistedV4(input: unknown): PersistedV5 | null {
  const v4 = v4ShapeOf(input);
  if (!v4) return null;
  const privateIds = privateTabIdsOf(v4.tabs);
  const persistentTabs = persistentTabsOf(v4.tabs);
  const scrubbedSpaces = v4.spaces.map((space) => ({
    ...space,
    arrangement: scrubArrangementPrivateTabs(space.arrangement, privateIds),
  }));
  const cleanLayout = scrubLayoutPrivateTabs(v4.layout, privateIds);
  const arrangementsBySpace = arrangementsBySpaceFromV4Spaces(scrubbedSpaces);
  const owners: Record<string, string> = {};
  for (const key of browserPanelKeysInLayout(cleanLayout)) {
    const tabId = tabIdOf(key);
    const entity = tabId ? persistentTabs[tabId] : null;
    if (tabId && entity && !entity.sleeping) owners[tabId] = "main";
  }
  return normalizePersistedV5({
    tabs: persistentTabs,
    spaces: persistentSpacesOf(scrubbedSpaces),
    windows: [{
      id: "main",
      activeSpaceId: v4.activeSpaceId,
      layout: cleanLayout,
      arrangementsBySpace,
    }],
    tabOwners: owners,
    ...optionalSettingsOf(v4),
  });
}

interface LoadedSession {
  state: PersistedV5;
  migrated: boolean;
}

async function loadState(): Promise<LoadedSession | null> {
  const v5 = normalizePersistedV5(await readStorageJson(SAVE_KEY_V5));
  if (v5) return { state: v5, migrated: false };
  const migrated = migratePersistedV4(await readStorageJson(SAVE_KEY_V4));
  if (migrated) return { state: migrated, migrated: true };
  return null;
}

function normalizeRestoredTabOrders(loaded: Record<string, TabEntity>) {
  const entries = Object.values(loaded).sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.lastActiveAt - b.lastActiveAt);
  let needs = false;
  for (const t of entries) if (typeof t.order !== "number") needs = true;
  if (!needs) return;
  let i = 1;
  for (const t of entries) t.order = i++;
}

function installRestoredBrowserWindow(window: PersistedWindow) {
  if (window.layout) ensureNodeIds(window.layout);
  const model = windowModels()[window.id] ?? createBrowserWindowModel(window.id);
  batch(() => {
    model.activeSpaceId.set(window.activeSpaceId);
    model.layout.set(window.layout ?? null);
    model.arrangementsBySpace.set(window.arrangementsBySpace);
    registerBrowserWindow(model);
  });
}

function windowsInRestoreOrder(windows: readonly PersistedWindow[]): PersistedWindow[] {
  const restoredMain = windows.find((window) => window.id === "main");
  if (!restoredMain) return [...windows];
  return [restoredMain, ...windows.filter((window) => window.id !== "main")];
}

function restoreRuntimeSession(clean: PersistedV5): PersistedWindow[] {
  return batch(() => {
    const loaded = clean.tabs;
    normalizeRestoredTabOrders(loaded);
    tabs.set(loaded);
    seedOrderSeq();
    spaces.set(clean.spaces.map((space) => ({ ...space })));
    if (!clean.windows.some((window) => window.id === "main")) {
      if (windowModels().main) unregisterBrowserWindow("main");
      suppressImplicitMainBrowserWindow();
    }
    tabOwners.set(clean.tabOwners);
    for (const window of windowsInRestoreOrder(clean.windows)) installRestoredBrowserWindow(window);
    windowOrder.set(clean.windows.map((window) => window.id));
    return clean.windows;
  });
}

export async function bootstrap() {
  console.log("bootstrap: start");
  const saved = await loadState();
  console.log("bootstrap: loaded", saved ? (saved.migrated ? "migrated v4 state" : "saved state") : "fresh");
  closedStack.set(await loadClosedStack());
  await Promise.all([loadHistory(), loadSiteSettings(), loadDownloadRecords()]);
  searchEngine.set(searchEngineIdFrom(saved?.state ?? null));
  contentBlockingEnabled.set(contentBlockingEnabledFrom(saved?.state ?? null));
  // Local-cache activation of the downloaded ruleset. This never touches the
  // network; it only recompiles or reattaches what a previous user-initiated
  // update persisted. Awaiting it before `booted` keeps the first webview's
  // protection deterministic because no tab component exists yet.
  await activateCachedContentBlockingRules();
  let restoredWindows: PersistedWindow[];
  if (saved && saved.state.spaces.length) {
    restoredWindows = restoreRuntimeSession(saved.state);
    if (saved.migrated) Storage.setItem(SAVE_KEY_V5, JSON.stringify(currentSessionSnapshot()));
  } else {
    const sp: Space = { id: newId(), name: "Main", icon: "🏠" };
    const freshMain: PersistedWindow = { id: "main", activeSpaceId: sp.id, layout: null, arrangementsBySpace: {} };
    batch(() => {
      spaces.set([sp]);
      seedFavorites(sp.id);
      tabOwners.set({});
      installRestoredBrowserWindow(freshMain);
    });
    restoredWindows = [freshMain];
  }
  booted.set(true);
  // The orphan sweep is fire-and-forget behind boot: restore has settled the
  // live tab ids, and a slow or failing sweep must never delay the first
  // window. Files of tabs that exist again survive; everything else goes.
  cleanupOrphanThumbnails();
  console.log("bootstrap: booted");
  return restoredWindows;
}

function seedFavorites(spaceId: string) {
  const seeds: [string, string][] = [
    ["https://github.com", "GitHub"],
    ["https://mail.google.com", "Gmail"],
    ["https://x.com", "X"],
    ["https://www.youtube.com", "YouTube"],
  ];
  const m: Record<string, TabEntity> = {};
  for (const [url, title] of seeds) {
    const id = newId();
    m[id] = { id, url, title, kind: "favorite", spaceId, sleeping: true, scrollY: 0, lastActiveAt: 0, order: newOrder(), favicon: "" };
  }
  tabs.set(m);
}
