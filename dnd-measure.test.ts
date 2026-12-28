import { test, expect } from "nsh/test";
import type { ViewRef } from "nsh";
import {
  spaces, tabs,
} from "./src/state";
import {
  cleanupWindowDragState, dragRegistryForWindow, measureTabDragGeometry, tabDrag, windowDragRegistries,
} from "./src/dnd";
import {
  createBrowserWindowModel, registerBrowserWindow, resetWindowRegistryForTests,
} from "./src/windows";
import type { TabsTree } from "./src/tree";
import type { DockAreaLayout } from "nsh/base";
import { group, layoutWith, tabEntity as ent } from "./test-fixtures";

// behavior-pinning golden cases for the async measurement layer of src/dnd.ts:
// group viewport measurement (active-panel resolution and clamping, ref lookup
// failure, degenerate-span filtering, exception tolerance), row measurement
// (section selection, pitch derivation, span padding) and the root/probe rect
// technique behind the favorites panel. written against the unmodified
// implementation, through the exported measureTabDragGeometry orchestrator.

function refAt(x: number, y: number): ViewRef {
  return {
    measure: async () => ({
      bounds: { origin: { x: 0, y: 0 }, size: { width: 1, height: 1 } },
      pagePosition: { x, y },
    }),
  } as unknown as ViewRef;
}

function refMeasuring(result: unknown): ViewRef {
  return { measure: async () => result } as unknown as ViewRef;
}

function throwingRef(): ViewRef {
  return {
    measure: async () => {
      throw new Error("measure exploded");
    },
  } as unknown as ViewRef;
}

function reset() {
  cleanupWindowDragState("main");
  windowDragRegistries.clear();
  tabDrag.set(null);
  tabs.set({});
  spaces.set([{ id: "s1", name: "Main", icon: "🏠" }]);
  resetWindowRegistryForTests();
}

function seedWindow(layout: DockAreaLayout, activeSpaceId = "s1") {
  const main = registerBrowserWindow(createBrowserWindowModel("main"));
  main.layout.set(layout);
  main.activeSpaceId.set(activeSpaceId);
  return dragRegistryForWindow("main");
}

function seedNormalRows() {
  tabs.set({
    a: ent("a", { order: 1 }),
    b: ent("b", { order: 2 }),
    c: ent("c", { order: 3 }),
  });
}

// ---------------- viewport measurement: group iteration and success mapping ----------------

test("viewport measurement is empty without a registered window layout", async () => {
  reset();
  seedNormalRows();

  const geometry = await measureTabDragGeometry("main", "a");

  expect(geometry.viewportRects.size).toBe(0);
});

test("viewport measurement maps each group to the span between its root and probe refs", async () => {
  reset();
  seedNormalRows();
  const refs = seedWindow(layoutWith([group(10, ["tab:a"]), group(20, ["tab:b"])]));
  refs.viewportRootRefs.set("a", refAt(300, 200));
  refs.viewportProbeRefs.set("a", refAt(600, 500));
  refs.viewportRootRefs.set("b", refAt(700, 200));
  refs.viewportProbeRefs.set("b", refAt(1000, 500));

  const geometry = await measureTabDragGeometry("main", "a");

  expect(geometry.viewportRects.get(10)).toEqual({ x: 300, y: 200, w: 300, h: 300 });
  expect(geometry.viewportRects.get(20)).toEqual({ x: 700, y: 200, w: 300, h: 300 });
});

test("viewport measurement resolves the group's active panel, never inactive ones", async () => {
  reset();
  seedNormalRows();
  const refs = seedWindow(layoutWith([group(10, ["tab:a", "tab:b"], 1)]));
  // refs exist for both panels: the measured rect must come from the active one
  refs.viewportRootRefs.set("a", refAt(999, 999));
  refs.viewportProbeRefs.set("a", refAt(1200, 1200));
  refs.viewportRootRefs.set("b", refAt(100, 100));
  refs.viewportProbeRefs.set("b", refAt(400, 300));

  const geometry = await measureTabDragGeometry("main", "a");

  expect(geometry.viewportRects.get(10)).toEqual({ x: 100, y: 100, w: 300, h: 200 });
});

test("viewport measurement clamps an out-of-range active index to the last panel", async () => {
  reset();
  seedNormalRows();
  const refs = seedWindow(layoutWith([group(10, ["tab:a", "tab:b"], 5)]));
  refs.viewportRootRefs.set("b", refAt(100, 100));
  refs.viewportProbeRefs.set("b", refAt(400, 300));

  const geometry = await measureTabDragGeometry("main", "a");

  expect(geometry.viewportRects.get(10)).toEqual({ x: 100, y: 100, w: 300, h: 200 });
});

test("viewport measurement uses the first panel when the active index is absent", async () => {
  reset();
  seedNormalRows();
  const indexless = { type: "tabs", id: 10, panels: ["tab:a", "tab:b"] } as TabsTree;
  const refs = seedWindow(layoutWith([indexless]));
  refs.viewportRootRefs.set("a", refAt(100, 100));
  refs.viewportProbeRefs.set("a", refAt(400, 300));
  refs.viewportRootRefs.set("b", refAt(999, 999));
  refs.viewportProbeRefs.set("b", refAt(1200, 1200));

  const geometry = await measureTabDragGeometry("main", "a");

  expect(geometry.viewportRects.get(10)).toEqual({ x: 100, y: 100, w: 300, h: 200 });
});

test("viewport measurement skips groups with no panels or a tool panel active", async () => {
  reset();
  seedNormalRows();
  const refs = seedWindow(layoutWith([
    group(10, [], 0),
    group(20, ["tab:a", "downloads"], 1),
    group(30, ["tab:b"], 0),
  ]));
  // refs exist even for the tab sharing a group with the active tool panel
  refs.viewportRootRefs.set("a", refAt(100, 100));
  refs.viewportProbeRefs.set("a", refAt(400, 300));
  refs.viewportRootRefs.set("b", refAt(500, 100));
  refs.viewportProbeRefs.set("b", refAt(800, 300));

  const geometry = await measureTabDragGeometry("main", "a");

  expect(geometry.viewportRects.has(10)).toBe(false);
  expect(geometry.viewportRects.has(20)).toBe(false);
  expect(geometry.viewportRects.get(30)).toEqual({ x: 500, y: 100, w: 300, h: 200 });
});

// ---------------- viewport measurement: ref lookup and failure tolerance ----------------

test("viewport measurement skips groups whose root or probe ref is missing", async () => {
  reset();
  seedNormalRows();
  const refs = seedWindow(layoutWith([
    group(10, ["tab:a"], 0),
    group(20, ["tab:b"], 0),
    group(30, ["tab:c"], 0),
  ]));
  // group 10: probe missing; group 20: root missing; group 30: both present
  refs.viewportRootRefs.set("a", refAt(100, 100));
  refs.viewportProbeRefs.set("b", refAt(400, 300));
  refs.viewportRootRefs.set("c", refAt(500, 100));
  refs.viewportProbeRefs.set("c", refAt(800, 300));

  const geometry = await measureTabDragGeometry("main", "a");

  expect(geometry.viewportRects.has(10)).toBe(false);
  expect(geometry.viewportRects.has(20)).toBe(false);
  expect(geometry.viewportRects.get(30)).toEqual({ x: 500, y: 100, w: 300, h: 200 });
});

test("viewport measurement tolerates a throwing measure and still maps other groups", async () => {
  reset();
  seedNormalRows();
  const refs = seedWindow(layoutWith([
    group(10, ["tab:a"], 0),
    group(20, ["tab:b"], 0),
    group(30, ["tab:c"], 0),
  ]));
  // group 10: root throws; group 20: probe throws; group 30: healthy
  refs.viewportRootRefs.set("a", throwingRef());
  refs.viewportProbeRefs.set("a", refAt(400, 300));
  refs.viewportRootRefs.set("b", refAt(100, 100));
  refs.viewportProbeRefs.set("b", throwingRef());
  refs.viewportRootRefs.set("c", refAt(500, 100));
  refs.viewportProbeRefs.set("c", refAt(800, 300));

  const geometry = await measureTabDragGeometry("main", "a");

  expect(geometry.viewportRects.has(10)).toBe(false);
  expect(geometry.viewportRects.has(20)).toBe(false);
  expect(geometry.viewportRects.get(30)).toEqual({ x: 500, y: 100, w: 300, h: 200 });
});

test("viewport measurement skips groups whose measure resolves to null", async () => {
  reset();
  seedNormalRows();
  const refs = seedWindow(layoutWith([group(10, ["tab:a"], 0), group(20, ["tab:b"], 0)]));
  refs.viewportRootRefs.set("a", refMeasuring(null));
  refs.viewportProbeRefs.set("a", refAt(400, 300));
  refs.viewportRootRefs.set("b", refAt(100, 100));
  refs.viewportProbeRefs.set("b", refMeasuring(null));

  const geometry = await measureTabDragGeometry("main", "a");

  expect(geometry.viewportRects.size).toBe(0);
});

// ---------------- viewport measurement: degenerate span filtering ----------------

test("viewport measurement filters degenerate rects at the exact w/h boundary of 4", async () => {
  reset();
  seedNormalRows();
  tabs.set({
    a: ent("a", { order: 1 }),
    b: ent("b", { order: 2 }),
    c: ent("c", { order: 3 }),
    d: ent("d", { order: 4 }),
    e: ent("e", { order: 5 }),
  });
  const refs = seedWindow(layoutWith([
    group(10, ["tab:a"], 0),
    group(20, ["tab:b"], 0),
    group(30, ["tab:c"], 0),
    group(40, ["tab:d"], 0),
    group(50, ["tab:e"], 0),
  ]));
  // group 10: w exactly 4 is filtered; group 20: h exactly 4 is filtered
  refs.viewportRootRefs.set("a", refAt(100, 100));
  refs.viewportProbeRefs.set("a", refAt(104, 300));
  refs.viewportRootRefs.set("b", refAt(100, 100));
  refs.viewportProbeRefs.set("b", refAt(300, 104));
  // group 30: w and h exactly 5 survive
  refs.viewportRootRefs.set("c", refAt(100, 100));
  refs.viewportProbeRefs.set("c", refAt(105, 105));
  // group 40: negative width is filtered; group 50: NaN probe position is filtered
  refs.viewportRootRefs.set("d", refAt(300, 100));
  refs.viewportProbeRefs.set("d", refAt(200, 300));
  refs.viewportRootRefs.set("e", refAt(100, 100));
  refs.viewportProbeRefs.set("e", refAt(NaN, 300));

  const geometry = await measureTabDragGeometry("main", "a");

  expect(geometry.viewportRects.has(10)).toBe(false);
  expect(geometry.viewportRects.has(20)).toBe(false);
  expect(geometry.viewportRects.get(30)).toEqual({ x: 100, y: 100, w: 5, h: 5 });
  expect(geometry.viewportRects.has(40)).toBe(false);
  expect(geometry.viewportRects.has(50)).toBe(false);
});

// ---------------- row measurement: section selection and ordering ----------------

test("row measurement is empty for a dragged tab missing from the store", async () => {
  reset();
  seedNormalRows();
  const refs = seedWindow(layoutWith([group(10, ["tab:a"], 0)]));
  refs.rowRefs.set("a", refAt(20, 100));

  const geometry = await measureTabDragGeometry("main", "missing");

  expect(geometry.rowMetrics).toEqual([]);
  expect(geometry.rowsSpan).toEqual({ top: 0, bottom: 0 });
});

test("row measurement sorts the active space's rows by order and skips other spaces", async () => {
  reset();
  tabs.set({
    a: ent("a", { order: 3 }),
    b: ent("b", { order: 1 }),
    c: ent("c", { order: 2 }),
    d: ent("d", { order: 4, spaceId: "s2" }),
  });
  spaces.set([
    { id: "s1", name: "Main", icon: "🏠" },
    { id: "s2", name: "Two", icon: "🌙" },
  ]);
  const refs = seedWindow(layoutWith([group(10, ["tab:a"], 0)]));
  refs.rowRefs.set("a", refAt(20, 160));
  refs.rowRefs.set("b", refAt(20, 100));
  refs.rowRefs.set("c", refAt(20, 130));
  refs.rowRefs.set("d", refAt(20, 190));

  const geometry = await measureTabDragGeometry("main", "a");

  expect(geometry.rowMetrics.map((row) => row.id)).toEqual(["b", "c", "a"]);
});

test("row measurement of a favorite drag measures the normal section instead", async () => {
  reset();
  tabs.set({
    a: ent("a", { order: 1 }),
    b: ent("b", { order: 2 }),
    f: ent("f", { kind: "favorite", order: 1 }),
  });
  const refs = seedWindow(layoutWith([group(10, ["tab:a"], 0)]));
  refs.rowRefs.set("a", refAt(20, 100));
  refs.rowRefs.set("b", refAt(20, 130));

  const geometry = await measureTabDragGeometry("main", "f");

  expect(geometry.rowMetrics.map((row) => row.id)).toEqual(["a", "b"]);
});

test("row measurement of a pinned drag measures the pinned section", async () => {
  reset();
  tabs.set({
    a: ent("a", { order: 1 }),
    p1: ent("p1", { kind: "pinned", order: 1 }),
    p2: ent("p2", { kind: "pinned", order: 2 }),
  });
  const refs = seedWindow(layoutWith([group(10, ["tab:a"], 0)]));
  refs.rowRefs.set("a", refAt(20, 100));
  refs.rowRefs.set("p1", refAt(20, 200));
  refs.rowRefs.set("p2", refAt(20, 230));

  const geometry = await measureTabDragGeometry("main", "p1");

  expect(geometry.rowMetrics.map((row) => row.id)).toEqual(["p1", "p2"]);
});

// ---------------- row measurement: per-row failure tolerance ----------------

test("row measurement drops rows whose ref is missing, throws, or reports no finite position", async () => {
  reset();
  tabs.set({
    a: ent("a", { order: 1 }),
    b: ent("b", { order: 2 }),
    c: ent("c", { order: 3 }),
    d: ent("d", { order: 4 }),
    e: ent("e", { order: 5 }),
    f: ent("f", { order: 6 }),
  });
  const refs = seedWindow(layoutWith([group(10, ["tab:a"], 0)]));
  refs.rowRefs.set("a", refAt(20, 100));
  // b has no ref at all
  refs.rowRefs.set("c", throwingRef());
  refs.rowRefs.set("d", refAt(NaN, NaN));
  refs.rowRefs.set("e", refMeasuring({ bounds: { origin: { x: 0, y: 0 }, size: { width: 1, height: 1 } } }));
  refs.rowRefs.set("f", refAt(20, 160));

  const geometry = await measureTabDragGeometry("main", "a");

  expect(geometry.rowMetrics.map((row) => row.id)).toEqual(["a", "f"]);
});

test("row measurement keeps rows with a finite y even when x is NaN", async () => {
  reset();
  seedNormalRows();
  const refs = seedWindow(layoutWith([group(10, ["tab:a"], 0)]));
  // the finiteness check reads only the y coordinate: x is never used for rows
  refs.rowRefs.set("a", refAt(NaN, 100));
  refs.rowRefs.set("b", refAt(20, 130));

  const geometry = await measureTabDragGeometry("main", "a");

  expect(geometry.rowMetrics.map((row) => row.id)).toEqual(["a", "b"]);
  expect(geometry.rowMetrics[0].top).toBe(100);
});

// ---------------- row measurement: pitch derivation and span padding ----------------

test("row pitch comes from the first gap above 8, measured rows only", async () => {
  reset();
  tabs.set({
    a: ent("a", { order: 1 }),
    b: ent("b", { order: 2 }),
    c: ent("c", { order: 3 }),
  });
  const refs = seedWindow(layoutWith([group(10, ["tab:a"], 0)]));
  // b is unmeasured: the pitch reads the gap between the measured neighbors
  refs.rowRefs.set("a", refAt(20, 100));
  refs.rowRefs.set("c", refAt(20, 160));

  const geometry = await measureTabDragGeometry("main", "a");

  expect(geometry.rowMetrics).toEqual([
    { id: "a", top: 100, mid: 130 },
    { id: "c", top: 160, mid: 190 },
  ]);
  expect(geometry.rowsSpan).toEqual({ top: 92, bottom: 228 });
});

test("row pitch skips leading gaps of 8 or less in favor of the first wider gap", async () => {
  reset();
  seedNormalRows();
  const refs = seedWindow(layoutWith([group(10, ["tab:a"], 0)]));
  refs.rowRefs.set("a", refAt(20, 100));
  refs.rowRefs.set("b", refAt(20, 105));
  refs.rowRefs.set("c", refAt(20, 135));

  const geometry = await measureTabDragGeometry("main", "a");

  // the 5pt gap is below the threshold, so the pitch is the 30pt gap
  expect(geometry.rowMetrics[0].mid).toBe(115);
  expect(geometry.rowsSpan).toEqual({ top: 92, bottom: 173 });
});

test("row pitch falls back to 30 when no gap exceeds 8", async () => {
  reset();
  seedNormalRows();
  const refs = seedWindow(layoutWith([group(10, ["tab:a"], 0)]));
  refs.rowRefs.set("a", refAt(20, 100));
  refs.rowRefs.set("b", refAt(20, 104));
  refs.rowRefs.set("c", refAt(20, 108));

  const geometry = await measureTabDragGeometry("main", "a");

  expect(geometry.rowMetrics[0].mid).toBe(115);
  expect(geometry.rowsSpan).toEqual({ top: 92, bottom: 146 });
});

test("row pitch falls back to 30 for a single measured row", async () => {
  reset();
  tabs.set({ a: ent("a", { order: 1 }) });
  const refs = seedWindow(layoutWith([group(10, ["tab:a"], 0)]));
  refs.rowRefs.set("a", refAt(20, 100));

  const geometry = await measureTabDragGeometry("main", "a");

  expect(geometry.rowMetrics).toEqual([{ id: "a", top: 100, mid: 115 }]);
  expect(geometry.rowsSpan).toEqual({ top: 92, bottom: 138 });
});

// ---------------- probe-rect measurement behind the favorites panel ----------------

test("favorites rect is null unless both the root and probe refs measure a wide-enough span", async () => {
  reset();
  seedNormalRows();
  const refs = seedWindow(layoutWith([group(10, ["tab:a"], 0)]));

  const bare = await measureTabDragGeometry("main", "a");
  expect(bare.favoritesRect).toBe(null);

  refs.favoritesRootRef.current = refAt(20, 550);
  const rootOnly = await measureTabDragGeometry("main", "a");
  expect(rootOnly.favoritesRect).toBe(null);

  refs.favoritesProbeRef.current = refAt(24, 700);
  const degenerate = await measureTabDragGeometry("main", "a");
  expect(degenerate.favoritesRect).toBe(null);

  refs.favoritesProbeRef.current = refAt(220, 700);
  const measured = await measureTabDragGeometry("main", "a");
  expect(measured.favoritesRect).toEqual({ x: 20, y: 550, w: 200, h: 150 });
});

test("favorites rect is null when either measure throws or reports no position", async () => {
  reset();
  seedNormalRows();
  const refs = seedWindow(layoutWith([group(10, ["tab:a"], 0)]));
  refs.favoritesRootRef.current = throwingRef();
  refs.favoritesProbeRef.current = refAt(220, 700);

  const thrown = await measureTabDragGeometry("main", "a");
  expect(thrown.favoritesRect).toBe(null);

  refs.favoritesRootRef.current = refMeasuring({ bounds: { origin: { x: 0, y: 0 }, size: { width: 1, height: 1 } } });
  const positionless = await measureTabDragGeometry("main", "a");
  expect(positionless.favoritesRect).toBe(null);
});

// ---------------- favorite item measurement ----------------

test("favorite ids follow the order field and drop missing, throwing or x-less tiles", async () => {
  reset();
  tabs.set({
    a: ent("a", { order: 1 }),
    f1: ent("f1", { kind: "favorite", order: 3 }),
    f2: ent("f2", { kind: "favorite", order: 1 }),
    f3: ent("f3", { kind: "favorite", order: 2 }),
    f4: ent("f4", { kind: "favorite", order: 4 }),
    f5: ent("f5", { kind: "favorite", order: 5 }),
  });
  const refs = seedWindow(layoutWith([group(10, ["tab:a"], 0)]));
  refs.favRefs.set("f1", refAt(120, 580));
  refs.favRefs.set("f2", refAt(40, 580));
  // f3 has no ref, f4 throws, f5 reports a NaN x
  refs.favRefs.set("f4", throwingRef());
  refs.favRefs.set("f5", refAt(NaN, 580));

  const geometry = await measureTabDragGeometry("main", "a");

  expect(geometry.favoriteIds).toEqual(["f2", "f1"]);
});

test("favorite tiles with a finite x are kept even when y is NaN", async () => {
  reset();
  tabs.set({
    a: ent("a", { order: 1 }),
    f1: ent("f1", { kind: "favorite", order: 1 }),
  });
  const refs = seedWindow(layoutWith([group(10, ["tab:a"], 0)]));
  // the finiteness check reads only the x coordinate of favorite tiles
  refs.favRefs.set("f1", refAt(40, NaN));

  const geometry = await measureTabDragGeometry("main", "a");

  expect(geometry.favoriteIds).toEqual(["f1"]);
});
