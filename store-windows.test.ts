import { test, expect } from "nsh/test";
import {
  spaces, tabMru, tabs,
} from "./src/state";
import {
  activateTab, allGroupsInCenter, autoSleepDue, closeTab, createTab, focusedActiveTabId, moveTabToGroup, openUrlInNewTab, panelKey,
  sleepTab, switchSpace, targetGroupId,
} from "./src/store";
import {
  browserPanelKeysInLayout, createBrowserWindowModel, ensureMainBrowserWindow, ownerOfTab, registerBrowserWindow,
  resetWindowRegistryForTests, tabOwners, unregisterBrowserWindow, windowModels,
} from "./src/windows";
import type { DockAreaLayout } from "nsh/base";
import { group, layoutWith, tabEntity as ent } from "./test-fixtures";

function centerKeys(current: DockAreaLayout | null): string[] {
  return allGroupsInCenter(current).flatMap((g) => (g.panels ?? []) as string[]);
}

function mainWindow() {
  const main = ensureMainBrowserWindow();
  if (!main.activeSpaceId()) main.activeSpaceId.set("s1");
  return main;
}

function twoWindowFixture() {
  const main = mainWindow();
  const win2 = registerBrowserWindow(createBrowserWindowModel("win2"));
  main.layout.set(layoutWith([group(2, [], 0)]));
  win2.layout.set(layoutWith([group(4, [], 0)]));
  main.activeSpaceId.set("s1");
  win2.activeSpaceId.set("s1");
  return { main, win2 };
}

function reset() {
  tabs.set({});
  spaces.set([{ id: "s1", name: "Main", icon: "🏠" }]);
  tabMru.set([]);
  resetWindowRegistryForTests();
}

test("a closed main window is not implicitly resurrected by store operations", () => {
  reset();
  registerBrowserWindow(createBrowserWindowModel("main"));
  unregisterBrowserWindow("main");

  createTab("", { activate: false }, "main");
  expect(windowModels().main).toBeUndefined();
  expect(autoSleepDue()).toEqual([]);
  expect(windowModels().main).toBeUndefined();
});

test("one-window target and focused-active tab follow the tracked group before falling back", () => {
  reset();
  tabs.set({
    visible: ent("visible"),
    other: ent("other"),
    hidden: ent("hidden", { spaceId: "s2" }),
  });
  mainWindow().layout.set(layoutWith([
    group(2, ["tab:hidden"], 0),
    group(3, ["tab:visible", "tab:other"], 1),
  ]));
  mainWindow().focusedGroupId.set(2);

  expect(targetGroupId("main")).toBe(3);
  expect(focusedActiveTabId("main")).toBe("hidden");

  mainWindow().focusedGroupId.set(99);
  expect(targetGroupId("main")).toBe(3);
  expect(focusedActiveTabId("main")).toBe("hidden");
});

test("one-window activation activates an awake panel and wakes a sleeping tab into the target group", () => {
  reset();
  tabs.set({
    first: ent("first"),
    second: ent("second"),
    sleepy: ent("sleepy", { sleeping: true }),
  });
  mainWindow().layout.set(layoutWith([group(2, ["tab:first", "tab:second"], 0)]));

  activateTab("second", "main");

  const centerGroup = allGroupsInCenter(mainWindow().layout())[0];
  expect(centerGroup.activeIndex).toBe(1);
  expect(mainWindow().focusedGroupId()).toBe(2);
  expect(tabMru()[0]).toBe("second");

  activateTab("sleepy", "main");

  expect(tabs().sleepy.sleeping).toBe(false);
  expect(allGroupsInCenter(mainWindow().layout())[0].panels).toEqual(["tab:first", "tab:second", "tab:sleepy"]);
  expect(allGroupsInCenter(mainWindow().layout())[0].activeIndex).toBe(2);
  expect(tabMru()[0]).toBe("sleepy");
});

test("one-window link opening falls back to the single layout when the source is unowned", () => {
  reset();
  tabs.set({ source: ent("source") });
  mainWindow().layout.set(layoutWith([group(10, ["tab:source"], 0)]));

  const child = openUrlInNewTab("https://child.example", "source");

  expect(child).not.toBe(null);
  expect(allGroupsInCenter(mainWindow().layout())[0].panels).toEqual(["tab:source", panelKey(child!)]);
  expect(allGroupsInCenter(mainWindow().layout())[0].activeIndex).toBe(1);
});

test("one-window space switching round-trips the visible arrangement and keeps other-space tabs parked", () => {
  reset();
  spaces.set([
    { id: "s1", name: "Main", icon: "🏠" },
    { id: "s2", name: "Two", icon: "🌙" },
  ]);
  tabs.set({
    a: ent("a"),
    b: ent("b", { spaceId: "s2", order: 2 }),
  });
  mainWindow().layout.set(layoutWith([
    group(2, ["tab:a"], 0),
    group(3, ["tab:b"], 0),
  ]));

  switchSpace("main", "s2");

  let groups = allGroupsInCenter(mainWindow().layout());
  expect(mainWindow().activeSpaceId()).toBe("s2");
  expect(groups[0].panels).toEqual(["tab:b"]);
  expect(groups.flatMap((g) => g.panels ?? [])).toContain("tab:a");
  expect(windowModels().main.arrangementsBySpace().s1).toEqual([["tab:a"]]);

  switchSpace("main", "s1");

  groups = allGroupsInCenter(mainWindow().layout());
  expect(mainWindow().activeSpaceId()).toBe("s1");
  expect(groups[0].panels).toEqual(["tab:a"]);
  expect(groups.flatMap((g) => g.panels ?? [])).toContain("tab:b");
  expect(windowModels().main.arrangementsBySpace().s2).toEqual([["tab:b"]]);
});

test("closeTab and sleepTab release ownership synchronously with layout removal", () => {
  reset();
  tabs.set({
    closing: ent("closing"),
    napping: ent("napping"),
  });
  mainWindow().layout.set(layoutWith([
    group(2, ["tab:closing"], 0),
    group(3, ["tab:napping"], 0),
  ]));
  tabOwners.set({ closing: "main", napping: "main" });

  closeTab("closing");
  expect(ownerOfTab("closing")).toBe(null);
  expect(centerKeys(mainWindow().layout())).not.toContain("tab:closing");

  sleepTab("napping");
  expect(ownerOfTab("napping")).toBe(null);
  expect(centerKeys(mainWindow().layout())).not.toContain("tab:napping");
  expect(tabs().napping.sleeping).toBe(true);
});

test("close MRU fallback skips tabs owned by another open window", () => {
  reset();
  tabs.set({
    closing: ent("closing"),
    local: ent("local"),
    foreign: ent("foreign"),
  });
  const { main, win2 } = twoWindowFixture();
  main.layout.set(layoutWith([group(2, ["tab:closing", "tab:local"], 0)]));
  win2.layout.set(layoutWith([group(4, ["tab:foreign"], 0)]));
  tabOwners.set({ closing: "main", local: "main", foreign: "win2" });
  tabMru.set(["foreign", "local", "closing"]);

  closeTab("closing");

  const groupAfter = allGroupsInCenter(main.layout())[0];
  expect(groupAfter.panels[groupAfter.activeIndex ?? 0]).toBe("tab:local");
  expect(ownerOfTab("foreign")).toBe("win2");
  expect(centerKeys(win2.layout())).toEqual(["tab:foreign"]);
});

test("placement into another window is a conservative no-op for an elsewhere-owned tab", () => {
  reset();
  tabs.set({ foreign: ent("foreign"), local: ent("local") });
  const { main, win2 } = twoWindowFixture();
  main.layout.set(layoutWith([group(2, ["tab:local"], 0)]));
  win2.layout.set(layoutWith([group(4, ["tab:foreign"], 0)]));
  tabOwners.set({ foreign: "win2", local: "main" });

  moveTabToGroup("foreign", "main", 2);

  expect(centerKeys(main.layout())).not.toContain("tab:foreign");
  expect(centerKeys(win2.layout())).toEqual(["tab:foreign"]);
  expect(ownerOfTab("foreign")).toBe("win2");
});

test("switchSpace never claims or parks a tab owned by another window", () => {
  reset();
  spaces.set([
    { id: "s1", name: "Main", icon: "🏠" },
    { id: "s2", name: "Two", icon: "🌙" },
  ]);
  tabs.set({ foreign: ent("foreign", { spaceId: "s2" }) });
  const { main, win2 } = twoWindowFixture();
  win2.layout.set(layoutWith([group(4, ["tab:foreign"], 0)]));
  tabOwners.set({ foreign: "win2" });

  switchSpace("main", "s2");

  expect(centerKeys(main.layout())).not.toContain("tab:foreign");
  expect(centerKeys(win2.layout())).toContain("tab:foreign");
  expect(ownerOfTab("foreign")).toBe("win2");
});

test("activation of an elsewhere-owned tab leaves it in its owner and switches that owner to the tab's space", () => {
  reset();
  spaces.set([
    { id: "s1", name: "Main", icon: "🏠" },
    { id: "s2", name: "Two", icon: "🌙" },
  ]);
  tabs.set({ t1: ent("t1", { spaceId: "s2" }) });
  const { main, win2 } = twoWindowFixture();
  win2.layout.set(layoutWith([group(4, ["tab:t1"], 0)]));
  tabOwners.set({ t1: "win2" });

  activateTab("t1", "main");

  expect(ownerOfTab("t1")).toBe("win2");
  expect(win2.activeSpaceId()).toBe("s2");
  expect(centerKeys(main.layout())).not.toContain("tab:t1");
  expect(centerKeys(win2.layout())).toEqual(["tab:t1"]);
});

test("activation of an elsewhere-owned tab selects its panel in the owner without moving it", () => {
  reset();
  tabs.set({
    other: ent("other"),
    foreign: ent("foreign"),
  });
  const { main, win2 } = twoWindowFixture();
  win2.layout.set(layoutWith([group(4, ["tab:other", "tab:foreign"], 0)]));
  tabOwners.set({ other: "win2", foreign: "win2" });

  activateTab("foreign", "main");

  const ownerGroup = allGroupsInCenter(win2.layout())[0];
  expect(ownerGroup.panels).toEqual(["tab:other", "tab:foreign"]);
  expect(ownerGroup.panels[ownerGroup.activeIndex ?? 0]).toBe("tab:foreign");
  expect(centerKeys(main.layout())).not.toContain("tab:foreign");
  expect(ownerOfTab("foreign")).toBe("win2");
});

test("activation treats a missing owner as unowned and claims the tab in the invoking window", () => {
  reset();
  tabs.set({ t1: ent("t1") });
  const { main } = twoWindowFixture();
  tabOwners.set({ t1: "missing-window" });

  activateTab("t1", "main");

  expect(ownerOfTab("t1")).toBe("main");
  expect(centerKeys(main.layout())).toContain("tab:t1");
});

test("openUrlInNewTab routes into the source tab's owner window rather than the focused fallback", () => {
  reset();
  tabs.set({ source: ent("source") });
  const { main, win2 } = twoWindowFixture();
  win2.layout.set(layoutWith([group(4, ["tab:source"], 0)]));
  tabOwners.set({ source: "win2" });

  const child = openUrlInNewTab("https://child.example", "source");

  expect(child).not.toBe(null);
  expect(ownerOfTab(child!)).toBe("win2");
  expect(centerKeys(win2.layout())).toEqual(["tab:source", panelKey(child!)]);
  expect(centerKeys(main.layout())).not.toContain(panelKey(child!));
});

test("openUrlInNewTab repairs an unowned hosted source before falling back to that host", () => {
  reset();
  tabs.set({ source: ent("source") });
  const { main, win2 } = twoWindowFixture();
  main.layout.set(layoutWith([group(2, ["tab:source"], 0)]));

  const child = openUrlInNewTab("https://child.example", "source");

  expect(child).not.toBe(null);
  expect(ownerOfTab("source")).toBe("main");
  expect(ownerOfTab(child!)).toBe("main");
  expect(centerKeys(main.layout())).toEqual(["tab:source", panelKey(child!)]);
  expect(centerKeys(win2.layout())).not.toContain(panelKey(child!));
});

test("autoSleepDue unions on-screen tabs across every registered window layout", () => {
  reset();
  const old = 10_000_000_000 - 40 * 60 * 1000;
  tabs.set({
    visibleElsewhere: ent("visibleElsewhere", { spaceId: "s2", lastActiveAt: old }),
    background: ent("background", { spaceId: "s2", lastActiveAt: old }),
    idle: ent("idle", { lastActiveAt: old }),
  });
  const { main, win2 } = twoWindowFixture();
  win2.activeSpaceId.set("s2");
  win2.layout.set(layoutWith([group(4, ["tab:visibleElsewhere", "tab:background"], 0)]));
  tabOwners.set({ visibleElsewhere: "win2", background: "win2", idle: "main" });

  expect(autoSleepDue(10_000_000_000)).toEqual(["background", "idle"]);
  expect(main.layout()).not.toBe(null);
});
