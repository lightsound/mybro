import { test, expect } from "nsh/test";
import { tabs, spaces, closedStack, tabMru } from "./src/state";
import { history, recordVisit, updateVisitTitle } from "./src/history";
import { sessionSnapshot } from "./src/persist";
import { closeTab, createTab, createTabsBelow, duplicateTab, openUrlInNewTab, reopenClosedTab, splitViewportWithNewTab } from "./src/store";
import { autoSleepDueIds } from "./src/autosleep";
import { ensureMainBrowserWindow } from "./src/windows";
import type { ReadLayout, ReadNode } from "./test-persistence-seed";
import { group, layoutWith, tabEntity, showGroups } from "./test-fixtures";

const ent = (id: string, url: string, extra: Record<string, unknown> = {}) => tabEntity(id, { url, title: id.toUpperCase(), ...extra });

function mainWindow() {
  return ensureMainBrowserWindow();
}

function reset() {
  tabs.set({});
  spaces.set([{ id: "s1", name: "Main", icon: "🏠" }]);
  mainWindow().activeSpaceId.set("s1");
  mainWindow().layout.set(null);
  closedStack.set([]);
  tabMru.set([]);
  history.set([]);
}

test("sessionSnapshot omits private tabs and every layout or arrangement reference", () => {
  const normal = ent("n1", "https://normal.example", { order: 1 });
  const privateTab = ent("p1", "https://private.example", { order: 2, incognito: true, zoom: 1.4 });
  const liveLayout = {
    ...layoutWith([
      group(2, ["tab:n1", "tab:p1"], 1),
      group(3, ["tab:p1"], 0),
    ]),
    left: { layout: group(9, ["tab:p1", "favorites"], 0), size: 100, open: true },
  };
  const arrangement = [["tab:n1", "tab:p1"], ["tab:p1"]];
  const space = { id: "s1", name: "Main", icon: "🏠" };

  const snapshot = sessionSnapshot(
    { n1: normal, p1: privateTab },
    [space],
    [{
      id: "main",
      activeSpaceId: "s1",
      layout: liveLayout,
      arrangementsBySpace: { s1: arrangement },
    }],
    { n1: "main", p1: "main" },
    "google",
  );

  expect(Object.keys(snapshot.tabs)).toEqual(["n1"]);
  expect("arrangement" in snapshot.spaces[0]).toBe(false);
  expect(snapshot.windows[0].arrangementsBySpace).toEqual({ s1: [["tab:n1"]] });
  expect(snapshot.tabOwners).toEqual({ n1: "main" });
  expect((snapshot.windows[0].layout as ReadLayout).center.children[0].panels).toEqual(["tab:n1"]);
  expect((snapshot.windows[0].layout as ReadLayout).center.children[1].panels).toEqual([]);
  expect((snapshot.windows[0].layout as ReadLayout).left.layout.panels).toEqual(["favorites"]);
  const serialized = JSON.stringify(snapshot);
  expect(serialized.includes("private.example")).toBe(false);
  expect(serialized.includes("tab:p1")).toBe(false);
  expect(serialized.includes("p1")).toBe(false);
  // the live session is only copied for serialization; private browsing itself remains alive
  expect((liveLayout.center as ReadNode).children[0].panels).toEqual(["tab:n1", "tab:p1"]);
  expect(privateTab.zoom).toBe(1.4);
});

test("private navigations never enter history, including late title updates", () => {
  reset();
  tabs.set({ p1: ent("p1", "https://private.example", { incognito: true }) });
  recordVisit("p1", "https://private.example", "Private", "s1");
  updateVisitTitle("p1", "https://private.example", "Later Private Title");
  expect(history()).toEqual([]);

  const id = createTab("https://born-private.example", { incognito: true, activate: false }, "main");
  expect(tabs()[id]?.incognito).toBe(true);
  expect(history()).toEqual([]);

  const normal = createTab("https://normal.example", { activate: false }, "main");
  expect(tabs()[normal]?.incognito).toBe(false);
  expect(history().map((entry) => entry.url)).toEqual(["https://normal.example"]);
});

test("closing a private tab removes it without a reopenable closed-stack entry", () => {
  reset();
  tabs.set({
    n1: ent("n1", "https://normal.example", { order: 1 }),
    p1: ent("p1", "https://private.example", { order: 2, incognito: true }),
  });
  showGroups(group(2, ["tab:n1", "tab:p1"], 1));

  closeTab("p1");

  expect(tabs().p1).toBeUndefined();
  expect(closedStack()).toEqual([]);
  expect(reopenClosedTab("main")).toBe(null);
  expect(tabs().n1).toBeDefined();
});

test("private browsing propagates at birth to child, duplicate, split and pasted-below tabs", () => {
  reset();
  tabs.set({ p1: ent("p1", "https://private.example", { incognito: true }) });
  showGroups(group(2, ["tab:p1"], 0));

  const child = openUrlInNewTab("https://child.example", "p1");
  const duplicate = duplicateTab("p1");
  const split = splitViewportWithNewTab("p1", "horizontal");
  const pasted = createTabsBelow(["https://pasted.example"], "p1", "main");

  expect(child).not.toBeNull();
  expect(duplicate).not.toBeNull();
  expect(split).not.toBeNull();
  expect(pasted).not.toBeNull();
  expect(tabs()[child as string].incognito).toBe(true);
  expect(tabs()[duplicate as string].incognito).toBe(true);
  expect(tabs()[split as string].incognito).toBe(true);
  expect(tabs()[pasted as string].incognito).toBe(true);
  expect(history()).toEqual([]);
});

test("auto sleep exempts private tabs because their state cannot be recovered", () => {
  const now = 10_000_000;
  const rows = [
    { id: "normal", kind: "normal", sleeping: false, lastActiveAt: 1 },
    { id: "private", kind: "normal", sleeping: false, lastActiveAt: 1, incognito: true },
  ];
  expect(autoSleepDueIds(rows, new Set(), new Set(), new Set(), new Set(), now, 30 * 60 * 1000)).toEqual(["normal"]);
});
