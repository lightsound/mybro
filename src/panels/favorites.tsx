// the favorites panel: the wrap grid of favorite-site icons.
// hostOf helper shared by the favicon fallback
import { signal, View, Text, Scroll, Image } from "nsh";
import { faviconSrcFor } from "../favicon";
import { Button } from "nsh/base";
import { Menu } from "nsh/desktop";
import { tabs, activateTab, tabOnScreen, removeFavorite } from "../store";
import {
  rowDragHandlers, rowDragTouchHandlers, dragMovers, previewOrder, registerRef,
  dragRegistryForWindow, tabDragForWindow,
} from "../dnd";
import type { BrowserWindowModel } from "../windows";

const ICON_SIZE = 22;
const TILE_MIN = 44;
const TILE_H = 44;
const TILE_CLASS = "flex-col items-center justify-center rounded-xl";

function FavIcon(props: { tab: any }) {
  const failed = signal(false);
  const src = () => faviconSrcFor(props.tab);
  const letter = () => (hostOf(props.tab?.url ?? "") || "?").replace(/^www\./, "").charAt(0).toUpperCase();
  return (
    <If
      when={!failed() && !!src()}
      else={(
        <View class="items-center justify-center bg-muted" style={{ width: ICON_SIZE, height: ICON_SIZE, borderRadius: 4 }}>
          <Text class="text-xs text-muted-foreground">{letter()}</Text>
        </View>
      )}
    >
      <Image
        src={src()}
        style={{ width: ICON_SIZE, height: ICON_SIZE, borderRadius: 4 }}
        onError={() => failed.set(true)}
      />
    </If>
  );
}

function TileShell(props: { children?: any; ghost?: boolean; onPress?: () => void; accessibilityLabel?: string; tabId?: string; window: BrowserWindowModel }) {
  const onScreen = () => props.tabId != null && tabOnScreen(props.tabId, props.window.id);
  // one bg class per state: muted is the tile at rest, primary/10 the hover
  // step over it, primary/20 the page-on-screen state — one monotonic scale,
  // no hover feedback on an on-screen tile, same as the rows
  const stateClass = () => (onScreen() ? "bg-primary/20" : "bg-muted hover:bg-primary/10");
  const shell = {
    style: { width: "100%", height: TILE_H },
    testID: "favorite-tile",
  } as const;
  if (props.ghost) {
    return <View {...shell} class={TILE_CLASS + " bg-muted opacity-50"}>{props.children}</View>;
  }
  return (
    <Button {...shell} class={TILE_CLASS + " " + stateClass()} onPress={props.onPress} accessibilityLabel={props.accessibilityLabel}>
      {props.children}
    </Button>
  );
}

function FavItem(props: { tabId: string; window: BrowserWindowModel }) {
  const tt = () => tabs()[props.tabId];
  const dimmed = () => {
    const d = tabDragForWindow(props.window.id);
    if (!d) return false;
    return dragMovers(d).has(props.tabId);
  };
  const openMenu = (e: any) => {
    Menu.popup([
      { label: "Remove Favorite", destructive: true, onSelect: () => removeFavorite(props.tabId) },
    ], e?.pagePosition);
  };
  return (
    <View
      ref={registerRef(dragRegistryForWindow(props.window.id).favRefs, props.tabId)}
      {...rowDragTouchHandlers(props.window.id, props.tabId)}
      onContextMenu={openMenu}
      class={dimmed() ? "opacity-30" : ""}
    >
      <TileShell tabId={props.tabId} window={props.window} onPress={() => activateTab(props.tabId, props.window.id)} accessibilityLabel={tt()?.title || tt()?.url || ""}>
        <FavIcon tab={tt()} />
      </TileShell>
    </View>
  );
}

function favoriteRowKey(t: any): string {
  return t.__phantom ? `phantom:${t.sourceId}` : t.id;
}

function FavCell(props: { entry: any; window: BrowserWindowModel }) {
  const e = props.entry;
  if (e.__phantom) {
    return (
      <TileShell ghost window={props.window}>
        <FavIcon tab={tabs()[e.sourceId ?? ""]} />
      </TileShell>
    );
  }
  return <FavItem tabId={e.id} window={props.window} />;
}

export function FavoritesPanel(props: { window: BrowserWindowModel }) {
  const gridDragHandlers = rowDragHandlers(props.window.id, () => props.window.selectedTabIds());

  const favs = () => previewOrder(Object.values(tabs()).filter((t) => t.kind === "favorite").sort((a, b) => a.order - b.order), "favorite", props.window.id);
  return (
    <View
      class="flex-1 flex-col bg-background"
      style={{ position: "relative", overflow: "hidden" }}
      ref={(r) => { dragRegistryForWindow(props.window.id).favoritesRootRef.current = r; }}
      testID="favorites-panel"
    >
      <Scroll class="flex-1">
        <View
          class="gap-2 px-3 pb-3 pt-2"
          style={{ display: "grid", gridTemplateColumns: `repeat(auto-fill, minmax(${TILE_MIN}px, 1fr))` }}
          panActivation={{ activeOffsetX: 4, activeOffsetY: 4 }}
          {...gridDragHandlers}
          testID="favorites-grid"
        >
          <Each of={favs()} key={favoriteRowKey}>
            {(t) => <FavCell entry={t()} window={props.window} />}
          </Each>
        </View>
      </Scroll>
      {/* islands: this panel is a rounded surface over the window canvas */}
      <View
        ref={(r) => { dragRegistryForWindow(props.window.id).favoritesProbeRef.current = r; }}
        class="absolute"
        style={{ right: 0, bottom: 0, width: 1, height: 1, opacity: 0, pointerEvents: "none" }}
      />
    </View>
  );
}

// ---- command palette (⌘T): Arc-style bar over a dim backdrop ----

function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
