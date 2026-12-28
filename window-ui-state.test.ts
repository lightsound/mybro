import { test, expect } from "nsh/test";
import { spaces, tabs } from "./src/state";
import { openCommandBar } from "./src/ui";
import { selectRangeTo, tabRowOwnershipState } from "./src/uistate";
import {
  createBrowserWindowModel, registerBrowserWindow, resetWindowRegistryForTests, tabOwners,
} from "./src/windows";
import { tabEntity as ent } from "./test-fixtures";

function reset() {
  tabs.set({});
  spaces.set([{ id: "s1", name: "Main", icon: "🏠" }]);
  resetWindowRegistryForTests();
}

function twoWindowModels() {
  const main = registerBrowserWindow(createBrowserWindowModel("main"));
  const win2 = registerBrowserWindow(createBrowserWindowModel("win2"));
  return { main, win2 };
}

test("command palette state is independent per synthetic window model", () => {
  reset();
  const { main, win2 } = twoWindowModels();
  expect(openCommandBar("main")).toBe(true);
  expect(main.commandPaletteOpen()).toBe(true);
  expect(win2.commandPaletteOpen()).toBe(false);

  main.commandPaletteQuery.set("alpha");
  main.commandPalettePrivate.set(false);
  main.commandPaletteHighlight.set("tab:local");

  expect(openCommandBar("win2", { incognito: true })).toBe(true);

  expect(win2.commandPaletteOpen()).toBe(true);
  expect(win2.commandPaletteQuery()).toBe("");
  expect(win2.commandPalettePrivate()).toBe(true);
  expect(win2.commandPaletteHighlight()).toBe(null);
  expect(main.commandPaletteOpen()).toBe(true);
  expect(main.commandPaletteQuery()).toBe("alpha");
  expect(main.commandPalettePrivate()).toBe(false);
  expect(main.commandPaletteHighlight()).toBe("tab:local");

  win2.commandPaletteQuery.set("beta");
  win2.commandPaletteHighlight.set("open");
  expect(main.commandPaletteQuery()).toBe("alpha");
  expect(main.commandPaletteHighlight()).toBe("tab:local");
  expect(openCommandBar("missing-window")).toBe(false);
});

test("row selection and range anchors are independent per synthetic window model", () => {
  reset();
  spaces.set([
    { id: "s1", name: "Main", icon: "🏠" },
    { id: "s2", name: "Two", icon: "🌙" },
  ]);
  tabs.set({
    a: ent("a", { order: 1 }),
    b: ent("b", { order: 2 }),
    c: ent("c", { order: 3 }),
    x: ent("x", { spaceId: "s2", order: 1 }),
    y: ent("y", { spaceId: "s2", order: 2 }),
  });
  const { main, win2 } = twoWindowModels();
  main.activeSpaceId.set("s1");
  win2.activeSpaceId.set("s2");

  main.selectionAnchor.set("a");
  selectRangeTo(main, "c");

  expect([...main.selectedTabIds()]).toEqual(["a", "b", "c"]);
  expect([...win2.selectedTabIds()]).toEqual([]);

  win2.selectionAnchor.set("x");
  selectRangeTo(win2, "y");

  expect([...win2.selectedTabIds()]).toEqual(["x", "y"]);
  expect([...main.selectedTabIds()]).toEqual(["a", "b", "c"]);
  expect(main.selectionAnchor()).toBe("a");
  expect(win2.selectionAnchor()).toBe("x");
});

test("row ownership derivation uses only live registered owner windows", () => {
  reset();
  tabs.set({
    local: ent("local"),
    foreign: ent("foreign"),
    stale: ent("stale"),
    sleeping: ent("sleeping", { sleeping: true }),
    unowned: ent("unowned"),
  });
  const { main, win2 } = twoWindowModels();
  tabOwners.set({ local: "main", foreign: "win2", stale: "missing-window", sleeping: "win2", missing: "win2" });

  expect(tabRowOwnershipState("local", main.id)).toBe("owned-here");
  expect(tabRowOwnershipState("foreign", win2.id)).toBe("owned-here");
  expect(tabRowOwnershipState("foreign", main.id)).toBe("owned-elsewhere");
  expect(tabRowOwnershipState("local", win2.id)).toBe("owned-elsewhere");
  expect(tabRowOwnershipState("stale", main.id)).toBe("unowned");
  expect(tabRowOwnershipState("sleeping", main.id)).toBe("unowned");
  expect(tabRowOwnershipState("missing", main.id)).toBe("unowned");
  expect(tabRowOwnershipState("unowned", main.id)).toBe("unowned");
});
