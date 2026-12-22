// the vertical tabs panel: spaces row, pinned/normal sections, row interactions.
import { signal, View, Text, Scroll, Image, Clipboard, type AuxClickEvent } from "nsh";
import { Menu, type MenuItem } from "nsh/desktop";
import { AlertDialog, Button } from "nsh/base";
import type { TabKind } from "../store";
import {
  tabs, spaces, activateTab, sleepTab, tabOnScreen,
  switchSpace, createSpace, moveTabToGroup, targetGroupId, createTabsBelow, urlsOfClipboardText,
  togglePin, duplicateTab, addFavorite, renameSpace, setSpaceIcon, deleteSpace,
} from "../store";
import { closeOthers, requestCloseTab } from "../closeflow";
import {
  rowDragHandlers, rowDragTouchHandlers, dragMovers, previewOrder, registerRef,
  spaceDragTouchHandlers, spaceGridDragHandlers, previewOrderSpaces,
  dragRegistryForWindow, tabDragForWindow, spaceDragForWindow,
} from "../dnd";
import { selectRangeTo, tabRowOwnershipState } from "../uistate";
import { mediaPlayingTabs, mutedTabs, toggleTabMuted } from "../media";
import { cleanLinkUrl } from "../linkclean";
import { webRefs } from "./viewport";
import type { BrowserWindowModel } from "../windows";


// the placeholder gap for an incoming tab, rendered as the row it would
// row favicon: the stored one, the host's /favicon.ico convention as in
// favorites, else the host's initial — sleeping rows keep their identity
function RowIcon(props: { tab: any }) {
  const src = () => {
    const x = props.tab;
    if (!x) return "";
    if (x.favicon) return x.favicon;
    try { return new URL(x.url).origin + "/favicon.ico"; } catch { return ""; }
  };
  const letter = () => {
    try { return new URL(props.tab?.url ?? "").hostname.replace(/^www\./, "").charAt(0).toUpperCase() || ""; } catch { return ""; }
  };
  return (
    <If
      when={!!src()}
      else={(
        <If
          when={!!letter()}
          else={<View style={{ width: 14, height: 14 }} />}
        >
          <View class="items-center justify-center bg-muted" style={{ width: 14, height: 14, borderRadius: 2 }}>
            <Text style={{ fontSize: 9 }} class="text-muted-foreground">{letter()}</Text>
          </View>
        </If>
      )}
    >
      <Image src={src()} style={{ width: 14, height: 14, borderRadius: 2 }} />
    </If>
  );
}

// become: icon and title, ghosted — no refs, no gestures
function PhantomRow(props: { sourceId?: string; window: BrowserWindowModel }) {
  const dt = () => {
    if (props.sourceId) return tabs()[props.sourceId];
    const d = tabDragForWindow(props.window.id);
    return d ? tabs()[d.tabId] : null;
  };
  const initial = dt();
  if (!initial) return <View />;
  const tt = () => dt() ?? initial;
  return (
    <View class="flex-row items-center gap-1.5 px-2 py-1 rounded bg-primary/10 opacity-50">
      <RowIcon tab={tt()} />
      <Text class="flex-1 text-sm text-foreground" style={{ numberOfLines: 1 }}>
        {tt().title || tt().url || "New tab"}
      </Text>
    </View>
  );
}

// the context menu's clipboard rows: plain urls copy exact because they feed
// the paste-expansion transfer workflow, while markdown rows are sharing copy
// and carry the cleaned url (a no-op pass-through for non-web tabs)
async function copyTabs(ids: string[], markdown: boolean) {
  const text = ids
    .map((id) => {
      const t = tabs()[id];
      if (!t?.url) return "";
      return markdown ? `- [${t.title || t.url}](${cleanLinkUrl(t.url)})` : t.url;
    })
    .filter(Boolean)
    .join("\n");
  if (text) await Clipboard.writeText(text);
}

function clipboardMenuItems(n: number, ids: string[], pasteCount: number, pasteBelow: () => void): MenuItem[] {
  return [
    { label: n > 1 ? `Copy ${n} URLs` : "Copy URL", onSelect: () => copyTabs(ids, false) },
    { label: n > 1 ? `Copy ${n} as Markdown` : "Copy as Markdown", onSelect: () => copyTabs(ids, true) },
    { label: "Paste Copied URLs Below", disabled: pasteCount === 0, onSelect: pasteBelow },
  ];
}

// pin flips the whole kept set between the normal and pinned sections;
// the label follows the right-clicked row's kind
function pinMenuItem(n: number, ids: string[], kind: TabKind | undefined, win: BrowserWindowModel): MenuItem {
  const unpin = kind === "pinned";
  return {
    label: n > 1 ? `${unpin ? "Unpin" : "Pin"} ${n} Tabs` : unpin ? "Unpin Tab" : "Pin Tab",
    onSelect: () => {
      for (const id of ids) {
        const t = tabs()[id];
        if (t && (unpin ? t.kind === "pinned" : t.kind === "normal")) togglePin(id);
      }
      win.selectedTabIds.set(new Set());
    },
  };
}

// bookmark the rows' urls without turning their tabs into favorites; the
// store's url dedupe keeps repeat or overlapping multi-selections single
function addFavoritesMenuItem(ids: string[]): MenuItem {
  const rows = ids.flatMap((id) => {
    const t = tabs()[id];
    return t?.url ? [t] : [];
  });
  return {
    label: rows.length > 1 ? `Add ${rows.length} to Favorites` : "Add to Favorites",
    disabled: rows.length === 0,
    onSelect: () => {
      for (const t of rows) addFavorite(t.url, t.title);
    },
  };
}

function muteMenuItem(tabId: string): MenuItem {
  const muted = mutedTabs().has(tabId);
  return {
    label: muted ? "Unmute Tab" : "Mute Tab",
    onSelect: () => toggleTabMuted(tabId, webRefs.get(tabId)),
  };
}

// sleep and close: normal rows also get Close; anything else only sleeps
function sleepCloseItems(n: number, ids: string[], tabId: string, kind: TabKind | undefined, win: BrowserWindowModel): MenuItem[] {
  const sleep: MenuItem = n > 1
    ? { label: `Sleep ${n} Tabs`, onSelect: () => { for (const id of ids) sleepTab(id); win.selectedTabIds.set(new Set()); } }
    : { label: "Sleep", onSelect: () => sleepTab(tabId) };
  if (kind !== "normal") return [sleep];
  return [sleep, { label: "Close", destructive: true, onSelect: () => requestCloseTab(tabId, "context-menu") }];
}

// closes the window active space's normal tabs outside the kept set, when any exist
function closeOthersItems(n: number, ids: string[], hasOtherNormals: boolean, win: BrowserWindowModel): MenuItem[] {
  if (!hasOtherNormals) return [];
  return [{
    label: n > 1 ? "Close Unselected Tabs" : "Close Other Tabs",
    destructive: true,
    onSelect: () => { closeOthers(new Set(ids), "close-others", win.activeSpaceId()); win.selectedTabIds.set(new Set()); },
  }];
}

function incognitoPrefix(tt: { incognito?: boolean }): string {
  return tt.incognito ? "🕵️ " : "";
}

function toggleSelectedRow(win: BrowserWindowModel, tabId: string) {
  const s = new Set(win.selectedTabIds());
  if (s.has(tabId)) s.delete(tabId);
  else s.add(tabId);
  win.selectedTabIds.set(s);
}

function moveRowToFocusedGroup(win: BrowserWindowModel, tabId: string) {
  const g = targetGroupId(win.id);
  if (g != null) moveTabToGroup(tabId, win.id, g);
}

function pressRowTitle(win: BrowserWindowModel, tabId: string, e: any) {
  if (e?.modifiers?.shift) {
    selectRangeTo(win, tabId);
  } else if (e?.modifiers?.platform) {
    toggleSelectedRow(win, tabId);
    win.selectionAnchor.set(tabId);
  } else if (e?.modifiers?.alt) {
    moveRowToFocusedGroup(win, tabId);
  } else {
    win.selectedTabIds.set(new Set());
    win.selectionAnchor.set(tabId);
    activateTab(tabId, win.id);
  }
}

// middle-click matches the product's row actions: close a normal tab through
// close protection, sleep a persistent pinned/favorite one. other aux buttons
// (right/back/forward/platform extras) are deliberately inert here.
function auxClickRow(tabId: string, e: AuxClickEvent) {
  if (e.button !== "middle") return;
  const t = tabs()[tabId];
  if (!t) return;
  if (t.kind === "normal") requestCloseTab(tabId, "tab-button");
  else sleepTab(tabId);
}

// the row's context menu assembles from the live selection, the clipboard's
// paste-expansion urls and the window active space's close-others candidates.
// a right-clicked row joins the selection when none is
async function openTabRowMenu(win: BrowserWindowModel, tabId: string, e: any) {
  if (!win.selectedTabIds().has(tabId) && win.selectedTabIds().size === 0) {
    win.selectedTabIds.set(new Set([tabId]));
  }
  const ids = [...(win.selectedTabIds().has(tabId) ? win.selectedTabIds() : [tabId])];
  const n = Math.max(1, ids.length);
  const kind = tabs()[tabId]?.kind;
  const clip = (await Clipboard.readText()) ?? "";
  const pasteCount = urlsOfClipboardText(clip).length;
  // "other tabs" are the window active space's normal tabs outside the kept set;
  // pinned and favorite tabs are never touched
  const hasOtherNormals = Object.values(tabs()).some(
    (t) => t.kind === "normal" && t.spaceId === win.activeSpaceId() && !ids.includes(t.id)
  );
  const pasteBelow = async () => {
    const text = await Clipboard.readText();
    if (!text) return;
    const urls = urlsOfClipboardText(text);
    if (urls.length) createTabsBelow(urls, tabId, win.id);
  };
  Menu.popup([
    ...clipboardMenuItems(n, ids, pasteCount, pasteBelow),
    { type: "separator" },
    pinMenuItem(n, ids, kind, win),
    muteMenuItem(tabId),
    addFavoritesMenuItem(ids),
    { label: "Duplicate Tab", onSelect: () => duplicateTab(tabId) },
    ...sleepCloseItems(n, ids, tabId, kind, win),
    ...closeOthersItems(n, ids, hasOtherNormals, win),
  ], e?.pagePosition);
}

// the row's state class: selection outranks mere on-screen presence, and a
// drag-dimmed row outranks the sleeping ghost
function rowStateClass(sel: boolean, onScreen: boolean, dimmed: boolean, sleeping: boolean): string {
  const bg = sel ? "bg-primary/20 " : onScreen ? "bg-primary/10 " : "hover:bg-muted ";
  const opacity = dimmed ? "opacity-30 " : sleeping ? "opacity-50" : "";
  return "flex-row items-center gap-1.5 px-2 py-1 rounded " + bg + opacity;
}

// status glyphs ahead of the title: private, asleep, playing, muted
function rowTitlePrefix(tt: any, tabId: string): string {
  return incognitoPrefix(tt) +
    (tt.sleeping ? "💤 " : "") +
    (mediaPlayingTabs().has(tabId) ? "▶ " : "") +
    (mutedTabs().has(tabId) ? "🔇 " : "");
}

function TabRow(props: { tabId: string; window: BrowserWindowModel }) {
  const win = props.window;
  const t = () => tabs()[props.tabId];
  const initial = t();
  if (!initial) return <View />;
  const tt = () => t() ?? initial;
  const sel = () => win.selectedTabIds().has(props.tabId);
  const ownedElsewhere = () => tabRowOwnershipState(props.tabId, win.id) === "owned-elsewhere";
  // rows the drag would move render dimmed in the preview: they stay in the
  // list as the placeholder gap, the floating overlay carries the real one
  const dimmed = () => {
    const d = tabDragForWindow(win.id);
    if (!d) return false;
    return dragMovers(d).has(props.tabId);
  };

  const openMenu = (e: any) => void openTabRowMenu(win, props.tabId, e);

  const hovered = signal(false);
  const onScreen = () => tabOnScreen(props.tabId, win.id);
  return (
    <View
      class={rowStateClass(sel(), onScreen(), dimmed(), tt().sleeping)}
      style={{ cursor: "default" }}
      {...rowDragTouchHandlers(win.id, props.tabId)}
      onContextMenu={openMenu}
      onAuxClick={(e) => auxClickRow(props.tabId, e)}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      ref={registerRef(dragRegistryForWindow(win.id).rowRefs, props.tabId)}
    >
      <RowIcon tab={tt()} />
      <View class="flex-1" testID={`win:${win.id}:tab-row:${props.tabId}`} onPress={(e) => pressRowTitle(win, props.tabId, e)}>
        <Text class="flex-1 text-sm text-foreground" style={{ numberOfLines: 1 }}>
          {rowTitlePrefix(tt(), props.tabId)}
          {tt().title || tt().url || "New tab"}
        </Text>
      </View>
      <If when={ownedElsewhere()}>
        <Text class="text-xs text-muted-foreground" testID="owned-elsewhere-indicator">⇥</Text>
      </If>
      {tt().kind === "normal" && hovered() && (
        <Button
          onPress={() => sleepTab(props.tabId)}
          class="px-1 rounded hover:bg-background"
          accessibilityLabel="Sleep tab"
        >
          <Text class="text-xs text-muted-foreground">💤</Text>
        </Button>
      )}
      {tt().kind === "normal" && hovered() && (
        <Button
          onPress={() => requestCloseTab(props.tabId, "tab-button")}
          class="px-1 rounded hover:bg-background"
          accessibilityLabel="Close tab"
        >
          <Text class="text-xs text-muted-foreground">×</Text>
        </Button>
      )}
    </View>
  );
}

function tabListRowKey(t: any): string {
  return t.__phantom ? `phantom:${t.sourceId}` : t.id;
}

function tabListRow(t: () => any, win: BrowserWindowModel) {
  const row = t();
  return row.__phantom ? <PhantomRow sourceId={row.sourceId} window={win} /> : <TabRow tabId={row.id} window={win} />;
}

// spaces row tile: same tile language as the favorites grid — the active
// space sits at the strong end of the one monotonic scale, hover one step
// below it, nothing on top of the active tile (same as the rows)
const SPACE_TILE_H = 44;

async function promptSpaceText(title: string, initial: string, actionLabel: string): Promise<string | null> {
  const result = await AlertDialog.show({
    title,
    input: { defaultValue: initial, selectTextOnFocus: true, required: true },
    actions: [
      { label: "Cancel", id: "cancel", role: "cancel" },
      { label: actionLabel, id: "save", role: "default" },
    ],
    closeOnEscape: true,
  });
  if (result.action !== "save" || typeof result.value !== "string") return null;
  const trimmed = result.value.trim();
  return trimmed || null;
}

function promptSpaceValue(title: string, initial: string, actionLabel: string, apply: (value: string) => void) {
  void promptSpaceText(title, initial, actionLabel).then((value) => {
    if (value) apply(value);
  });
}

async function confirmDeleteSpace(space: { id: string; name: string }) {
  const result = await AlertDialog.show({
    title: `Delete “${space.name}”?`,
    description: "Its pinned and normal tabs move to an adjacent space, or a new Main space when none remains. Favorites are unchanged.",
    actions: [
      { label: "Cancel", id: "cancel", role: "cancel" },
      { label: "Delete Space", id: "delete", role: "destructive" },
    ],
    closeOnEscape: true,
  });
  if (result.action === "delete") deleteSpace(space.id);
}

function SpaceTile(props: { spaceId: string; window: BrowserWindowModel }) {
  const win = props.window;
  const s = () => spaces().find((x) => x.id === props.spaceId);
  const dimmed = () => spaceDragForWindow(win.id)?.spaceId === props.spaceId;
  const openMenu = (e: any) => {
    const sp = s();
    if (!sp) return;
    Menu.popup([
      {
        label: "Rename Space…",
        onSelect: () => promptSpaceValue("Rename Space", sp.name, "Rename", (name) => renameSpace(sp.id, name)),
      },
      {
        label: "Change Icon…",
        onSelect: () => promptSpaceValue("Change Space Icon", sp.icon, "Change", (icon) => setSpaceIcon(sp.id, icon)),
      },
      { type: "separator" },
      { label: "Delete Space", destructive: true, onSelect: () => void confirmDeleteSpace(sp) },
    ], e?.pagePosition);
  };
  return (
    <View
      ref={registerRef(dragRegistryForWindow(win.id).spaceRefs, props.spaceId)}
      {...spaceDragTouchHandlers(win.id, props.spaceId)}
      onContextMenu={openMenu}
      class={dimmed() ? "opacity-30" : ""}
    >
      <Button
        onPress={() => switchSpace(win.id, props.spaceId)}
        class={
          "flex-col items-center justify-center rounded-xl " +
          (props.spaceId === win.activeSpaceId() ? "bg-primary/20" : "bg-muted hover:bg-primary/10")
        }
        style={{ width: "100%", height: SPACE_TILE_H }}
        testID="space-tile"
        accessibilityLabel={s()?.name ?? ""}
      >
        <Text class="text-lg">{s()?.icon}</Text>
      </Button>
    </View>
  );
}

export function TabsPanel(props: { window: BrowserWindowModel }) {
  const win = props.window;
  const listDragHandlers = rowDragHandlers(win.id, () => win.selectedTabIds());
  const spacesDragHandlers = spaceGridDragHandlers(win.id);
  const pinned = () =>
    Object.values(tabs())
      .filter((t) => t.kind === "pinned" && t.spaceId === win.activeSpaceId())
      .sort((a, b) => a.order - b.order);
  const normals = () =>
    Object.values(tabs())
      .filter((t) => t.kind === "normal" && t.spaceId === win.activeSpaceId())
      .sort((a, b) => a.order - b.order);
  return (
    <View class="flex-1 flex-col bg-background" style={{ overflow: "hidden" }}>
      {/* spaces: a wrap grid like the favorites panel — tiles fill the row
          edge to edge and reorder by drag, the + trails as the last cell */}
      <View
        class="gap-2 px-3 pt-2 pb-1"
        style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(44px, 1fr))", position: "relative" }}
        panActivation={{ activeOffsetX: 4, activeOffsetY: 4 }}
        {...spacesDragHandlers}
        ref={(r) => { dragRegistryForWindow(win.id).spacesGridRootRef.current = r; }}
        testID="spaces-grid"
      >
        <Each of={previewOrderSpaces(spaces(), win.id)} key={(s) => s.id}>
          {(s) => <SpaceTile spaceId={s().id} window={win} />}
        </Each>
        <Button
          onPress={() => createSpace(`Space ${spaces().length + 1}`, "✨")}
          class="flex-col items-center justify-center rounded-xl hover:bg-muted"
          style={{ width: "100%", height: SPACE_TILE_H }}
          testID="new-space"
          accessibilityLabel="New space"
        >
          <Text class="text-sm text-muted-foreground">+</Text>
        </Button>
        {/* probe for the drag territory measurement: sizes come out NaN from
            measure(), so the grid rect is (probe position - root position) */}
        <View
          ref={(r) => { dragRegistryForWindow(win.id).spacesGridProbeRef.current = r; }}
          class="absolute"
          style={{ right: 0, bottom: 0, width: 1, height: 1, opacity: 0, pointerEvents: "none" }}
        />
      </View>
      <Scroll
        class="flex-1"
        onContextMenu={async (e) => {
          const clip = (await Clipboard.readText()) ?? "";
          const pasteCount = urlsOfClipboardText(clip).length;
          Menu.popup([
            {
              label: "Paste Copied URLs",
              disabled: pasteCount === 0,
              onSelect: async () => {
                const urls = urlsOfClipboardText(clip);
                if (urls.length) createTabsBelow(urls, null, win.id);
              },
            },
          ], e?.pagePosition);
        }}
      >
        <View class="flex-col gap-0.5 p-1" panActivation={{ activeOffsetX: 4, activeOffsetY: 4 }} {...listDragHandlers}>
          {pinned().length > 0 && (
            <View class="flex-col gap-0.5">
              <Text class="px-2 pt-1 text-xs text-muted-foreground">Pinned</Text>
              <Each of={previewOrder(pinned(), "pinned", win.id)} key={tabListRowKey}>
                {(t) => tabListRow(t, win)}
              </Each>
              <View class="h-px bg-border my-1" />
            </View>
          )}
          <Each of={previewOrder(normals(), "normal", win.id)} key={tabListRowKey}>
            {(t) => tabListRow(t, win)}
          </Each>
        </View>
      </Scroll>
    </View>
  );
}
