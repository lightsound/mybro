// The fixtures most tests build their state from: a tab entity, a tab group
// and a center layout of groups. A test that needs other values wraps these.
import type { DockAreaLayout } from "nsh/base";
import { resetCloseFlowStateForTests } from "./src/closeflow";
import { tabs, type TabEntity } from "./src/state";
import type { TabsTree } from "./src/tree";
import { webRefs } from "./src/webrefs";
import { ensureMainBrowserWindow, resetWindowRegistryForTests } from "./src/windows";

// a normal, awake tab in space s1; `fields` replaces or adds to its fields
export function tabEntity(id: string, fields: Record<string, unknown> = {}): TabEntity {
  return {
    id, url: `https://${id}.example`, title: id, kind: "normal", spaceId: "s1", sleeping: false,
    scrollY: 0, lastActiveAt: 1, order: 1, favicon: "", ...fields,
  } as TabEntity;
}

export function tabAt(id: string, url: string, title: string, fields: Record<string, unknown> = {}): TabEntity {
  return tabEntity(id, { url, title, ...fields });
}

export function group(id: number, panels: string[], activeIndex = 0): TabsTree {
  return { type: "tabs", id, panels, activeIndex };
}

// the groups side by side in the center, none with a size of its own
export function layoutWith(groups: TabsTree[]): DockAreaLayout {
  return { center: { type: "split", id: 1, axis: "horizontal", children: groups, sizes: groups.map(() => null) } };
}

// the tabs a, b, ... at https://example.com/<id> in the store, the awake ones
// in one group of the main window; `extras` gives a tab its own fields
export function installExampleTabs(ids: string[], extras: Record<string, Record<string, unknown>> = {}) {
  const main = ensureMainBrowserWindow();
  const map: Record<string, TabEntity> = {};
  for (const id of ids) map[id] = tabEntity(id, { url: "https://example.com/" + id, ...extras[id] });
  tabs.set(map);
  main.activeSpaceId.set("s1");
  main.layout.set(layoutWith([group(2, ids.filter((id) => !map[id].sleeping).map((id) => "tab:" + id), 0)]));
}

// lets the promise jobs already queued run, `times` rounds of them
export async function flushMicrotasks(times: number) {
  for (let index = 0; index < times; index += 1) await Promise.resolve();
}

// puts these groups in the center of the main window
export function showGroups(...groups: TabsTree[]) {
  ensureMainBrowserWindow().layout.set(layoutWith(groups));
}

// clears the windows, the webview refs and the tabs
export function resetBrowserWorld() {
  resetWindowRegistryForTests();
  webRefs.clear();
  tabs.set({});
}

// clears what a close-flow test leaves behind: the flow's own state, then
// the windows, refs and tabs
export function resetCloseFlowWorld() {
  resetCloseFlowStateForTests();
  resetBrowserWorld();
}
