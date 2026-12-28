import { test, expect } from "nsh/test";
import type { GestureResponderEvent, ViewRef } from "nsh";
import {
  spaces, tabs,
} from "./src/state";
import {
  cleanupWindowDragState, dragRegistryForWindow, hitTestTabDrag, tabDrag, viewportHandleDragHandlers, windowDragRegistries,
  type TabDragGeometry,
} from "./src/dnd";
import {
  createBrowserWindowModel, registerBrowserWindow, resetWindowRegistryForTests,
} from "./src/windows";
import { group, layoutWith, tabEntity as ent } from "./test-fixtures";

// behavior-pinning golden cases for the pure hit-test logic of src/dnd.ts:
// rect containment edges, the 35%/65% zone thresholds, own-group exclusion,
// reorder home/clamp arithmetic, favorite-grid arithmetic and the session's
// hit-equality state identity. written against the unmodified implementation.

function refAt(x: number, y: number): ViewRef {
  return {
    measure: async () => ({
      bounds: { origin: { x: 0, y: 0 }, size: { width: 1, height: 1 } },
      pagePosition: { x, y },
    }),
  } as unknown as ViewRef;
}

function baseGeometry(overrides: Partial<TabDragGeometry> = {}): TabDragGeometry {
  return {
    windowId: "main",
    viewportRects: new Map(),
    rowMetrics: [],
    rowsSpan: { top: 0, bottom: 0 },
    minViewportX: Infinity,
    favoritesRect: null,
    favoriteIds: [],
    favoriteGrid: { left: 0, top: 0, colPitch: 40, rowPitch: 32, cols: 1 },
    ...overrides,
  };
}

function reset() {
  cleanupWindowDragState("main");
  windowDragRegistries.clear();
  tabDrag.set(null);
  tabs.set({});
  spaces.set([{ id: "s1", name: "Main", icon: "🏠" }]);
  resetWindowRegistryForTests();
}

const VP = { x: 100, y: 200, w: 300, h: 400 };

function viewportGeometry(rect: { x: number; y: number; w: number; h: number } = VP, groupId = 10): TabDragGeometry {
  return baseGeometry({
    viewportRects: new Map([[groupId, rect]]),
    minViewportX: rect.x,
  });
}

function rowsGeometry(overrides: Partial<TabDragGeometry> = {}): TabDragGeometry {
  return baseGeometry({
    rowMetrics: [
      { id: "a", top: 100, mid: 115 },
      { id: "b", top: 130, mid: 145 },
      { id: "c", top: 160, mid: 175 },
    ],
    rowsSpan: { top: 92, bottom: 198 },
    minViewportX: 300,
    ...overrides,
  });
}

function seedRows() {
  tabs.set({
    a: ent("a", { order: 1 }),
    b: ent("b", { order: 2 }),
    c: ent("c", { order: 3 }),
  });
}

// ---------------- viewport rect containment edges ----------------

test("viewport rect containment is half-open: top-left inclusive, bottom-right exclusive", () => {
  reset();
  seedRows();
  const g = viewportGeometry();

  const corner = hitTestTabDrag(g, 100, 200, "a", null);
  expect(corner.target?.kind).toBe("left");
  expect(corner.target?.groupId).toBe(10);

  const insideBottomRight = hitTestTabDrag(g, 399, 599, "a", null);
  expect(insideBottomRight.target?.kind).toBe("right");

  for (const [x, y] of [[400, 300], [300, 600], [99, 300], [300, 199]] as const) {
    const hit = hitTestTabDrag(g, x, y, "a", null);
    expect(hit.target).toBe(null);
    expect(hit.reorder).toBe(null);
  }
});

// ---------------- viewport zone mapping at the 35%/65% thresholds ----------------

test("horizontal zones flip exactly at the 35% and 65% fractions", () => {
  reset();
  seedRows();
  const g = viewportGeometry();

  // fx = 104/300 < 0.35: strictly inside the left zone
  const left = hitTestTabDrag(g, 204, 400, "a", null);
  expect(left.target).toEqual({ groupId: 10, kind: "left", rect: { x: 100, y: 200, w: 150, h: 400 } });
  expect(left.reorder).toBe(null);

  // fx = 105/300 is exactly 0.35: the strict comparison leaves the middle band
  const atLeftThreshold = hitTestTabDrag(g, 205, 400, "a", null);
  expect(atLeftThreshold.target?.kind).toBe("join");
  expect(atLeftThreshold.target?.rect).toEqual({ x: 100, y: 200, w: 300, h: 400 });

  // fx = 195/300 is exactly 0.65: still not the right zone
  const atRightThreshold = hitTestTabDrag(g, 295, 400, "a", null);
  expect(atRightThreshold.target?.kind).toBe("join");

  // fx = 196/300 > 0.65: strictly inside the right zone
  const right = hitTestTabDrag(g, 296, 400, "a", null);
  expect(right.target).toEqual({ groupId: 10, kind: "right", rect: { x: 250, y: 200, w: 150, h: 400 } });
});

test("vertical zones flip exactly at the 35% and 65% fractions inside the middle band", () => {
  reset();
  seedRows();
  const g = viewportGeometry();

  // fy = 139/400 < 0.35: strictly inside the top zone
  const top = hitTestTabDrag(g, 250, 339, "a", null);
  expect(top.target).toEqual({ groupId: 10, kind: "top", rect: { x: 100, y: 200, w: 300, h: 200 } });

  // fy = 140/400 is exactly 0.35: the strict comparison joins instead
  const atTopThreshold = hitTestTabDrag(g, 250, 340, "a", null);
  expect(atTopThreshold.target?.kind).toBe("join");

  // fy = 260/400 is exactly 0.65: still not the bottom zone
  const atBottomThreshold = hitTestTabDrag(g, 250, 460, "a", null);
  expect(atBottomThreshold.target?.kind).toBe("join");

  // fy = 261/400 > 0.65: strictly inside the bottom zone
  const bottom = hitTestTabDrag(g, 250, 461, "a", null);
  expect(bottom.target).toEqual({ groupId: 10, kind: "bottom", rect: { x: 100, y: 400, w: 300, h: 200 } });

  const center = hitTestTabDrag(g, 250, 400, "a", null);
  expect(center.target).toEqual({ groupId: 10, kind: "join", rect: { x: 100, y: 200, w: 300, h: 400 } });
  expect(center.reorder).toBe(null);
});

// ---------------- own-group exclusion ----------------

function ownGroupFixture() {
  reset();
  tabs.set({
    a: ent("a", { order: 1 }),
    b: ent("b", { order: 2 }),
    c: ent("c", { order: 3 }),
    z: ent("z", { order: 4 }),
  });
  const rects = new Map([
    [10, { x: 100, y: 200, w: 300, h: 400 }],
    [20, { x: 600, y: 200, w: 300, h: 400 }],
  ]);
  return baseGeometry({ viewportRects: rects, minViewportX: 100 });
}

test("dropping onto the tab's own group is meaningless when it is the only panel there", () => {
  const g = ownGroupFixture();
  const layout = layoutWith([group(10, ["tab:a"]), group(20, ["tab:b"])]);

  const own = hitTestTabDrag(g, 250, 400, "a", layout);
  expect(own.target).toBe(null);
  expect(own.reorder).toBe(null);

  // the other group is not the tab's own, so the same zone hit stands
  const foreign = hitTestTabDrag(g, 750, 400, "a", layout);
  expect(foreign.target?.groupId).toBe(20);
  expect(foreign.target?.kind).toBe("join");
});

test("own-group hits are allowed when the group has further panels", () => {
  const g = ownGroupFixture();
  const layout = layoutWith([group(10, ["tab:a", "tab:c"]), group(20, ["tab:b"])]);

  const hit = hitTestTabDrag(g, 250, 400, "a", layout);
  expect(hit.target?.groupId).toBe(10);
  expect(hit.target?.kind).toBe("join");
});

test("without a layout or a group membership there is no own-group exclusion", () => {
  const g = ownGroupFixture();
  const layout = layoutWith([group(10, ["tab:a"]), group(20, ["tab:b"])]);

  const noLayout = hitTestTabDrag(g, 250, 400, "a", null);
  expect(noLayout.target?.groupId).toBe(10);

  // z is in no group of the layout, so the hit group can never be its own
  const memberless = hitTestTabDrag(g, 250, 400, "z", layout);
  expect(memberless.target?.groupId).toBe(10);
});

// ---------------- row reorder hit-test arithmetic ----------------

test("row reorder maps the pointer to an insertion index over stationary rows", () => {
  reset();
  seedRows();
  const g = rowsGeometry();

  const middle = hitTestTabDrag(g, 20, 115, "a", null);
  expect(middle.target).toBe(null);
  expect(middle.reorder).toEqual({ section: "normal", index: 1 });

  // the bottom span edge is inclusive and the index clamps to the stationary count
  const bottomEdge = hitTestTabDrag(g, 20, 198, "a", null);
  expect(bottomEdge.reorder).toEqual({ section: "normal", index: 2 });

  for (const y of [199, 91]) {
    const outside = hitTestTabDrag(g, 20, y, "a", null);
    expect(outside.reorder).toBe(null);
  }

  // the top span edge is inclusive: dragging c to the very top inserts at 0
  const topEdge = hitTestTabDrag(g, 20, 92, "c", null);
  expect(topEdge.reorder).toEqual({ section: "normal", index: 0 });
});

test("row reorder dropping back home is a no-op", () => {
  reset();
  seedRows();
  const g = rowsGeometry();

  // a is the first mover, so its home index is 0
  const home = hitTestTabDrag(g, 20, 100, "a", null);
  expect(home.reorder).toBe(null);

  // c sits behind both stationary rows: its home index is 2
  const cHome = hitTestTabDrag(g, 20, 198, "c", null);
  expect(cHome.reorder).toBe(null);

  const cAway = hitTestTabDrag(g, 20, 100, "c", null);
  expect(cAway.reorder).toEqual({ section: "normal", index: 0 });
});

test("row reorder ignores the pointer at the viewport edge and beyond", () => {
  reset();
  seedRows();
  const g = rowsGeometry();

  const atEdge = hitTestTabDrag(g, 298, 115, "a", null);
  expect(atEdge.reorder).toBe(null);

  const inside = hitTestTabDrag(g, 297, 115, "a", null);
  expect(inside.reorder).toEqual({ section: "normal", index: 1 });

  // without a measured viewport there is no horizontal territory limit at all
  const unbounded = rowsGeometry({ minViewportX: Infinity });
  const far = hitTestTabDrag(unbounded, 1000, 115, "a", null);
  expect(far.reorder).toEqual({ section: "normal", index: 1 });
});

test("row reorder for a favorite tab converts into the normal section without a home", () => {
  reset();
  tabs.set({
    a: ent("a", { order: 1 }),
    b: ent("b", { order: 2 }),
    c: ent("c", { order: 3 }),
    f: ent("f", { kind: "favorite", order: 1 }),
  });
  const g = rowsGeometry();

  // favorites are never row members, so even index 0 is a real insertion
  const hit = hitTestTabDrag(g, 20, 100, "f", null);
  expect(hit.reorder).toEqual({ section: "normal", index: 0 });
});

test("row reorder counts only stationary rows and reads the live drag selection", () => {
  reset();
  seedRows();
  tabDrag.set({
    windowId: "main",
    tabId: "a",
    title: "a",
    target: null,
    reorder: null,
    selectedTabIds: new Set(["a", "b"]),
  });
  const g = rowsGeometry();

  // a and b move together: only c is stationary, so the index clamps to 1
  const clamped = hitTestTabDrag(g, 20, 198, "a", null);
  expect(clamped.reorder).toEqual({ section: "normal", index: 1 });

  const home = hitTestTabDrag(g, 20, 100, "a", null);
  expect(home.reorder).toBe(null);
});

test("row reorder is null for a tab missing from the store", () => {
  reset();
  seedRows();
  const g = rowsGeometry();

  const hit = hitTestTabDrag(g, 20, 115, "missing", null);
  expect(hit.target).toBe(null);
  expect(hit.reorder).toBe(null);
});

// ---------------- favorites hit-testing ----------------

function favoritesGeometry(overrides: Partial<TabDragGeometry> = {}): TabDragGeometry {
  return baseGeometry({
    favoritesRect: { x: 20, y: 550, w: 200, h: 150 },
    favoriteIds: ["f1", "f2", "f3", "f4", "f5"],
    favoriteGrid: { left: 40, top: 580, colPitch: 40, rowPitch: 32, cols: 4 },
    ...overrides,
  });
}

function seedFavorites() {
  tabs.set({
    a: ent("a", { order: 1 }),
    f1: ent("f1", { kind: "favorite", order: 1 }),
    f2: ent("f2", { kind: "favorite", order: 2 }),
    f3: ent("f3", { kind: "favorite", order: 3 }),
    f4: ent("f4", { kind: "favorite", order: 4 }),
    f5: ent("f5", { kind: "favorite", order: 5 }),
  });
}

test("favorite grid insertion rounds to cells at the half-pitch thresholds", () => {
  reset();
  seedFavorites();
  const g = favoritesGeometry();

  const origin = hitTestTabDrag(g, 40, 580, "a", null);
  expect(origin.target).toBe(null);
  expect(origin.reorder).toEqual({ section: "favorite", index: 0 });

  // 19/40 + 0.5 rounds down: still column 0; exactly half a pitch rounds up
  expect(hitTestTabDrag(g, 59, 580, "a", null).reorder).toEqual({ section: "favorite", index: 0 });
  expect(hitTestTabDrag(g, 60, 580, "a", null).reorder).toEqual({ section: "favorite", index: 1 });

  // same half-pitch rounding vertically: row 1 column 0 is index 4 in a 4-column grid
  expect(hitTestTabDrag(g, 40, 595, "a", null).reorder).toEqual({ section: "favorite", index: 0 });
  expect(hitTestTabDrag(g, 40, 596, "a", null).reorder).toEqual({ section: "favorite", index: 4 });
});

test("favorite grid insertion clamps to the stationary count", () => {
  reset();
  seedFavorites();
  const g = favoritesGeometry();

  // deep in the bottom-right corner the raw cell index far exceeds the row count
  const hit = hitTestTabDrag(g, 219, 699, "a", null);
  expect(hit.reorder).toEqual({ section: "favorite", index: 5 });
});

test("favorite reorder respects the panel rect edges", () => {
  reset();
  seedFavorites();
  const g = favoritesGeometry();

  for (const [x, y] of [[19, 580], [220, 580], [40, 549], [40, 700]] as const) {
    const hit = hitTestTabDrag(g, x, y, "a", null);
    expect(hit.target).toBe(null);
    expect(hit.reorder).toBe(null);
  }
});

test("favorite reorder dropping back home is a no-op for favorites", () => {
  reset();
  seedFavorites();
  const g = favoritesGeometry();

  // f2's home index is 1: one favorite precedes it in order
  const home = hitTestTabDrag(g, 60, 580, "f2", null);
  expect(home.target).toBe(null);
  expect(home.reorder).toBe(null);

  const away = hitTestTabDrag(g, 40, 580, "f2", null);
  expect(away.reorder).toEqual({ section: "favorite", index: 0 });
});

test("an empty favorite grid turns the panel into a conversion target for normal tabs", () => {
  reset();
  seedFavorites();
  const g = favoritesGeometry({ favoriteIds: [] });

  const hit = hitTestTabDrag(g, 100, 600, "a", null);
  expect(hit.target).toEqual({ groupId: -1, kind: "favorite", rect: { x: 20, y: 550, w: 200, h: 150 } });
  expect(hit.reorder).toBe(null);

  // favorites themselves never get the conversion target
  const fav = hitTestTabDrag(g, 100, 600, "f1", null);
  expect(fav.target).toBe(null);
  expect(fav.reorder).toBe(null);

  const outside = hitTestTabDrag(g, 300, 600, "a", null);
  expect(outside.target).toBe(null);
  expect(outside.reorder).toBe(null);
});

// ---------------- session hit-equality: state identity while the hit is unchanged ----------------

const ev = (x: number, y: number) => ({ touches: [], pageX: x, pageY: y }) as unknown as GestureResponderEvent;

function sessionFixture() {
  reset();
  seedRows();
  const main = registerBrowserWindow(createBrowserWindowModel("main"));
  main.layout.set(layoutWith([group(10, ["tab:a", "tab:b", "tab:c"], 0)]));
  main.activeSpaceId.set("s1");

  const refs = dragRegistryForWindow("main");
  refs.rowRefs.set("a", refAt(20, 100));
  refs.rowRefs.set("b", refAt(20, 130));
  refs.rowRefs.set("c", refAt(20, 160));
  refs.viewportRootRefs.set("a", refAt(300, 200));
  refs.viewportProbeRefs.set("a", refAt(600, 500));
}

async function waitForDragState() {
  for (let i = 0; i < 100 && !tabDrag(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("drag session keeps state object identity while the target hit is unchanged", async () => {
  sessionFixture();
  const handlers = viewportHandleDragHandlers("main", "a");
  handlers.onResponderGrant?.(ev(350, 400));
  await waitForDragState();

  expect(tabDrag()?.target).toBe(null);

  // the viewport rect measures to {300,200,300,300}: x=350 is the left zone
  handlers.onResponderMove?.(ev(350, 400));
  const entered = tabDrag();
  expect(entered?.target?.kind).toBe("left");
  expect(entered?.target?.groupId).toBe(10);

  // same group, same zone: the hit is unchanged, so the state object is too
  handlers.onResponderMove?.(ev(355, 405));
  expect(tabDrag()).toBe(entered);

  // a different zone replaces the state object
  handlers.onResponderMove?.(ev(450, 350));
  const joined = tabDrag();
  expect(joined?.target?.kind).toBe("join");
  expect(joined).not.toBe(entered);

  handlers.onResponderMove?.(ev(455, 355));
  expect(tabDrag()).toBe(joined);

  // leaving every target still updates once, then stays identical while null
  handlers.onResponderMove?.(ev(50, 50));
  const cleared = tabDrag();
  expect(cleared?.target).toBe(null);
  expect(cleared?.reorder).toBe(null);
  expect(cleared).not.toBe(joined);

  handlers.onResponderMove?.(ev(55, 55));
  expect(tabDrag()).toBe(cleared);

  handlers.onResponderTerminate?.(ev(55, 55));
}, 20000);

test("drag session keeps state object identity while the reorder hit is unchanged", async () => {
  sessionFixture();
  const handlers = viewportHandleDragHandlers("main", "a");
  handlers.onResponderGrant?.(ev(20, 115));
  await waitForDragState();

  // rows measured at tops 100/130/160 with pitch 30: y=115 inserts at index 1
  handlers.onResponderMove?.(ev(20, 115));
  const first = tabDrag();
  expect(first?.target).toBe(null);
  expect(first?.reorder).toEqual({ section: "normal", index: 1 });

  // y=120 still rounds to index 1: the state object is untouched
  handlers.onResponderMove?.(ev(20, 120));
  expect(tabDrag()).toBe(first);

  // y=150 rounds to index 2: a new state object
  handlers.onResponderMove?.(ev(20, 150));
  const second = tabDrag();
  expect(second?.reorder).toEqual({ section: "normal", index: 2 });
  expect(second).not.toBe(first);

  // y=100 is back home: the reorder clears once, then null-to-null is stable
  handlers.onResponderMove?.(ev(20, 100));
  const cleared = tabDrag();
  expect(cleared?.reorder).toBe(null);
  expect(cleared).not.toBe(second);

  handlers.onResponderMove?.(ev(20, 101));
  expect(tabDrag()).toBe(cleared);

  handlers.onResponderTerminate?.(ev(20, 101));
}, 20000);
