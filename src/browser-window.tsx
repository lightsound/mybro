import { batch, cleanup, computed, effect, View, Text, Image, keymap, windowSize } from "nsh";
import { DockArea, TitleBar, type DockAreaLayout, type DockNode, type DockTab, type DockDropIndicator, type DockInfo } from "nsh/base";
import { currentWindow, windows, type WindowRef } from "nsh/desktop";
import {
  tabs, spaces, booted, panelKey, tabIdOf,
  createTab, sleepTab, scheduleSave, newNodeId,
  panelsOptionsForSpace, allGroupsInCenter, centerOf, findGroupOfPanel, updateTab, tabs as tabsSignal,
  switchSpace, touchTabMru, finalizeClosedTab, focusedActiveTabId, zoomTab,
} from "./store";
import { ViewportPanel, TabsPanel, FavoritesPanel, ExtensionsPanel, HistoryPanel, DownloadsPanel, addrRefs, webRefs, tabDragPos, spaceDragPos, CommandPaletteOverlay, viewportHandleDragHandlers } from "./ui";
import type { PageZoomCommand } from "./zoom";
import { requestCloseTab } from "./closeflow";
import { isIncognitoTab } from "./state";
import { claimTabInWindow, windowModels, type BrowserWindowModel, type WindowId } from "./windows";
import { dockDragActiveForWindow, dockDragPreviewEnded, dockDragPreviewStarted, spaceDragForWindow, tabDragForWindow, type DragTargetInfo } from "./dnd";
import type { TabsTree } from "./tree";

// the white island's outer radius. the focus ring is flush with that edge,
// so its corner radius is the same outer radius, not the smaller inner one
const ISLAND_RADIUS = 10;
const WINDOW_PADDING = 4;
const COMPACT_DOCK_WIDTH = 600;

type DockPanelOption = ReturnType<typeof panelsOptionsForSpace>[number];

function dockPanelVisible(key: string, options: DockPanelOption[]): boolean {
  return options.find((panel) => panel.id === key)?.visible ?? true;
}

function dockNodeHasVisiblePanels(node: DockNode | null | undefined, options: DockPanelOption[]): boolean {
  if (!node) return false;
  if (node.type === "tabs") return (node.panels ?? []).some((key) => dockPanelVisible(key, options));
  return (node.children ?? []).some((child) => dockNodeHasVisiblePanels(child, options));
}

function focusAddressBar(tabId: string) {
  const r = addrRefs.get(tabId);
  try { r?.focus?.(); } catch {}
}

export function defaultBrowserWindowLayout(firstPanelKey: string | null): DockAreaLayout {
  const group: DockNode = { type: "tabs", id: newNodeId(), panels: firstPanelKey ? [firstPanelKey] : [], activeIndex: 0 };
  return {
    center: { type: "split", id: newNodeId(), axis: "horizontal", children: [group], sizes: [null] },
    left: {
      layout: {
        type: "split",
        axis: "vertical",
        id: newNodeId(),
        children: [
          { type: "split", id: newNodeId(), axis: "horizontal", children: [{ type: "tabs", id: newNodeId(), panels: ["favorites"], activeIndex: 0 }], sizes: [null] },
          { type: "split", id: newNodeId(), axis: "horizontal", children: [{ type: "tabs", id: newNodeId(), panels: ["tabs"], activeIndex: 0 }], sizes: [null] },
        ],
        sizes: [null, null],
      },
      size: 230,
      open: true,
    },
    bottom: {
      layout: { type: "split", id: newNodeId(), axis: "horizontal", children: [{ type: "tabs", id: newNodeId(), panels: ["history", "downloads", "extensions"], activeIndex: 0 }], sizes: [null] },
      size: 200,
      open: false,
    },
  };
}

function ensureDefaultBrowserWindowLayout(win: BrowserWindowModel): boolean {
  if (win.layout()) return false;
  // first run: build the layout with a fresh tab already inside (favorites don't count — they start asleep)
  const hasNormal = Object.values(tabs()).some((t) => t.kind !== "favorite");
  if (!hasNormal) {
    batch(() => {
      const id = createTab("", { activate: false }, win.id);
      const firstLayout = defaultBrowserWindowLayout(panelKey(id));
      claimTabInWindow(id, win.id);
      win.layout.set(firstLayout);
      updateTab(id, { sleeping: false, lastActiveAt: Date.now() });
    });
  } else {
    win.layout.set(defaultBrowserWindowLayout(null));
  }
  return true;
}

function toolPanelElement(key: string, win: BrowserWindowModel) {
  switch (key) {
    case "tabs": return <TabsPanel window={win} />;
    case "favorites": return <FavoritesPanel window={win} />;
    case "extensions": return <ExtensionsPanel />;
    case "history": return <HistoryPanel window={win} />;
    case "downloads": return <DownloadsPanel window={win} />;
    default: return <Text class="p-4 text-foreground">{key}</Text>;
  }
}

function modelOf(windowId: WindowId): BrowserWindowModel | null {
  return windowModels()[windowId] ?? null;
}

// the center tree's groups and the tracked focus, read together by the
// focused-tab helpers below
function centerGroupsAndFocus(windowId: WindowId) {
  const win = modelOf(windowId);
  return { groups: allGroupsInCenter(win?.layout() ?? null), fg: win?.focusedGroupId() ?? null };
}

export function closeActiveOrSleep(windowId: WindowId) {
  const id = focusedActiveTabId(windowId);
  if (!id) return;
  const t = tabs()[id];
  if (!t) return;
  if (t.kind === "normal") requestCloseTab(id, "keyboard");
  else sleepTab(id); // pinned/favorites: sleep instead of close
}

export function focusAddressBarActive(windowId: WindowId) {
  const id = focusedActiveTabId(windowId);
  if (id) focusAddressBar(id);
}

// the group keyboard tab commands act on: the tracked focused group, else the first
function focusedGroup(windowId: WindowId): TabsTree | null {
  const { groups, fg } = centerGroupsAndFocus(windowId);
  return groups.find((x) => x.id === fg) ?? groups[0] ?? null;
}

// point a group's active panel at `key`: panels may mix tab and tool keys,
// so the index is resolved inside the group's own panel list
function activateGroupKey(windowId: WindowId, groupId: number, key: string) {
  const win = modelOf(windowId);
  const l = win?.layout();
  if (!win || !l) return;
  const copy: DockAreaLayout = JSON.parse(JSON.stringify(l));
  const apply = (node: DockNode | null | undefined) => {
    if (!node) return;
    if (node.type === "tabs" && node.id === groupId) {
      const i = (node.panels ?? []).indexOf(key);
      if (i >= 0) node.activeIndex = i;
    }
    if (node.type === "split") for (const c of node.children ?? []) apply(c);
  };
  apply(copy.center);
  batch(() => {
    win.layout.set(copy);
    win.focusedGroupId.set(groupId);
    const tid = tabIdOf(key);
    if (tid) touchTabMru(tid);
  });
}

function showGroupKey(windowId: WindowId, g: TabsTree, key: string) {
  activateGroupKey(windowId, g.id, key);
  const tid = tabIdOf(key);
  if (tid) updateTab(tid, { lastActiveAt: Date.now() });
}

function nthTab(windowId: WindowId, n: number) {
  const g = focusedGroup(windowId);
  if (!g) return;
  const keys = ((g.panels ?? []) as string[]).filter((k) => tabIdOf(k));
  const key = keys[n - 1] ?? (n === 9 ? keys[keys.length - 1] : null);
  if (key) showGroupKey(windowId, g, key);
}

// ctrl+tab / ctrl+shift+tab: cycle the tab panels of the focused group
function cycleTab(windowId: WindowId, dir: 1 | -1) {
  const g = focusedGroup(windowId);
  if (!g) return;
  const panels = (g.panels ?? []) as string[];
  const keys = panels.filter((k) => tabIdOf(k));
  if (keys.length < 2) return;
  const cur = panels[Math.min(g.activeIndex ?? 0, panels.length - 1)];
  const pos = keys.indexOf(cur);
  const key = keys[(pos < 0 ? 0 : pos + dir + keys.length) % keys.length];
  showGroupKey(windowId, g, key);
}

// ctrl+digit: switch spaces in row order
function nthSpace(windowId: WindowId, n: number) {
  const sps = spaces();
  const s = sps[n - 1] ?? (n === 9 ? sps[sps.length - 1] : undefined);
  if (s) switchSpace(windowId, s.id);
}

// the webview of the focused viewport's active tab, for ⌘[/⌘]/⌘R
function focusedWeb(windowId: WindowId) {
  const id = focusedActiveTabId(windowId);
  return id ? webRefs.get(id) ?? null : null;
}

export function webCommand(windowId: WindowId, cmd: "back" | "forward" | "reload") {
  const w = focusedWeb(windowId);
  if (!w) return;
  if (cmd === "back") w.goBack();
  else if (cmd === "forward") w.goForward();
  else w.reload();
}

export function zoomFocusedTab(windowId: WindowId, command: PageZoomCommand) {
  const id = focusedActiveTabId(windowId);
  if (id) zoomTab(id, command);
}

export function focusedTabIncognito(windowId: WindowId): boolean {
  const id = focusedActiveTabId(windowId);
  return id ? isIncognitoTab(tabs()[id]) : false;
}

export function fillPasswordFocused(windowId: WindowId) {
  // Native incognito handling is deliberately redundant with this chrome-side
  // guard: either layer alone makes fill inert for private tabs.
  if (focusedTabIncognito(windowId)) return;
  focusedWeb(windowId)?.vaultFill();
}

const TOOL_TITLES: Record<string, string> = {
  tabs: "Tabs",
  favorites: "Favorites",
  extensions: "Extensions",
  history: "History",
  downloads: "Downloads",
};

// the browser panel currently active in the focused viewport, if any
export function focusedTabKey(windowId: WindowId): string | null {
  const win = modelOf(windowId);
  const l = win?.layout();
  if (!win || !l) return null;
  for (const g of allGroupsInCenter(l)) {
    if (g.id === win.focusedGroupId()) {
      const key = (g.panels ?? [])[g.activeIndex ?? 0];
      return key && key.startsWith("tab:") ? key : null;
    }
  }
  return null;
}

function browserWindowContentWidth(nshWindow: WindowRef): number | null {
  const width = nshWindow.state()?.contentBounds.size.width;
  if (width != null) return width;
  return windows().length > 1 ? null : windowSize().width;
}

type BrowserWindowContext = {
  id: WindowId;
  nshWindow: WindowRef;
  model: BrowserWindowModel;
};

function GripPill(props: { testID: string }) {
  return (
    <View
      testID={props.testID}
      class="bg-muted-foreground/45"
      style={{ width: 28, height: 3, borderRadius: 2, pointerEvents: "none" }}
    />
  );
}

// the drag follower's icon: the page's favicon, its host's /favicon.ico
// convention, or a letter — mirroring the favorites grid, minus the title
function DragIcon(props: { tabId: string }) {
  const t = () => tabsSignal()[props.tabId];
  const src = () => {
    const x = t();
    if (!x) return "";
    if (x.favicon) return x.favicon;
    try { return new URL(x.url).origin + "/favicon.ico"; } catch { return ""; }
  };
  const letter = () => {
    const x = t();
    if (!x) return "?";
    try { return new URL(x.url).hostname.replace(/^www\./, "").charAt(0).toUpperCase() || "?"; } catch { return "?"; }
  };
  if (!src()) {
    return (
      <View class="items-center justify-center bg-muted" style={{ width: 20, height: 20, borderRadius: 4 }}>
        <Text class="text-xs text-muted-foreground">{letter()}</Text>
      </View>
    );
  }
  return <Image src={src()} style={{ width: 20, height: 20, borderRadius: 4 }} />;
}

// the drop-zone glyph of a tab drag target: direction arrows for the split
// zones, a star for the favorites strip, the join disc otherwise
const DRAG_TARGET_GLYPHS: Record<string, string> = {
  left: "◀",
  right: "▶",
  top: "▲",
  bottom: "▼",
  favorite: "★",
};

function dragTargetGlyph(kind: string): string {
  return DRAG_TARGET_GLYPHS[kind] ?? "⊕";
}

// the drop highlight's exact frame inside the viewport: the target exists
// only while the pointer is over a zone, which the enclosing If establishes
function TabDropHighlight(props: { target: () => DragTargetInfo }) {
  const rect = () => props.target().rect;
  return (
    <View
      class="absolute border-2 border-primary rounded-lg"
      style={{
        left: rect().x,
        top: rect().y,
        width: rect().w,
        height: rect().h,
        backgroundColor: "rgba(59,130,246,0.15)",
      }}
    >
      <View class="flex-1 items-center justify-center">
        <View class="w-10 h-10 rounded-full bg-primary/80 items-center justify-center">
          <Text class="text-base text-primary-foreground">{dragTargetGlyph(props.target().kind)}</Text>
        </View>
      </View>
    </View>
  );
}

// tab drag overlay: drop highlight + pointer-following preview (hit-test excluded)
function TabDragOverlay(props: { windowId: WindowId }) {
  const ownTabDrag = () => tabDragForWindow(props.windowId);
  return (
    <If when={ownTabDrag() != null}>
      <View class="absolute inset-0" style={{ zIndex: 999, pointerEvents: "none" }}>
        <If when={ownTabDrag()?.target ?? null}>
          {(target) => <TabDropHighlight target={target} />}
        </If>
        <View
          class="absolute items-center justify-center rounded-md bg-popover border border-border"
          style={{
            left: tabDragPos().x,
            top: tabDragPos().y,
            width: 28, height: 28,
            pointerEvents: "none",
          }}
        >
          <DragIcon tabId={ownTabDrag()?.tabId ?? ""} />
        </View>
      </View>
    </If>
  );
}

// space drag overlay: the same pointer-following chip as the tab drag's,
// carrying the space's icon (hit-test excluded)
function SpaceDragOverlay(props: { windowId: WindowId }) {
  const ownSpaceDrag = () => spaceDragForWindow(props.windowId);
  return (
    <If when={ownSpaceDrag() != null}>
      <View class="absolute inset-0" style={{ zIndex: 999, pointerEvents: "none" }}>
        <View
          class="absolute items-center justify-center rounded-md bg-popover border border-border"
          style={{
            left: spaceDragPos().x,
            top: spaceDragPos().y,
            width: 28, height: 28,
            pointerEvents: "none",
          }}
        >
          <Text class="text-sm">{spaces().find((s) => s.id === ownSpaceDrag()?.spaceId)?.icon ?? ""}</Text>
        </View>
      </View>
    </If>
  );
}

function bindBrowserWindowKeymap(ctx: BrowserWindowContext): () => void {
  const digits: Record<string, () => void> = {};
  for (let i = 1; i <= 9; i++) {
    digits[`mod+${i}`] = () => nthTab(ctx.id, i);
    digits[`ctrl+${i}`] = () => nthSpace(ctx.id, i);
  }
  return keymap.bind({
    "mod+l": () => focusAddressBarActive(ctx.id),
    "mod+w": () => closeActiveOrSleep(ctx.id),
    "ctrl+tab": () => cycleTab(ctx.id, 1),
    "ctrl+shift+tab": () => cycleTab(ctx.id, -1),
    "mod+[": () => webCommand(ctx.id, "back"),
    "mod+]": () => webCommand(ctx.id, "forward"),
    "mod+r": () => webCommand(ctx.id, "reload"),
    "mod+plus": () => zoomFocusedTab(ctx.id, "in"),
    "mod+minus": () => zoomFocusedTab(ctx.id, "out"),
    "mod+0": () => zoomFocusedTab(ctx.id, "reset"),
    ...digits,
  }, { scope: "window" });
}

// point a browser panel's group at the panel being pressed: the press target
// is inside exactly one center group, which becomes the focused one
function focusGroupOfPanelKey(ctx: BrowserWindowContext, key: string) {
  const l = ctx.model.layout();
  if (!l) return;
  for (const g of allGroupsInCenter(l)) {
    if ((g.panels ?? []).includes(key)) { ctx.model.focusedGroupId.set(g.id); break; }
  }
}

// a browser panel's group is focused when the group that contains it in
// the center tree is the tracked focused group. read inside JSX expressions:
// component bodies themselves are not reactive in NSH
function panelInFocusedGroup(ctx: BrowserWindowContext, key: string): boolean {
  const l = ctx.model.layout();
  const fg = ctx.model.focusedGroupId();
  if (!l || fg == null) return false;
  return findGroupOfPanel(centerOf(l), key)?.id === fg;
}

function renderBrowserPanel(ctx: BrowserWindowContext, panel: { id: string }) {
  const key = panel.id;
  const tid = tabIdOf(key);
  const inner = tid ? <ViewportPanel tabId={tid} window={ctx.model} /> : toolPanelElement(key, ctx.model);
  return (
    <View
      class="flex-1 flex-col"
      style={{ backgroundColor: "#ccd5e0", position: "relative" }}
      onTouchStart={() => {
        if (!tid) return;
        focusGroupOfPanelKey(ctx, key);
      }}
    >
      {inner}
      {/* lower three sides of the focused island's ring — the tab bar's
          toolbar strip draws the top cap; both fragments live inside the
          group's own layout, so resizing moves them in the same frame with
          no measuring and no lag */}
      <View
        class="absolute inset-0"
        testID={tid ? "focus-ring-sides" : undefined}
        style={{
          borderLeftWidth: 2,
          borderRightWidth: 2,
          borderBottomWidth: 2,
          borderColor: tid && panelInFocusedGroup(ctx, key) ? "#3b82f6" : "transparent",
          borderBottomLeftRadius: ISLAND_RADIUS,
          borderBottomRightRadius: ISLAND_RADIUS,
          pointerEvents: "none",
        }}
      />
    </View>
  );
}

function renderBrowserTab(ctx: BrowserWindowContext, tab: DockTab) {
  const key = tab.panel;
  const tid = tabIdOf(key);
  // browser panels never show horizontal tab ui — the vertical tab list is
  // their ui — but the first one keeps a zero-width twelve-point spacer so
  // the tab bar row itself remains as the island's top inset. tool panels
  // get a slim grab strip with a small visible grip
  if (tid) {
    if (tab.index !== 0) return <View style={{ width: 0, height: 0, overflow: "hidden" }} />;
    return <View style={{ height: 12, width: 0, backgroundColor: "transparent" }} />;
  }
  return <ToolGripStrip windowId={ctx.id} panel={tab.panel} />;
}

// the browser group's toolbar is empty chrome, but unlike a tab it grows
// into the whole width the zero-width tabs leave in the bar. that makes it
// both the browser handle and the one place inside DockArea's own layout
// that can draw the ring's top cap without measuring
function renderBrowserToolbar(ctx: BrowserWindowContext, tab: DockTab) {
  const tid = tabIdOf(tab.panel);
  if (!tid) return <View style={{ width: 0, height: 0 }} />;
  return (
    <View
      testID="focus-ring-cap"
      {...viewportHandleDragHandlers(ctx.id, tid, () => ctx.model.selectedTabIds())}
      onPress={() => ctx.model.focusedGroupId.set(tab.group)}
      class="items-center justify-center"
      style={{
        height: 12,
        borderTopWidth: 2,
        borderLeftWidth: 2,
        borderRightWidth: 2,
        borderColor: ctx.model.focusedGroupId() === tab.group ? "#3b82f6" : "transparent",
        borderTopLeftRadius: ISLAND_RADIUS,
        borderTopRightRadius: ISLAND_RADIUS,
        cursor: "grab",
      }}
    >
      <GripPill testID={`win:${ctx.id}:browser-grip`} />
    </View>
  );
}

function browserPanelTitle(key: string): string {
  const tid = tabIdOf(key);
  if (!tid) return TOOL_TITLES[key] ?? key;
  const t = tabs()[tid];
  return t ? (t.title || t.url || "New tab") : "?";
}

function renderBrowserDragPreview(ctx: BrowserWindowContext, tab: DockTab) {
  // the preview exists exactly while the native dock drag does: its render
  // scope is the only JS-observable drag lifecycle (see dnd.ts)
  dockDragPreviewStarted(ctx.id);
  cleanup(() => dockDragPreviewEnded(ctx.id));
  return (
    <View class="px-3 py-1.5 rounded-lg bg-popover border border-border opacity-90">
      <Text class="text-xs text-popover-foreground" style={{ numberOfLines: 1 }}>
        {browserPanelTitle(tab.panel)}
      </Text>
    </View>
  );
}

function renderBrowserDropIndicator(ind: DockDropIndicator) {
  const arrow =
    ind.side === "left" ? "◀" :
    ind.side === "right" ? "▶" :
    ind.side === "top" ? "▲" :
    ind.side === "bottom" ? "▼" : "⊕";
  return (
    <View class="flex-1 items-center justify-center">
      <View class="w-10 h-10 rounded-full bg-primary/80 items-center justify-center" style={{ cursor: "grabbing" }}>
        <Text class="text-base text-primary-foreground">{arrow}</Text>
      </View>
    </View>
  );
}

function titleStrip(testID: string) {
  return (
    <TitleBar testID={testID}>
      <View class="flex-1 flex-row items-start pl-1 h-8" style={{ paddingTop: WINDOW_PADDING }}>
        <Text class="text-xs font-semibold text-muted-foreground">MyBro</Text>
      </View>
    </TitleBar>
  );
}

function renderBrowserDock(dock: DockInfo) {
  if (dock.placement !== "left") return <View style={{ width: 0, height: 0 }} />;
  return titleStrip("traffic-light-titlebar");
}

// the dock's own activation is already a focus signal: mark the tab most
// recently used and move the tracked focus onto the group hosting it
function noteDockPanelActivated(ctx: BrowserWindowContext, panel: string) {
  const tid = tabIdOf(panel);
  if (!tid) return;
  batch(() => {
    touchTabMru(tid);
    updateTab(tid, { lastActiveAt: Date.now() });
    focusGroupOfPanelKey(ctx, panel);
  });
}

// if we removed it for sleep, the entity is already marked sleeping — keep it.
// otherwise the user closed it via the dock UI: delete the entity (normal
// tabs only), treating pinned/favorite removal as sleep.
function noteDockPanelRemoved(panel: string) {
  const tid = tabIdOf(panel);
  if (!tid) return;
  const t = tabs()[tid];
  if (!t || t.sleeping) return;
  if (t.kind === "normal") {
    // same end state as closeTab: the dock closed it, so ⇧⌘T must know
    finalizeClosedTab(tid);
  } else {
    sleepTab(tid);
  }
}

function ToolGripStrip(props: { windowId: WindowId; panel: string }) {
  return (
    <View
      testID={`win:${props.windowId}:tool-strip:${props.panel}`}
      accessibilityLabel={TOOL_TITLES[props.panel] ?? props.panel}
      class="items-center justify-center"
      style={{ height: 12, width: 60, backgroundColor: "transparent", cursor: "grab" }}
    >
      <GripPill testID={`win:${props.windowId}:tool-grip:${props.panel}`} />
    </View>
  );
}

export function BrowserWindow(props: { windowId: WindowId }) {
  const nshWindow = currentWindow();
  const model = modelOf(props.windowId);
  if (!model) throw new Error(`mybro: browser window '${props.windowId}' is not registered`);
  const ctx: BrowserWindowContext = { id: props.windowId, nshWindow, model };
  const ownTabDrag = () => tabDragForWindow(ctx.id);
  const ownSpaceDrag = () => spaceDragForWindow(ctx.id);
  const windowPanelsOptions = computed(() => panelsOptionsForSpace(ctx.model.activeSpaceId()));
  const dockDragging = () => dockDragActiveForWindow(ctx.id);

  effect(() => {
    const unbind = bindBrowserWindowKeymap(ctx);
    return () => unbind();
  });

  effect(() => {
    if (!booted() || ctx.model.closing || windowModels()[ctx.id] !== ctx.model) return;
    ensureDefaultBrowserWindowLayout(ctx.model);
    scheduleSave();
  });

  // islands: every panel floats on a muted canvas, so each rounded surface
  // reads as its own area (the jetbrains islands separation)
  const dockAreaCompact = () => {
    const width = browserWindowContentWidth(ctx.nshWindow);
    return width != null && width - WINDOW_PADDING * 2 < COMPACT_DOCK_WIDTH;
  };

  const leftDockCoversControls = () => {
    const left = ctx.model.layout()?.left;
    return !dockAreaCompact() && left?.open !== false && dockNodeHasVisiblePanels(left?.layout, windowPanelsOptions());
  };

  return (
    <View class="size-full" style={{ cursor: dockDragging() ? "grabbing" : "default" }}>
    <View class="flex-1" style={{ padding: WINDOW_PADDING, backgroundColor: "#ccd5e0" }}>
    <If when={!leftDockCoversControls()}>
      {titleStrip("window-titlebar")}
    </If>
    <View class="flex-1" style={{ minHeight: 0 }}>
    <If
      when={booted() && !!ctx.model.layout()}
      else={
        <View class="flex-1 items-center justify-center bg-background">
          <Text class="text-muted-foreground">MyBro starting…</Text>
        </View>
      }
    >
    <DockArea
      class="size-full"
      layout={ctx.model.layout()}
      panels={windowPanelsOptions()}
      onLayoutChange={(e) => {
        ctx.model.layout.set(e.layout);
        scheduleSave();
      }}
      onPanelActiveChange={({ panel, active }) => {
        if (!active) return;
        noteDockPanelActivated(ctx, panel);
      }}
      onPanelRemove={({ panel }) => noteDockPanelRemoved(panel)}
      handleClass="bg-transparent"
      tabBarClass="flex-row bg-transparent"
      groupStyle={{ margin: 4, borderRadius: ISLAND_RADIUS, backgroundColor: "#ffffff", overflow: "hidden" }}
      tabClass=""
      dropIndicatorClass="bg-primary/15 border-2 border-primary rounded-lg"
      renderDropIndicator={renderBrowserDropIndicator}
      renderDragPreview={(tab) => renderBrowserDragPreview(ctx, tab)}
      renderTab={(tab) => renderBrowserTab(ctx, tab)}
      renderToolbar={(tab) => renderBrowserToolbar(ctx, tab)}
      renderDock={renderBrowserDock}
      renderPanel={(panel) => renderBrowserPanel(ctx, panel)}
    />
    </If>
    </View>
    </View>
    {/* cursor blanket: a transparent layer that keeps the cursor grabbing across every panel
        boundary (web contents, inputs and buttons would otherwise win cursor resolution) */}
    <If when={dockDragging() || ownTabDrag() != null || ownSpaceDrag() != null}>
      <View class="absolute inset-0" style={{ zIndex: 998, cursor: "grabbing" }} />
    </If>
    <CommandPaletteOverlay window={ctx.model} />
    <TabDragOverlay windowId={ctx.id} />
    <SpaceDragOverlay windowId={ctx.id} />
    </View>
  );
}
