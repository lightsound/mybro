import { test, expect } from "nsh/test";
import type { ViewRef } from "nsh";
import {
  spaces, tabs,
} from "./src/state";
import {
  cleanupWindowDragState, dragRegistryForWindow, hitTestSpaceReorder, hitTestTabDrag, measureSpaceDragGeometry, measureTabDragGeometry,
  previewOrder, spaceDrag, tabDrag, tabDragForWindow, windowDragRegistries,
} from "./src/dnd";
import {
  createBrowserWindowModel, registerBrowserWindow, resetWindowRegistryForTests,
} from "./src/windows";
import { group, layoutWith, tabEntity as ent } from "./test-fixtures";

function refAt(x: number, y: number): ViewRef {
  return {
    measure: async () => ({
      bounds: { origin: { x: 0, y: 0 }, size: { width: 1, height: 1 } },
      pagePosition: { x, y },
    }),
  } as unknown as ViewRef;
}

function reset() {
  windowDragRegistries.clear();
  tabDrag.set(null);
  spaceDrag.set(null);
  tabs.set({});
  spaces.set([{ id: "s1", name: "Main", icon: "🏠" }]);
  resetWindowRegistryForTests();
}

function twoWindowFixture() {
  reset();
  tabs.set({
    a: ent("a", { order: 1 }),
    b: ent("b", { order: 2 }),
    f: ent("f", { kind: "favorite", order: 1 }),
  });
  const main = registerBrowserWindow(createBrowserWindowModel("main"));
  const win2 = registerBrowserWindow(createBrowserWindowModel("win2"));
  main.layout.set(layoutWith([group(10, ["tab:a", "tab:b"], 0)]));
  win2.layout.set(layoutWith([group(20, ["tab:a", "tab:b"], 0)]));
  main.activeSpaceId.set("s1");
  win2.activeSpaceId.set("s1");

  const mainRefs = dragRegistryForWindow("main");
  const foreignRefs = dragRegistryForWindow("win2");
  mainRefs.rowRefs.set("a", refAt(20, 100));
  mainRefs.rowRefs.set("b", refAt(20, 130));
  foreignRefs.rowRefs.set("a", refAt(20, 400));
  foreignRefs.rowRefs.set("b", refAt(20, 430));

  mainRefs.viewportRootRefs.set("a", refAt(300, 200));
  mainRefs.viewportProbeRefs.set("a", refAt(600, 500));
  foreignRefs.viewportRootRefs.set("a", refAt(700, 200));
  foreignRefs.viewportProbeRefs.set("a", refAt(1000, 500));

  mainRefs.favoritesRootRef.current = refAt(20, 550);
  mainRefs.favoritesProbeRef.current = refAt(220, 700);
  mainRefs.favRefs.set("f", refAt(40, 580));
  foreignRefs.favoritesRootRef.current = refAt(300, 550);
  foreignRefs.favoritesProbeRef.current = refAt(500, 700);
  foreignRefs.favRefs.set("f", refAt(320, 580));

  mainRefs.spacesGridRootRef.current = refAt(10, 10);
  mainRefs.spacesGridProbeRef.current = refAt(210, 70);
  foreignRefs.spacesGridRootRef.current = refAt(290, 10);
  foreignRefs.spacesGridProbeRef.current = refAt(500, 70);
  for (const [id, x, foreignX] of [["s1", 20, 300], ["s2", 72, 352], ["s3", 124, 404]] as const) {
    mainRefs.spaceRefs.set(id, refAt(x, 20));
    foreignRefs.spaceRefs.set(id, refAt(foreignX, 20));
  }
  return { main, win2 };
}

test("viewport hit-testing uses only the drag-owning window registry", async () => {
  twoWindowFixture();

  const geometry = await measureTabDragGeometry("main", "a");

  expect(geometry.viewportRects.get(10)).toEqual({ x: 300, y: 200, w: 300, h: 300 });
  const own = hitTestTabDrag(geometry, 350, 250, "a");
  expect(own.target?.groupId).toBe(10);
  expect(own.target?.kind).toBe("left");

  const foreign = hitTestTabDrag(geometry, 750, 250, "a");
  expect(foreign.target).toBe(null);
  expect(foreign.reorder).toBe(null);
});

test("row reorder hit-testing uses the owning window's rows and active space", async () => {
  const { win2 } = twoWindowFixture();
  win2.activeSpaceId.set("s2");

  const geometry = await measureTabDragGeometry("main", "a");

  expect(geometry.rowMetrics.map((row) => row.top)).toEqual([100, 130]);
  const own = hitTestTabDrag(geometry, 20, 115, "a");
  expect(own.target).toBe(null);
  expect(own.reorder).toEqual({ section: "normal", index: 1 });

  const foreign = hitTestTabDrag(geometry, 20, 415, "a");
  expect(foreign.target).toBe(null);
  expect(foreign.reorder).toBe(null);

  const foreignGeometry = await measureTabDragGeometry("win2", "a");
  expect(foreignGeometry.rowMetrics).toEqual([]);
});

test("favorites hit-testing uses the owning window's panel and tile refs", async () => {
  twoWindowFixture();

  const geometry = await measureTabDragGeometry("main", "a");

  expect(geometry.favoritesRect).toEqual({ x: 20, y: 550, w: 200, h: 150 });
  expect(geometry.favoriteIds).toEqual(["f"]);
  expect(geometry.favoriteGrid.left).toBe(40);

  const own = hitTestTabDrag(geometry, 40, 580, "a");
  expect(own.target).toBe(null);
  expect(own.reorder).toEqual({ section: "favorite", index: 0 });

  const foreign = hitTestTabDrag(geometry, 320, 580, "a");
  expect(foreign.target).toBe(null);
  expect(foreign.reorder).toBe(null);
});

test("space drag hit-testing uses the owning window's grid refs", async () => {
  twoWindowFixture();
  spaces.set([
    { id: "s1", name: "Main", icon: "🏠" },
    { id: "s2", name: "Two", icon: "🌙" },
    { id: "s3", name: "Three", icon: "✨" },
  ]);

  const geometry = await measureSpaceDragGeometry("main");

  expect(geometry.territory).toEqual({ x: 10, y: 10, w: 200, h: 60 });
  expect(geometry.grid.left).toBe(20);
  expect(hitTestSpaceReorder(geometry, 124, 20, "s1")).toBe(2);
  expect(hitTestSpaceReorder(geometry, 404, 20, "s1")).toBe(null);
});

test("drag state and reorder previews are filtered to their owning window", () => {
  twoWindowFixture();
  const rows = [{ id: "a" }, { id: "b" }];
  tabDrag.set({
    windowId: "win2",
    tabId: "a",
    title: "a",
    target: null,
    reorder: { section: "normal", index: 1 },
    selectedTabIds: new Set(),
  });

  expect(tabDragForWindow("main")).toBe(null);
  expect(tabDragForWindow("win2")?.tabId).toBe("a");
  expect(previewOrder(rows, "normal", "main")).toBe(rows);
  expect(previewOrder(rows, "normal", "win2").map((row) => row.id)).toEqual(["b", "a"]);
});

test("closing a window removes only that window's drag registry and active drag", () => {
  twoWindowFixture();
  tabDrag.set({
    windowId: "win2",
    tabId: "a",
    title: "a",
    target: null,
    reorder: null,
    selectedTabIds: new Set(),
  });

  cleanupWindowDragState("win2");

  expect(windowDragRegistries.has("win2")).toBe(false);
  expect(windowDragRegistries.has("main")).toBe(true);
  expect(tabDrag()).toBe(null);
});
