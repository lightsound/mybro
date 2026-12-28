import type { App } from "nsh/test";
import { SAVE_KEY_V5, type PersistedV5 } from "./src/persist";
import type { DockAreaLayout } from "nsh/base";
import { tabAt } from "./test-fixtures";

export function mwShellLayout(panels: string[], base: number, activeIndex = 0): DockAreaLayout {
  return {
    center: {
      type: "split", id: base, axis: "horizontal",
      children: [{ type: "tabs", id: base + 1, panels, activeIndex }],
      sizes: [null],
    },
    left: {
      layout: {
        type: "split", axis: "vertical", id: base + 2,
        children: [
          { type: "split", id: base + 3, axis: "horizontal", children: [{ type: "tabs", id: base + 4, panels: ["favorites"], activeIndex: 0 }], sizes: [null] },
          { type: "split", id: base + 5, axis: "horizontal", children: [{ type: "tabs", id: base + 6, panels: ["tabs"], activeIndex: 0 }], sizes: [null] },
        ],
        sizes: [null, null],
      },
      size: 230,
      open: true,
    },
    bottom: {
      layout: { type: "split", id: base + 7, axis: "horizontal", children: [{ type: "tabs", id: base + 8, panels: ["extensions"], activeIndex: 0 }], sizes: [null] },
      size: 100,
      open: false,
    },
  };
}

export function mwStorageOf(state: unknown): Record<string, string> {
  return { [SAVE_KEY_V5]: JSON.stringify(state) };
}

export function mwSavedSession(app: App): PersistedV5 {
  return JSON.parse(app.storage()[SAVE_KEY_V5] ?? "{}");
}

export async function mwWaitForWindowCount(app: App, count: number) {
  await app.waitUntil(() => app.windowIds().length === count);
}

export function mwTwoLiveSeed(mainUrl = "https://a.example", secondUrl = "https://b.example", mainTabId = "a", secondTabId = "b") {
  return {
    tabs: {
      [mainTabId]: tabAt(mainTabId, mainUrl, "Alpha", { order: 1 }),
      [secondTabId]: tabAt(secondTabId, secondUrl, "Beta", { order: 2 }),
    },
    spaces: [
      { id: "s1", name: "Main", icon: "🏠" },
      { id: "s2", name: "Work", icon: "🛠" },
    ],
    windows: [
      { id: "main", activeSpaceId: "s1", layout: mwShellLayout([`tab:${mainTabId}`], 1), arrangementsBySpace: {} },
      { id: "win2", activeSpaceId: "s1", layout: mwShellLayout([`tab:${secondTabId}`], 21), arrangementsBySpace: {} },
    ],
    tabOwners: { [mainTabId]: "main", [secondTabId]: "win2" },
  };
}
