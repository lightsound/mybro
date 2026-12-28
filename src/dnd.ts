// the drag & drop engine: responder-driven tab drags, viewport/favorites
// hit-testing, and the shifting-placeholder reorder model. rows never move with
// the pointer — the list renders in its would-be order and the overlay carries
// the dragged row, so nothing can ghost.
import { signal, type GestureResponderEvent, type ResponderGestureState, type Signal, type TouchProps, type ViewRef } from "nsh";
import type { DockAreaLayout } from "nsh/base";
import {
  tabs, spaces, allGroupsInCenter, centerOf, findGroupOfPanel, panelKey, tabIdOf,
  moveTabToGroup, moveTabToSplit, convertToFavorite, convertToNormal, reorderRowsWithinSection, reorderFavorites, reorderSpaces,
} from "./store";
import type { Space, TabEntity } from "./store";
import type { PhantomSlot } from "./previewrow";
import type { TabsTree } from "./tree";
import { windowModels, type WindowId } from "./windows";

export interface WindowDragRegistry {
  viewportRootRefs: Map<string, ViewRef>;
  viewportProbeRefs: Map<string, ViewRef>;
  favoritesRootRef: { current: ViewRef | null };
  favoritesProbeRef: { current: ViewRef | null };
  rowRefs: Map<string, ViewRef>;
  favRefs: Map<string, ViewRef>;
  spaceRefs: Map<string, ViewRef>;
  spacesGridRootRef: { current: ViewRef | null };
  spacesGridProbeRef: { current: ViewRef | null };
}

function createWindowDragRegistry(): WindowDragRegistry {
  return {
    viewportRootRefs: new Map(),
    viewportProbeRefs: new Map(),
    favoritesRootRef: { current: null },
    favoritesProbeRef: { current: null },
    rowRefs: new Map(),
    favRefs: new Map(),
    spaceRefs: new Map(),
    spacesGridRootRef: { current: null },
    spacesGridProbeRef: { current: null },
  };
}

// every element a drag can measure belongs to exactly one window's registry.
// rows and tool panels may be duplicated by a future second window, so even a
// globally unique tab id is not a sufficient hit-testing key on its own.
export const windowDragRegistries = new Map<WindowId, WindowDragRegistry>();

export function dragRegistryForWindow(windowId: WindowId): WindowDragRegistry {
  let registry = windowDragRegistries.get(windowId);
  if (!registry) {
    registry = createWindowDragRegistry();
    windowDragRegistries.set(windowId, registry);
  }
  return registry;
}

export interface DragRect { x: number; y: number; w: number; h: number }
export interface DragTargetInfo {
  groupId: number;
  kind: "join" | "left" | "right" | "top" | "bottom" | "favorite";
  rect: DragRect; // the highlight rect, in page coordinates
}
export interface TabDragState {
  windowId: WindowId;
  tabId: string;
  title: string;
  target: DragTargetInfo | null;
  reorder: { section: string; index: number } | null;
  selectedTabIds: ReadonlySet<string>;
}
export const tabDrag = signal<TabDragState | null>(null);
const dockDragWindows = signal<ReadonlySet<WindowId>>(new Set());
const dockDragPreviewCounts = new Map<WindowId, number>();

function setDockDragActive(windowId: WindowId, active: boolean) {
  if (dockDragWindows().has(windowId) === active) return;
  const next = new Set(dockDragWindows());
  if (active) next.add(windowId);
  else next.delete(windowId);
  dockDragWindows.set(next);
}

export function dockDragActiveForWindow(windowId: WindowId): boolean {
  return dockDragWindows().has(windowId);
}

// the native dock tab drag has no JS-visible lifecycle (it is DockArea's
// internal drag, not a dnd.ts engine drag): the drag preview's mount is the
// only JS-observable evidence. the preview render scope's constructor runs
// `dockDragPreviewStarted` and registers `dockDragPreviewEnded` with
// `cleanup()`, so the active state tracks the preview's mount lifetime
// exactly. counting (not a boolean) keeps overlapping unmount-ordering
// correct: a new drag's preview can construct before the previous one's
// scope disposes.
export function dockDragPreviewStarted(windowId: WindowId) {
  const count = dockDragPreviewCounts.get(windowId) ?? 0;
  dockDragPreviewCounts.set(windowId, count + 1);
  setDockDragActive(windowId, true);
}

export function dockDragPreviewEnded(windowId: WindowId) {
  const count = dockDragPreviewCounts.get(windowId) ?? 0;
  const next = Math.max(0, count - 1);
  if (next) dockDragPreviewCounts.set(windowId, next);
  else dockDragPreviewCounts.delete(windowId);
  setDockDragActive(windowId, next > 0);
}

// the pointer position, hot path: only the floating overlay reads this, so
// rows never re-render for mere movement
export const tabDragPos = signal<{ x: number; y: number }>({ x: 0, y: 0 });

function ownedByWindow<T extends { windowId: WindowId }>(drag: T | null, windowId: WindowId): T | null {
  return drag?.windowId === windowId ? drag : null;
}

function dragContext<D extends { windowId: WindowId }, G extends { windowId: WindowId }>(
  drag: D | null,
  geometry: G | null,
  windowId: WindowId,
): { drag: D; geometry: G } | null {
  if (!drag || !geometry) return null;
  if (drag.windowId !== windowId || geometry.windowId !== windowId) return null;
  return { drag, geometry };
}

export function tabDragForWindow(windowId: WindowId): TabDragState | null {
  return ownedByWindow(tabDrag(), windowId);
}

export type DragSelection = () => ReadonlySet<string>;

// a ref callback that keeps the view registered under its id while mounted
export function registerRef(refs: Map<string, ViewRef>, id: string): (r: ViewRef | null) => void {
  return (r) => {
    if (r) refs.set(id, r);
    else refs.delete(id);
  };
}

// the rows a drag would move: the dragged row's whole selection when it is
// selected, constrained to its own section, else the row alone. the selection
// is the snapshot captured from the window where the drag started.
// the multi-selection case: every selected row sharing the dragged row's
// section — kind and space both, since a drag never moves across sections.
// null when the drag is not a selection drag at all.
function selectionDragMovers(d: { tabId: string; selectedTabIds?: ReadonlySet<string> }, dragged: Pick<TabEntity, "kind" | "spaceId">): Set<string> | null {
  const sel = d.selectedTabIds ?? new Set<string>();
  if (!sel.has(d.tabId) || sel.size <= 1) return null;
  const sameSection = (x: TabEntity) => x.kind === dragged.kind && x.spaceId === dragged.spaceId;
  return new Set(Object.values(tabs()).filter((x) => sel.has(x.id) && sameSection(x)).map((x) => x.id));
}

function dragMovers(d: { tabId: string; selectedTabIds?: ReadonlySet<string> }): Set<string> {
  const t = tabs()[d.tabId];
  if (!t) return new Set([d.tabId]);
  return selectionDragMovers(d, t) ?? new Set([d.tabId]);
}

// rows the drag would move render dimmed in the preview: they stay in the
// list as the placeholder gap while the floating overlay carries the real one
export function tabDimmedByDrag(tabId: string, windowId: WindowId): boolean {
  const d = tabDragForWindow(windowId);
  if (!d) return false;
  return dragMovers(d).has(tabId);
}

function currentDragMovers(tabId: string): Set<string> {
  const current = tabDrag();
  return dragMovers(current?.tabId === tabId ? current : { tabId });
}

// measured row positions of the dragged row's section, captured at drag start
export interface RowMetric { id: string; top: number; mid: number }
interface RowMeasurements {
  metrics: RowMetric[];
  span: { top: number; bottom: number };
}
export interface GridGeometry { left: number; top: number; colPitch: number; rowPitch: number; cols: number }
export interface TabDragGeometry {
  windowId: WindowId;
  viewportRects: Map<number, DragRect>;
  rowMetrics: RowMetric[];
  rowsSpan: { top: number; bottom: number };
  minViewportX: number;
  favoritesRect: DragRect | null;
  favoriteIds: string[];
  favoriteGrid: GridGeometry;
}

interface FavoriteMeasurements {
  ids: string[];
  geo: GridGeometry;
}

const emptyGridGeometry = (): GridGeometry => ({ left: 0, top: 0, colPitch: 40, rowPitch: 32, cols: 1 });

function dragWindowSnapshot(windowId: WindowId): { layout: DockAreaLayout | null; activeSpaceId: string } {
  const win = windowModels()[windowId];
  if (win) return { layout: win.layout(), activeSpaceId: win.activeSpaceId() };
  return { layout: null, activeSpaceId: "" };
}

async function measureRegisteredRefs<T extends { id: string }>(entities: T[], refs: Map<string, ViewRef>) {
  return Promise.all(
    entities.map(async (entity) => {
      const ref = refs.get(entity.id);
      if (!ref) return null;
      try { return await ref.measure(); } catch { return null; }
    })
  );
}

// the rows of the list the drag measures: a favorite drag targets the normal
// section because that is the list it would join; anything else measures its
// own kind. null when the dragged tab itself is gone from the store
function dragSectionRows(tabId: string, spaceId: string): TabEntity[] | null {
  const t = tabs()[tabId];
  if (!t) return null;
  const targetKind = t.kind === "favorite" ? "normal" : t.kind;
  return Object.values(tabs())
    .filter((x) => x.kind === targetKind && x.spaceId === spaceId)
    .sort((a, b) => a.order - b.order);
}

// row pitch from the first positive gap (rows are uniform), 30 as fallback
function uniformRowPitch(tops: readonly { top: number }[]): number {
  for (let i = 1; i < tops.length; i++) {
    const d = tops[i].top - tops[i - 1].top;
    if (d > 8) return d;
  }
  return 30;
}

async function measureRows(tabId: string, spaceId: string, refs: Map<string, ViewRef>): Promise<RowMeasurements> {
  const empty = { metrics: [], span: { top: 0, bottom: 0 } };
  const rows = dragSectionRows(tabId, spaceId);
  if (!rows) return empty;
  const ms = await measureRegisteredRefs(rows, refs);
  const tops: { id: string; top: number }[] = [];
  rows.forEach((r, i) => {
    const m = ms[i];
    if (m && m.pagePosition && isFinite(m.pagePosition.y)) tops.push({ id: r.id, top: m.pagePosition.y });
  });
  const pitch = uniformRowPitch(tops);
  return {
    metrics: tops.map((r) => ({ ...r, mid: r.top + pitch / 2 })),
    span: {
      top: tops.length ? tops[0].top - 8 : 0,
      bottom: tops.length ? tops[tops.length - 1].top + pitch + 8 : 0,
    },
  };
}

// home is where the stationary rows before the first mover already sit
function countLeadingStationary<T>(rows: readonly T[], isMover: (row: T) => boolean): number {
  let home = 0;
  for (const row of rows) {
    if (isMover(row)) break;
    home++;
  }
  return home;
}

// the list's territory: rows measured at all, the pointer left of the
// viewport edge and inside the measured vertical span — inclusive, because
// the span already carries its own padding
function inRowTerritory(geometry: TabDragGeometry, x: number, y: number): boolean {
  if (!geometry.rowMetrics.length) return false;
  if (isFinite(geometry.minViewportX) && x >= geometry.minViewportX - 2) return false;
  return y >= geometry.rowsSpan.top && y <= geometry.rowsSpan.bottom;
}

// rows are uniform height and the list's origin never moves during a drag, so
// the index is a function of the pointer alone
function rowInsertionIndex(metrics: RowMetric[], y: number, stationaryCount: number): number {
  const top0 = Math.min(...metrics.map((r) => r.top));
  const pitch = metrics.length > 1 ? metrics[1].mid - metrics[0].mid : 30;
  return Math.max(0, Math.min(stationaryCount, Math.floor((y - top0) / pitch + 0.5)));
}

// insertion index over the stationary rows of the section, pure arithmetic —
// valid even while the preview reorders the rows live. null when the pointer
// is outside the list's territory
function hitTestReorder(geometry: TabDragGeometry, x: number, y: number, tabId: string): { section: string; index: number } | null {
  if (!inRowTerritory(geometry, x, y)) return null;
  const t = tabs()[tabId];
  if (!t) return null;
  const movers = currentDragMovers(tabId);
  const stationaryCount = geometry.rowMetrics.filter((r) => !movers.has(r.id)).length;
  const index = rowInsertionIndex(geometry.rowMetrics, y, stationaryCount);
  // dropping back home changes nothing, so the preview stays out of it
  if (t.kind !== "favorite") {
    if (index === countLeadingStationary(geometry.rowMetrics, (r) => movers.has(r.id))) return null;
    return { section: t.kind, index };
  }
  return { section: "normal", index };
}

// measure() positions are valid but sizes come out NaN, so a view's rect is
// measured as the span between its root and a probe pinned to its bottom-right
function probeSpanRect(root: { x: number; y: number }, probe: { x: number; y: number }): DragRect | null {
  const w = probe.x - root.x;
  const h = probe.y - root.y;
  if (w > 4 && h > 4) return { x: root.x, y: root.y, w, h };
  return null;
}

async function measureProbeRect(root: ViewRef | null, probe: ViewRef | null): Promise<DragRect | null> {
  if (!root || !probe) return null;
  try {
    const [m, p] = await Promise.all([root.measure(), probe.measure()]);
    if (!m || !p) return null;
    return probeSpanRect(m.pagePosition, p.pagePosition);
  } catch {}
  return null;
}

// the tab a group's viewport is measured from: the active panel, clamped into
// the panel list — empty groups and tool panels have no viewport to measure
function activeTabIdOfGroup(g: TabsTree): string | null {
  const keys = (g.panels ?? []) as string[];
  const active = keys[Math.min(g.activeIndex ?? 0, keys.length - 1)];
  return active ? tabIdOf(active) : null;
}

async function measureGroupViewport(g: TabsTree, registry: WindowDragRegistry): Promise<DragRect | null> {
  const tid = activeTabIdOfGroup(g);
  if (!tid) return null;
  return measureProbeRect(registry.viewportRootRefs.get(tid) ?? null, registry.viewportProbeRefs.get(tid) ?? null);
}

async function measureViewports(currentLayout: DockAreaLayout | null, registry: WindowDragRegistry) {
  const out = new Map<number, DragRect>();
  if (!currentLayout) return out;
  for (const g of allGroupsInCenter(currentLayout)) {
    const rect = await measureGroupViewport(g, registry);
    if (rect) out.set(g.id, rect);
  }
  return out;
}

// rect containment is half-open: the top and left edges belong to the rect,
// the bottom and right edges to whatever sits beyond them
function rectContains(r: DragRect, x: number, y: number): boolean {
  return x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
}

// dropping onto the tab's own group: meaningless when it is the only panel there
function isOwnLoneGroup(currentLayout: DockAreaLayout | null, key: string, groupId: number): boolean {
  if (!currentLayout) return false;
  const grp = findGroupOfPanel(centerOf(currentLayout), key);
  if (!grp || grp.id !== groupId) return false;
  return (grp.panels ?? []).length <= 1;
}

// same zones as the dock area: outer 35% horizontally, then vertically; the middle joins
function viewportZoneKind(fx: number, fy: number): DragTargetInfo["kind"] {
  if (fx < 0.35) return "left";
  if (fx > 0.65) return "right";
  if (fy < 0.35) return "top";
  if (fy > 0.65) return "bottom";
  return "join";
}

// the highlight a zone shows: splits halve the viewport on the zone's side,
// a join covers it whole
function viewportZoneRect(r: DragRect, kind: DragTargetInfo["kind"]): DragRect {
  if (kind === "left") return { x: r.x, y: r.y, w: r.w / 2, h: r.h };
  if (kind === "right") return { x: r.x + r.w / 2, y: r.y, w: r.w / 2, h: r.h };
  if (kind === "top") return { x: r.x, y: r.y, w: r.w, h: r.h / 2 };
  if (kind === "bottom") return { x: r.x, y: r.y + r.h / 2, w: r.w, h: r.h / 2 };
  return { ...r };
}

function hitTestViewport(geometry: TabDragGeometry, x: number, y: number, tabId: string, currentLayout: DockAreaLayout | null): DragTargetInfo | null {
  const key = panelKey(tabId);
  for (const [groupId, r] of geometry.viewportRects) {
    if (!rectContains(r, x, y)) continue;
    if (isOwnLoneGroup(currentLayout, key, groupId)) return null;
    const kind = viewportZoneKind((x - r.x) / r.w, (y - r.y) / r.h);
    return { groupId, kind, rect: viewportZoneRect(r, kind) };
  }
  return null;
}

async function measureFavorites(registry: WindowDragRegistry): Promise<DragRect | null> {
  return measureProbeRect(registry.favoritesRootRef.current, registry.favoritesProbeRef.current);
}

function hitTestFavorites(geometry: TabDragGeometry, x: number, y: number, tabId: string): DragTargetInfo | null {
  if (!geometry.favoritesRect) return null;
  const r = geometry.favoritesRect;
  if (!rectContains(r, x, y)) return null;
  if (tabs()[tabId]?.kind !== "normal") return null;
  return { groupId: -1, kind: "favorite", rect: { ...r } };
}

// grid geometry for the arithmetic hit-test: origin, pitches and column count
// are invariant during a drag, so they are captured once at drag start
function deriveGridGeometry(pts: { x: number; y: number }[], fallback: GridGeometry): GridGeometry {
  if (!pts.length) return fallback;
  const left = Math.min(...pts.map((p) => p.x));
  const top = Math.min(...pts.map((p) => p.y));
  const xs = [...new Set(pts.map((p) => Math.round(p.x)))].sort((a, b) => a - b);
  const ys = [...new Set(pts.map((p) => Math.round(p.y)))].sort((a, b) => a - b);
  let colPitch = fallback.colPitch;
  for (let i = 1; i < xs.length; i++) colPitch = Math.min(colPitch, xs[i] - xs[i - 1]);
  let rowPitch = fallback.rowPitch;
  for (let i = 1; i < ys.length; i++) rowPitch = Math.min(rowPitch, ys[i] - ys[i - 1]);
  const firstRowY = Math.round(pts[0].y);
  const cols = Math.max(1, pts.filter((p) => Math.round(p.y) === firstRowY).length);
  return { left, top, colPitch, rowPitch, cols };
}

// insertion index in a wrap grid, pure arithmetic: the geometry never changes
// mid-drag, so the pointer maps straight to a cell — valid while the preview
// reorders live
function gridInsertionIndex(x: number, y: number, geo: GridGeometry, stationaryCount: number): number {
  const row = Math.max(0, Math.floor((y - geo.top) / geo.rowPitch + 0.5));
  const col = Math.max(0, Math.min(geo.cols, Math.floor((x - geo.left) / geo.colPitch + 0.5)));
  return Math.max(0, Math.min(stationaryCount, row * geo.cols + col));
}

function sortedFavoriteRows() {
  return Object.values(tabs())
    .filter((x) => x.kind === "favorite")
    .sort((a, b) => a.order - b.order);
}

async function measureFavItems(registry: WindowDragRegistry): Promise<FavoriteMeasurements> {
  const favs = sortedFavoriteRows();
  const ms = await measureRegisteredRefs(favs, registry.favRefs);
  const pts: { id: string; x: number; y: number }[] = [];
  favs.forEach((f, i) => {
    const m = ms[i];
    if (m && m.pagePosition && isFinite(m.pagePosition.x)) pts.push({ id: f.id, x: m.pagePosition.x, y: m.pagePosition.y });
  });
  return { ids: pts.map((p) => p.id), geo: deriveGridGeometry(pts, emptyGridGeometry()) };
}

// insertion index in the wrap grid, pure arithmetic: the grid origin, pitches
// and column count were captured at drag start and never change mid-drag, so
// the pointer maps straight to a cell — valid while the preview reorders live.
// null outside the panel or without measured tiles
function favoritesInsertionIndex(geometry: TabDragGeometry, x: number, y: number, tabId: string): number | null {
  if (!geometry.favoritesRect || !geometry.favoriteIds.length) return null;
  if (!rectContains(geometry.favoritesRect, x, y)) return null;
  const stationaryCount = geometry.favoriteIds.filter((id) => id !== tabId).length;
  return gridInsertionIndex(x, y, geometry.favoriteGrid, stationaryCount);
}

function hitTestFavReorder(geometry: TabDragGeometry, x: number, y: number, tabId: string): { section: string; index: number } | null {
  const index = favoritesInsertionIndex(geometry, x, y, tabId);
  if (index === null) return null;
  if (tabs()[tabId]?.kind !== "favorite") return { section: "favorite", index };
  // dropping back home changes nothing, so the preview stays out of it
  if (index === countLeadingStationary(sortedFavoriteRows(), (row) => row.id === tabId)) return null;
  return { section: "favorite", index };
}

export interface TabDragHit {
  target: DragTargetInfo | null;
  reorder: { section: string; index: number } | null;
}

export function hitTestTabDrag(
  geometry: TabDragGeometry,
  x: number,
  y: number,
  tabId: string,
  currentLayout: DockAreaLayout | null = dragWindowSnapshot(geometry.windowId).layout,
): TabDragHit {
  const favReorder = hitTestFavReorder(geometry, x, y, tabId);
  const target = hitTestViewport(geometry, x, y, tabId, currentLayout) ?? (favReorder ? null : hitTestFavorites(geometry, x, y, tabId));
  const reorder = target ? null : favReorder ?? hitTestReorder(geometry, x, y, tabId);
  return { target, reorder };
}

export async function measureTabDragGeometry(windowId: WindowId, tabId: string): Promise<TabDragGeometry> {
  const registry = dragRegistryForWindow(windowId);
  const snapshot = dragWindowSnapshot(windowId);
  const [viewportRects, rowMeasurements, favoritesRect, favoriteMeasurements] = await Promise.all([
    measureViewports(snapshot.layout, registry),
    measureRows(tabId, snapshot.activeSpaceId, registry.rowRefs),
    measureFavorites(registry),
    measureFavItems(registry),
  ]);
  let minViewportX = Infinity;
  for (const r of viewportRects.values()) minViewportX = Math.min(minViewportX, r.x);
  return {
    windowId,
    viewportRects,
    rowMetrics: rowMeasurements.metrics,
    rowsSpan: rowMeasurements.span,
    minViewportX,
    favoritesRect,
    favoriteIds: favoriteMeasurements.ids,
    favoriteGrid: favoriteMeasurements.geo,
  };
}

// the drag engine: responder events drive every update — no polling, no pan
// values, no visual translation of the row itself. the row views never move
// with the pointer; the preview reordering and the floating overlay do all the
// visual work, which is why nothing can ghost or be left behind
interface DragPoint { x: number; y: number }

// React Native's responder events carry the touched finger; use the centroid
// when several fingers are down so the preview stays under the gesture
function eventPoint(e: GestureResponderEvent): DragPoint {
  const points = e.touches.length ? e.touches : [e];
  let x = 0;
  let y = 0;
  for (const p of points) {
    x += p.pageX;
    y += p.pageY;
  }
  return { x: x / points.length, y: y / points.length };
}

// measurement is async, so a quick release/terminate can happen before the
// drag state exists; each window's generation invalidates only its own start
function nextDragGeneration(generations: Map<WindowId, number>, windowId: WindowId): number {
  const next = (generations.get(windowId) ?? 0) + 1;
  generations.set(windowId, next);
  return next;
}

// the lifecycle every entity drag shares: measure read-only geometry in
// parallel, commit it atomically unless the generation was invalidated while
// awaiting, stream positions through the same hit test, and apply only the
// entity-specific drop mutation. what differs lives in this config; the
// generation, ownership, cancellation and commit ordering do not.
interface DragSessionConfig<D extends { windowId: WindowId }, G extends { windowId: WindowId }, H, C> {
  state: Signal<D | null>;
  position: Signal<DragPoint>;
  measure: (windowId: WindowId, id: string) => Promise<G>;
  idOf: (drag: D) => string;
  captureStart?: (selection?: DragSelection) => C;
  createState: (windowId: WindowId, id: string, captured: C) => D;
  hitTest: (geometry: G, point: DragPoint, id: string) => H;
  updateState: (drag: D, hit: H) => D | null;
  drop: (windowId: WindowId, id: string, hit: H) => void;
}

interface DragSession {
  start: (windowId: WindowId, id: string, point: DragPoint, selection?: DragSelection) => Promise<void>;
  currentId: (windowId: WindowId) => string | null;
  update: (windowId: WindowId, id: string, point: DragPoint) => void;
  finish: (windowId: WindowId, id: string) => void;
  cancel: (windowId: WindowId) => void;
  retire: (windowId: WindowId) => void;
}

function createDragSession<D extends { windowId: WindowId }, G extends { windowId: WindowId }, H, C>(
  config: DragSessionConfig<D, G, H, C>,
): DragSession {
  let geometry: G | null = null;
  const generations = new Map<WindowId, number>();
  const nextGeneration = (windowId: WindowId) => nextDragGeneration(generations, windowId);

  function clearOwned(windowId: WindowId) {
    if (geometry?.windowId === windowId) geometry = null;
    if (config.state()?.windowId === windowId) config.state.set(null);
  }

  async function start(windowId: WindowId, id: string, point: DragPoint, selection?: DragSelection) {
    const captured = config.captureStart?.(selection) as C;
    const generation = nextGeneration(windowId);
    const measured = await config.measure(windowId, id);
    if (generation !== generations.get(windowId)) return;
    geometry = measured;
    config.position.set(point);
    config.state.set(config.createState(windowId, id, captured));
  }

  function update(windowId: WindowId, id: string, point: DragPoint) {
    const context = dragContext(config.state(), geometry, windowId);
    if (!context || config.idOf(context.drag) !== id) return;
    config.position.set({ x: point.x, y: point.y });
    const hit = config.hitTest(context.geometry, point, id);
    const next = config.updateState(context.drag, hit);
    if (next) config.state.set(next);
  }

  function finish(windowId: WindowId, id: string) {
    nextGeneration(windowId);
    const context = dragContext(config.state(), geometry, windowId);
    if (context && config.idOf(context.drag) === id) {
      config.drop(windowId, id, config.hitTest(context.geometry, config.position(), id));
    }
    clearOwned(windowId);
  }

  function cancel(windowId: WindowId) {
    nextGeneration(windowId);
    clearOwned(windowId);
  }

  function currentId(windowId: WindowId): string | null {
    const drag = ownedByWindow(config.state(), windowId);
    return drag ? config.idOf(drag) : null;
  }

  function retire(windowId: WindowId) {
    cancel(windowId);
    generations.delete(windowId);
  }

  return { start, currentId, update, finish, cancel, retire };
}

// hit equality by value: the hit tests rebuild their results on every pointer
// move, so an unchanged outcome must compare equal — otherwise the drag state
// would be re-set (and every subscriber re-rendered) without anything changing
function sameDragTarget(a: DragTargetInfo | null, b: DragTargetInfo | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind && a.groupId === b.groupId;
}

function sameReorderTarget(a: { section: string; index: number } | null, b: { section: string; index: number } | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.section === b.section && a.index === b.index;
}

// a drop on a viewport zone or the favorites grid: favorites convert every
// mover, a join lands the dragged row in the group, the split zones open it
// beside the group's active panel
function dropTabOnTarget(windowId: WindowId, tabId: string, target: DragTargetInfo) {
  if (target.kind === "favorite") { for (const id of currentDragMovers(tabId)) convertToFavorite(id); }
  else if (target.kind === "join") moveTabToGroup(tabId, windowId, target.groupId);
  else moveTabToSplit(tabId, windowId, target.groupId, target.kind);
}

// a drop inside the favorites strip: non-favorites convert first, then the
// whole mover set reorders as one block
function dropTabOnFavoriteReorder(tabId: string, index: number) {
  const ids = [...currentDragMovers(tabId)];
  const normies = ids.filter((id) => tabs()[id]?.kind !== "favorite");
  for (const id of normies) convertToFavorite(id);
  reorderFavorites(ids, index);
}

function dropTabOnReorder(windowId: WindowId, tabId: string, reorder: { section: string; index: number }) {
  if (reorder.section === "favorite") {
    dropTabOnFavoriteReorder(tabId, reorder.index);
    return;
  }
  if (tabs()[tabId]?.kind === "favorite") {
    convertToNormal(tabId, reorder.index, windowId);
    return;
  }
  const movers = currentDragMovers(tabId);
  reorderRowsWithinSection(
    Object.values(tabs()).filter((x) => movers.has(x.id)).sort((a, b) => a.order - b.order).map((x) => x.id),
    reorder.index,
    windowId,
  );
}

const tabDragSession = createDragSession<TabDragState, TabDragGeometry, TabDragHit, Set<string>>({
  state: tabDrag,
  position: tabDragPos,
  measure: measureTabDragGeometry,
  idOf: (drag) => drag.tabId,
  captureStart: (selection) => new Set(selection?.() ?? []),
  createState: (windowId, tabId, selectedTabIds) => {
    const t = tabs()[tabId];
    return {
      windowId,
      tabId,
      title: t ? t.title || t.url || "New tab" : "?",
      target: null,
      reorder: null,
      selectedTabIds,
    };
  },
  hitTest: (geometry, point, tabId) => hitTestTabDrag(geometry, point.x, point.y, tabId),
  updateState: (drag, { target, reorder }) => {
    const unchanged = sameDragTarget(drag.target, target) && sameReorderTarget(drag.reorder, reorder);
    return unchanged ? null : { ...drag, target, reorder };
  },
  drop: (windowId, tabId, { target, reorder }) => {
    if (target) dropTabOnTarget(windowId, tabId, target);
    else if (reorder) dropTabOnReorder(windowId, tabId, reorder);
  },
});

const DRAG_ACTIVATION_DISTANCE = 3;
const dragClaimed = (g: ResponderGestureState) => Math.abs(g.dx) > DRAG_ACTIVATION_DISTANCE || Math.abs(g.dy) > DRAG_ACTIVATION_DISTANCE;

// browser viewport handle (the toolbar strip). these props are stateless, so
// the toolbar can recreate them when it re-renders without carrying responder
// object state across renders; the strip feeds mybro's tab drag engine
// instead of the hidden DockArea tab's native drag
export function viewportHandleDragHandlers(windowId: WindowId, tabId: string, selection?: DragSelection): TouchProps {
  return {
    onMoveShouldSetResponder: (_e, g) => dragClaimed(g),
    onResponderGrant: (e) => { void tabDragSession.start(windowId, tabId, eventPoint(e), selection); return true; },
    onResponderMove: (e) => { tabDragSession.update(windowId, tabId, eventPoint(e)); },
    onResponderRelease: () => { tabDragSession.finish(windowId, tabId); },
    onResponderTerminate: () => { tabDragSession.cancel(windowId); },
  };
}

interface TrackedDragSource {
  windowId: WindowId;
  id: string;
}

// the row the finger started on. the container's panActivation claims
// natively before JS runs, so the grant would otherwise not know which row the
// gesture started on; rows report their touchstart here and clear it when a
// plain touch ends, while an active drag clears it on release/terminate
function dragSourceTouchHandlers(source: { current: TrackedDragSource | null }, windowId: WindowId, id: string): TouchProps {
  const untrack = () => {
    if (source.current?.windowId === windowId && source.current.id === id) source.current = null;
  };
  return {
    onTouchStart: () => { source.current = { windowId, id }; },
    onTouchEnd: untrack,
    onTouchCancel: untrack,
  };
}

interface DragLifecycle {
  start: (id: string, point: DragPoint, selection?: DragSelection) => void;
  currentId: () => string | null;
  update: (id: string, point: DragPoint) => void;
  finish: (id: string) => void;
  cancel: () => void;
}

// one responder for a whole list container: claims the gesture once the touch
// moves a few points (plain clicks never trigger it), then streams positions
// into the drag engine. the container never reparents mid-gesture, unlike the
// rows the preview reorders — this is what keeps drags alive
function containerDragHandlers(
  source: { current: TrackedDragSource | null },
  windowId: WindowId,
  lifecycle: DragLifecycle,
  selection?: DragSelection,
): TouchProps {
  const clearSource = () => {
    if (source.current?.windowId === windowId) source.current = null;
  };
  return {
    onMoveShouldSetResponder: (_e, g) => source.current?.windowId === windowId && dragClaimed(g),
    onResponderGrant: (e) => {
      const tracked = source.current;
      if (tracked?.windowId === windowId) lifecycle.start(tracked.id, eventPoint(e), selection);
      return true;
    },
    onResponderMove: (e) => {
      const id = lifecycle.currentId();
      if (id) lifecycle.update(id, eventPoint(e));
    },
    onResponderRelease: () => {
      const id = lifecycle.currentId();
      if (id) lifecycle.finish(id);
      else lifecycle.cancel();
      clearSource();
    },
    onResponderTerminate: () => {
      lifecycle.cancel();
      clearSource();
    },
  };
}

const rowDragSource: { current: TrackedDragSource | null } = { current: null };
export function rowDragTouchHandlers(windowId: WindowId, tabId: string): TouchProps {
  return dragSourceTouchHandlers(rowDragSource, windowId, tabId);
}

function sessionDragLifecycle(windowId: WindowId, session: DragSession): DragLifecycle {
  return {
    start: (id, p, selection) => void session.start(windowId, id, p, selection),
    currentId: () => session.currentId(windowId),
    update: (id, p) => session.update(windowId, id, p),
    finish: (id) => session.finish(windowId, id),
    cancel: () => session.cancel(windowId),
  };
}

export function rowDragHandlers(windowId: WindowId, selection?: DragSelection): TouchProps {
  return containerDragHandlers(rowDragSource, windowId, sessionDragLifecycle(windowId, tabDragSession), selection);
}

// rows in their would-be order while a drag hovers a reorder: the movers leave
// their spots and reinsert at the insertion index, so every row physically
// shifts around the gap — the placeholder is the rows themselves
export function previewOrder<Row extends { id: string }>(rows: Row[], section: string, windowId: WindowId): (Row | PhantomSlot)[] {
  const d = tabDragForWindow(windowId);
  if (!d?.reorder || d.reorder.section !== section) return rows;
  const movers = dragMovers(d);
  const inside = [...movers].some((id) => rows.some((r) => r.id === id));
  const stationary = rows.filter((r) => !movers.has(r.id));
  const moving = rows.filter((r) => movers.has(r.id));
  const idx = Math.max(0, Math.min(stationary.length, d.reorder.index));
  if (!inside) {
    // outsiders pointing into this section: one phantom slot per mover
    // previews where they would land, pushing the stationary rows aside
    const phantoms = [...movers].map((id): PhantomSlot => ({ id: `__phantom_${id}`, __phantom: true, sourceId: id }));
    return [...stationary.slice(0, idx), ...phantoms, ...stationary.slice(idx)];
  }
  return [...stationary.slice(0, idx), ...moving, ...stationary.slice(idx)];
}

// ---------------- space drags ----------------
// spaces reorder within their own grid row only — a small self-contained drag
// on the same shifting-placeholder model as the tab drags above: tiles never
// move with the pointer, the grid renders in its would-be order and the
// overlay carries the dragged tile
export interface SpaceDragState {
  windowId: WindowId;
  spaceId: string;
  index: number | null;
}
export const spaceDrag = signal<SpaceDragState | null>(null);
export const spaceDragPos = signal<{ x: number; y: number }>({ x: 0, y: 0 });

export function spaceDragForWindow(windowId: WindowId): SpaceDragState | null {
  return ownedByWindow(spaceDrag(), windowId);
}

export interface SpaceDragGeometry {
  windowId: WindowId;
  territory: DragRect | null;
  grid: GridGeometry;
}

const SPACE_TILE_PITCH = 52; // 44px tile + 8px gap, the measurement fallback
const SPACE_SLACK = 16; // the territory grows this much past the grid's edges

async function measureSpaceTiles(registry: WindowDragRegistry) {
  const ms = await measureRegisteredRefs(spaces(), registry.spaceRefs);
  const pts: { x: number; y: number }[] = [];
  for (const m of ms) {
    if (m && m.pagePosition && isFinite(m.pagePosition.x)) pts.push({ x: m.pagePosition.x, y: m.pagePosition.y });
  }
  return pts;
}

export async function measureSpaceDragGeometry(windowId: WindowId): Promise<SpaceDragGeometry> {
  const registry = dragRegistryForWindow(windowId);
  const [rect, pts] = await Promise.all([
    measureProbeRect(registry.spacesGridRootRef.current, registry.spacesGridProbeRef.current),
    measureSpaceTiles(registry),
  ]);
  return {
    windowId,
    territory: rect,
    grid: deriveGridGeometry(pts, { left: 0, top: 0, colPitch: SPACE_TILE_PITCH, rowPitch: SPACE_TILE_PITCH, cols: 1 }),
  };
}

function insideSlackTerritory(r: DragRect, x: number, y: number): boolean {
  return x >= r.x - SPACE_SLACK && x < r.x + r.w + SPACE_SLACK && y >= r.y - SPACE_SLACK && y < r.y + r.h + SPACE_SLACK;
}

export function hitTestSpaceReorder(geometry: SpaceDragGeometry, x: number, y: number, spaceId: string): number | null {
  if (!geometry.territory) return null;
  if (!insideSlackTerritory(geometry.territory, x, y)) return null;
  const index = gridInsertionIndex(x, y, geometry.grid, spaces().length - 1);
  // dropping back home changes nothing, so the preview stays out of it
  const home = countLeadingStationary(spaces(), (s) => s.id === spaceId);
  return index === home ? null : index;
}

const spaceDragSession = createDragSession<SpaceDragState, SpaceDragGeometry, number | null, undefined>({
  state: spaceDrag,
  position: spaceDragPos,
  measure: (windowId) => measureSpaceDragGeometry(windowId),
  idOf: (drag) => drag.spaceId,
  createState: (windowId, spaceId) => ({ windowId, spaceId, index: null }),
  hitTest: (geometry, point, spaceId) => hitTestSpaceReorder(geometry, point.x, point.y, spaceId),
  updateState: (drag, index) => (index === drag.index ? null : { ...drag, index }),
  drop: (_windowId, spaceId, index) => {
    if (index != null) reorderSpaces(spaceId, index);
  },
});

const spaceDragSource: { current: TrackedDragSource | null } = { current: null };
export function spaceDragTouchHandlers(windowId: WindowId, spaceId: string): TouchProps {
  return dragSourceTouchHandlers(spaceDragSource, windowId, spaceId);
}

export function spaceGridDragHandlers(windowId: WindowId): TouchProps {
  return containerDragHandlers(spaceDragSource, windowId, sessionDragLifecycle(windowId, spaceDragSession));
}

// spaces in their would-be order while a drag hovers a reorder, same model as
// the rows: the mover reinserts at the insertion index and every other tile
// physically shifts around the gap
export function previewOrderSpaces(list: Space[], windowId: WindowId): Space[] {
  const d = spaceDragForWindow(windowId);
  if (!d || d.index == null) return list;
  const mover = list.find((s) => s.id === d.spaceId);
  if (!mover) return list;
  const stationary = list.filter((s) => s.id !== d.spaceId);
  const idx = Math.max(0, Math.min(stationary.length, d.index));
  return [...stationary.slice(0, idx), mover, ...stationary.slice(idx)];
}

export function cleanupWindowDragState(windowId: WindowId) {
  windowDragRegistries.delete(windowId);
  dockDragPreviewCounts.delete(windowId);
  setDockDragActive(windowId, false);
  tabDragSession.retire(windowId);
  spaceDragSession.retire(windowId);
  if (rowDragSource.current?.windowId === windowId) rowDragSource.current = null;
  if (spaceDragSource.current?.windowId === windowId) spaceDragSource.current = null;
}
