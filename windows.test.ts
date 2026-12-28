import { test, expect } from "nsh/test";
import {
  closedStack, tabLoadErrors, tabMru, tabs,
} from "./src/state";
import { webRefs } from "./src/webrefs";
import {
  allLiveBrowserPanelKeys, browserPanelKeysInLayout, browserPanelPlacements, claimTabInWindow,
  createBrowserWindowModel, duplicateBrowserPanels, ensureMainBrowserWindow, focusOwningWindow,
  closeTabMenuShortcut, isTabOwnedElsewhere, lastFocusedBrowserWindowId, normalizeOwnershipState, ownerOfTab,
  reconcileTabOwners, registerBrowserWindow, releaseTabOwnership, releaseTabsOfWindow, resetWindowRegistryForTests,
  resolveTargetWindowId, sanitizeLayoutForWindow, tabOwners, windowModels, windowOfTabOrNull, windowOrder,
  type BrowserWindowLayoutSource,
} from "./src/windows";
import type { TabsTree } from "./src/tree";
import type { MyBroWebViewRef } from "./src/panels/mybro-webview";
import type { ReadLayout } from "./test-persistence-seed";
import { group, layoutWith, tabEntity as ent } from "./test-fixtures";

function reset() {
  tabs.set({});
  tabLoadErrors.set({});
  closedStack.set([]);
  tabMru.set([]);
  webRefs.clear();
  resetWindowRegistryForTests();
}

function source(id: string, groups: TabsTree[]): BrowserWindowLayoutSource {
  return { id, layout: layoutWith(groups) };
}

test("initial main model starts empty and is seeded through its own signals", () => {
  reset();
  const liveLayout = layoutWith([group(2, ["tab:t1"])]);

  const model = ensureMainBrowserWindow();

  expect(model.id).toBe("main");
  expect(model.layout()).toBe(null);
  expect(model.activeSpaceId()).toBe("");
  expect(model.focusedGroupId()).toBe(null);
  expect(model.arrangementsBySpace()).toEqual({});
  expect(windowModels().main).toBe(model);
  expect(windowOrder()).toEqual(["main"]);
  expect(lastFocusedBrowserWindowId()).toBe("main");

  const other = registerBrowserWindow(createBrowserWindowModel("win2"));
  model.layout.set(liveLayout);
  model.activeSpaceId.set("s1");
  model.focusedGroupId.set(2);
  expect(model.layout()).toBe(liveLayout);
  expect(model.activeSpaceId()).toBe("s1");
  expect(model.focusedGroupId()).toBe(2);
  expect(other.layout()).toBe(null);
  expect(other.activeSpaceId()).toBe("");
  expect(other.focusedGroupId()).toBe(null);
});

test("claimTabInWindow claims an unowned tab exactly once", () => {
  reset();
  tabs.set({ t1: ent("t1") });
  const main = registerBrowserWindow(createBrowserWindowModel("main"));
  registerBrowserWindow(createBrowserWindowModel("win2"));

  expect(ownerOfTab("t1")).toBe(null);
  expect(claimTabInWindow("t1", "main")).toBe(true);
  expect(ownerOfTab("t1")).toBe("main");
  expect(windowOfTabOrNull("t1")).toBe(main);
  expect(claimTabInWindow("t1", "main")).toBe(true);
  expect(claimTabInWindow("t1", "win2")).toBe(false);
  expect(tabOwners()).toEqual({ t1: "main" });
});

test("same-owner and other-owner detection follows the live owner window", () => {
  reset();
  tabs.set({ t1: ent("t1") });
  registerBrowserWindow(createBrowserWindowModel("main"));
  registerBrowserWindow(createBrowserWindowModel("win2"));
  claimTabInWindow("t1", "main");

  expect(isTabOwnedElsewhere("t1", "main")).toBe(false);
  expect(isTabOwnedElsewhere("t1", "win2")).toBe(true);
  expect(isTabOwnedElsewhere("missing", "win2")).toBe(false);
  expect(releaseTabOwnership("t1", "win2")).toBe(false);
  expect(releaseTabOwnership("t1", "main")).toBe(true);
  expect(ownerOfTab("t1")).toBe(null);
});

test("releaseTabsOfWindow releases non-private ownership without deleting entities", () => {
  reset();
  tabs.set({ n1: ent("n1"), n2: ent("n2"), elsewhere: ent("elsewhere") });
  registerBrowserWindow(createBrowserWindowModel("main"));
  registerBrowserWindow(createBrowserWindowModel("win2"));
  tabOwners.set({ n1: "main", n2: "main", elsewhere: "win2" });
  const closeCalls: string[] = [];
  for (const id of ["n1", "n2", "elsewhere"]) {
    webRefs.set(id, { browserClose: () => closeCalls.push(id) } as unknown as MyBroWebViewRef);
  }

  const result = releaseTabsOfWindow("main");

  expect(result).toEqual({ released: ["n1", "n2"], destroyed: [] });
  expect(closeCalls).toEqual(["n1", "n2"]);
  expect(webRefs.has("n1")).toBe(false);
  expect(webRefs.has("n2")).toBe(false);
  expect(webRefs.has("elsewhere")).toBe(true);
  expect(tabOwners()).toEqual({ elsewhere: "win2" });
  expect(Object.keys(tabs()).sort()).toEqual(["elsewhere", "n1", "n2"]);
});

test("releaseTabsOfWindow destroys private tabs without closed-stack entries", () => {
  reset();
  tabs.set({ p1: ent("p1", { incognito: true }), n1: ent("n1") });
  tabLoadErrors.set({ p1: { url: "https://p1.example", message: "x", domain: "p", nsError: 1, provisional: false, nonce: "n" } });
  tabMru.set(["p1", "n1"]);
  tabOwners.set({ p1: "main", n1: "main" });

  const result = releaseTabsOfWindow("main");

  expect(result.destroyed).toEqual(["p1"]);
  expect(result.released).toEqual(["n1"]);
  expect(tabs().p1).toBeUndefined();
  expect(tabs().n1).toBeDefined();
  expect(tabLoadErrors().p1).toBeUndefined();
  expect(tabMru()).toEqual(["n1"]);
  expect(closedStack()).toEqual([]);
  expect(tabOwners()).toEqual({});
});

test("releaseTabsOfWindow destroys sleeping private tabs resident in that window", () => {
  reset();
  tabs.set({
    p1: ent("p1", { incognito: true, sleeping: true }),
    p2: ent("p2", { incognito: true, sleeping: true }),
  });
  tabOwners.set({ p1: "main", p2: "win2" });
  expect(releaseTabOwnership("p1", "main")).toBe(true);
  expect(releaseTabOwnership("p2", "win2")).toBe(true);

  const result = releaseTabsOfWindow("main");

  expect(result.destroyed).toEqual(["p1"]);
  expect(tabs().p1).toBeUndefined();
  expect(tabs().p2).toBeDefined();
  expect(tabOwners()).toEqual({});
});

test("a sleeping private tab claimed by another window changes residence", () => {
  reset();
  registerBrowserWindow(createBrowserWindowModel("main"));
  registerBrowserWindow(createBrowserWindowModel("win2"));
  tabs.set({ p1: ent("p1", { incognito: true, sleeping: true }) });
  tabOwners.set({ p1: "main" });
  expect(releaseTabOwnership("p1", "main")).toBe(true);
  expect(claimTabInWindow("p1", "win2")).toBe(true);
  expect(releaseTabOwnership("p1", "win2")).toBe(true);

  expect(releaseTabsOfWindow("main").destroyed).toEqual([]);
  expect(tabs().p1).toBeDefined();
  expect(releaseTabsOfWindow("win2").destroyed).toEqual(["p1"]);
  expect(tabs().p1).toBeUndefined();
});

test("duplicate browser panels normalize deterministically to the first window", () => {
  const main = source("main", [group(2, ["tab:t1"]), group(3, ["tab:t2"])]);
  const win2 = source("win2", [group(4, ["tab:t1"]), group(5, ["tab:t1"])]);
  const windows = [main, win2];

  expect([...duplicateBrowserPanels(windows).keys()]).toEqual(["tab:t1"]);
  const normalized = normalizeOwnershipState({ windows, owners: {}, tabIds: new Set(["t1", "t2"]) });

  expect(normalized.duplicatePanelKeys).toEqual(["tab:t1"]);
  expect(normalized.owners).toEqual({ t1: "main", t2: "main" });
  expect((normalized.layouts.main as ReadLayout).center.children[0].panels).toEqual(["tab:t1"]);
  expect((normalized.layouts.win2 as ReadLayout).center.children[0].panels).toEqual([]);
  expect((normalized.layouts.win2 as ReadLayout).center.children[1].panels).toEqual([]);
  expect((main.layout as ReadLayout).center.children[0].panels).toEqual(["tab:t1"]);
  expect((win2.layout as ReadLayout).center.children[1].panels).toEqual(["tab:t1"]);
});

test("a valid owner window wins duplicate normalization over input order", () => {
  const main = source("main", [group(2, ["tab:t1"])]);
  const win2 = source("win2", [group(3, ["tab:t1"]), group(4, ["tab:t1"])]);
  const normalized = normalizeOwnershipState({
    windows: [main, win2],
    owners: { t1: "win2" },
    tabIds: new Set(["t1"]),
  });

  expect(normalized.owners.t1).toBe("win2");
  expect((normalized.layouts.main as ReadLayout).center.children[0].panels).toEqual([]);
  expect((normalized.layouts.win2 as ReadLayout).center.children[0].panels).toEqual(["tab:t1"]);
  expect((normalized.layouts.win2 as ReadLayout).center.children[1].panels).toEqual([]);
});


test("a browser panel hosted outside its owner window is removed", () => {
  const main = source("main", [group(2, [])]);
  const win2 = source("win2", [group(3, ["tab:t1", "tab:t2"])]);
  const normalized = normalizeOwnershipState({
    windows: [main, win2],
    owners: { t1: "main" },
    tabIds: new Set(["t1", "t2"]),
  });

  expect(normalized.conflictPanelKeys).toEqual(["tab:t1"]);
  expect(normalized.owners).toEqual({ t1: "main", t2: "win2" });
  expect((normalized.layouts.win2 as ReadLayout).center.children[0].panels).toEqual(["tab:t2"]);
});

test("tool panels may duplicate across windows without duplication findings", () => {
  const main = source("main", [group(2, ["tabs", "favorites", "history"])]);
  const win2 = source("win2", [group(3, ["tabs", "favorites", "downloads", "extensions"])]);
  const windows = [main, win2];

  expect(duplicateBrowserPanels(windows).size).toBe(0);
  const normalized = normalizeOwnershipState({ windows, owners: {}, tabIds: new Set() });

  expect(normalized.duplicatePanelKeys).toEqual([]);
  expect(normalized.changed).toBe(false);
  expect(normalized.layouts.main).toBe(main.layout);
  expect(normalized.layouts.win2).toBe(win2.layout);
});

test("stale owner entries for missing tabs, windows and sleeping tabs are cleaned", () => {
  const normalized = normalizeOwnershipState({
    windows: [{ id: "main", layout: null }],
    owners: { missing: "main", ghosted: "ghost-window", sleepy: "main", valid: "main" },
    tabIds: new Set(["ghosted", "sleepy", "valid"]),
    sleepingTabIds: new Set(["sleepy"]),
  });

  expect(normalized.staleOwnerTabIds.sort()).toEqual(["ghosted", "missing", "sleepy"]);
  expect(normalized.owners).toEqual({ valid: "main" });
  expect(normalized.changed).toBe(true);
});


test("sleeping tabs keep no owner or mounted browser panel", () => {
  const main = source("main", [group(2, ["tab:awake", "tab:sleeping"])]);
  const normalized = normalizeOwnershipState({
    windows: [main],
    owners: { awake: "main", sleeping: "main" },
    tabIds: new Set(["awake", "sleeping"]),
    sleepingTabIds: new Set(["sleeping"]),
  });

  expect(normalized.staleOwnerTabIds).toEqual(["sleeping"]);
  expect(normalized.stalePanelKeys).toEqual(["tab:sleeping"]);
  expect(normalized.owners).toEqual({ awake: "main" });
  expect((normalized.layouts.main as ReadLayout).center.children[0].panels).toEqual(["tab:awake"]);
});

test("hidden parked browser panels still count as live ownership", () => {
  reset();
  tabs.set({ visible: ent("visible"), parked: ent("parked", { spaceId: "s2" }) });
  const model = registerBrowserWindow(createBrowserWindowModel("main"));
  model.layout.set(layoutWith([
    group(2, ["tab:visible"], 0),
    group(3, ["tab:parked"], 0),
  ]));

  reconcileTabOwners();

  expect(ownerOfTab("parked")).toBe("main");
  expect(allLiveBrowserPanelKeys().get("tab:parked")).toBe("main");
  expect(browserPanelKeysInLayout(model.layout())).toEqual(["tab:visible", "tab:parked"]);
});

test("sanitizeLayoutForWindow removes stale and elsewhere-owned browser panels only", () => {
  const current = {
    ...layoutWith([group(2, ["tab:own", "tab:other", "tab:unowned", "tab:missing", "tabs", "tab:own"])]),
  };
  const owners = { own: "main", other: "win2" };
  const valid = new Set(["own", "other", "unowned"]);

  const sanitized = sanitizeLayoutForWindow(current, "main", owners, valid);

  expect((sanitized as ReadLayout).center.children[0].panels).toEqual(["tab:own", "tab:unowned", "tabs"]);
  expect((current as ReadLayout).center.children[0].panels).toEqual(["tab:own", "tab:other", "tab:unowned", "tab:missing", "tabs", "tab:own"]);
});

test("browser panel placements enumerate center and edge panels in order", () => {
  const withEdges = {
    ...layoutWith([group(2, ["tab:center"])]),
    left: { layout: group(8, ["tab:edge", "favorites"]), size: 100, open: true },
  };

  expect(browserPanelKeysInLayout(withEdges)).toEqual(["tab:center", "tab:edge"]);
  const placements = browserPanelPlacements([{ id: "main", layout: withEdges }]);
  expect(placements.get("tab:center")).toEqual([{ windowId: "main", occurrence: 0 }]);
  expect(placements.get("tab:edge")).toEqual([{ windowId: "main", occurrence: 0 }]);
});

test("focusOwningWindow is false for unowned or unregistered owners", () => {
  reset();
  tabs.set({ t1: ent("t1") });
  expect(focusOwningWindow("t1")).toBe(false);
  tabOwners.set({ t1: "missing" });
  expect(focusOwningWindow("t1")).toBe(false);
});

test("menu target resolution prefers the focused browser window, then the live last-focused one", () => {
  const models = { main: {}, win2: {} };

  expect(resolveTargetWindowId("win2", models, "main")).toBe("win2");
  expect(resolveTargetWindowId("popup", models, "win2")).toBe("win2");
  expect(resolveTargetWindowId(null, models, "win2")).toBe("win2");
  expect(resolveTargetWindowId(null, { main: {} }, "win2")).toBe("main");
});

test("the close-tab menu shortcut is present only while a browser window is focused", () => {
  expect(closeTabMenuShortcut("win2")).toBe("mod+w");
  expect(closeTabMenuShortcut(null)).toBe(null);
});
