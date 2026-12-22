// Headless store-level coverage of interaction-state correlation and deletion.
// No opaque state bytes exist here — the fake webview records only the command
// metadata and the ops seam records deletion intent. Real WKWebView capture,
// restore and fallback truth belongs to the real-macOS webview harness.
import { test, expect } from "nsh/test";
import { closedStack, tabs, CLOSED_TAB_CAP } from "./src/state";
import { webRefs } from "./src/webrefs";
import { ensureMainBrowserWindow, resetWindowRegistryForTests } from "./src/windows";
import { closeTab, convertToFavorite, finalizeClosedTab, removeFavorite, reopenClosedTab, sleepTab } from "./src/store";
import { clearHistory, history } from "./src/history";
import { persistentClosedTabs } from "./src/persist";
import {
  consumeReopenedInteractionStateKey,
  resetInteractionStatesForTests,
  setInteractionStateOpsForTests,
} from "./src/interactionstates";
import { resetThumbnailsForTests } from "./src/thumbnails";

const tab = (id: string, extra: Record<string, unknown> = {}) => ({
  id, url: "https://example.com/" + id, title: id, kind: "normal", spaceId: "s1",
  sleeping: false, scrollY: 0, lastActiveAt: 1, order: 1, favicon: "", ...extra,
});

const group = (id: number, panels: string[], activeIndex = 0) => ({ type: "tabs", id, panels, activeIndex });

const layoutWith = (groups: any[]) => ({
  center: { type: "split", id: 1, axis: "horizontal", children: groups, sizes: groups.map(() => null) },
});

function installTabs(ids: string[], extras: Record<string, Record<string, unknown>> = {}) {
  const main = ensureMainBrowserWindow();
  const map: Record<string, any> = {};
  for (const id of ids) map[id] = tab(id, extras[id]);
  tabs.set(map);
  main.activeSpaceId.set("s1");
  main.layout.set(layoutWith([
    group(2, ids.filter((id) => !map[id].sleeping).map((id) => "tab:" + id), 0),
  ]) as any);
}

function fakeOps() {
  const record = { discarded: [] as string[][], clears: 0 };
  setInteractionStateOpsForTests({
    discard: (keys) => record.discarded.push([...keys]),
    clear: () => {
      record.clears += 1;
    },
  });
  return record;
}

function fakeCloseRef(tabId: string, calls: Array<{ tabId: string; options: unknown }>) {
  webRefs.set(tabId, {
    browserClose: (options?: unknown) => calls.push({ tabId, options }),
    captureThumbnail: () => {},
  } as any);
}

function teardown() {
  resetInteractionStatesForTests();
  resetThumbnailsForTests();
  resetWindowRegistryForTests();
  webRefs.clear();
  tabs.set({} as any);
  closedStack.set([]);
  history.set([]);
}

test("sleep requests capture for a normal tab but never for an incognito tab", () => {
  teardown();
  installTabs(["a", "i"], { i: { incognito: true } });
  fakeOps();
  const calls: Array<{ tabId: string; options: unknown }> = [];
  fakeCloseRef("a", calls);
  fakeCloseRef("i", calls);

  sleepTab("a");
  sleepTab("i");

  expect(calls).toEqual([
    { tabId: "a", options: { interactionStateKey: "a" } },
    { tabId: "i", options: undefined },
  ]);
  teardown();
});

test("closing a normal tab requests capture while an incognito close does not and is not stacked", () => {
  teardown();
  installTabs(["a", "i"], { i: { incognito: true, order: 2 } });
  fakeOps();
  const calls: Array<{ tabId: string; options: unknown }> = [];
  fakeCloseRef("a", calls);
  fakeCloseRef("i", calls);

  closeTab("a");
  closeTab("i");

  expect(calls).toEqual([
    { tabId: "a", options: { interactionStateKey: "a" } },
    { tabId: "i", options: undefined },
  ]);
  expect(closedStack().length).toBe(1);
  expect(closedStack()[0].interactionStateKey).toBe("a");
  teardown();
});

test("favorite conversion captures for a surviving sleeping favorite but not for incognito", () => {
  teardown();
  installTabs(["a", "i"], { i: { incognito: true, order: 2 } });
  fakeOps();
  const calls: Array<{ tabId: string; options: unknown }> = [];
  fakeCloseRef("a", calls);
  fakeCloseRef("i", calls);

  convertToFavorite("a");
  convertToFavorite("i");

  expect(calls).toEqual([
    { tabId: "a", options: { interactionStateKey: "a" } },
    { tabId: "i", options: undefined },
  ]);
  expect(tabs()["a"]?.kind).toBe("favorite");
  expect(tabs()["a"]?.sleeping).toBe(true);
  teardown();
});

test("favorite conversion swallowed by a duplicate closes without retaining state", () => {
  teardown();
  installTabs(["a", "f"], {
    f: { kind: "favorite", sleeping: true, url: "https://example.com/a", order: 2 },
  });
  const ops = fakeOps();
  const calls: Array<{ tabId: string; options: unknown }> = [];
  fakeCloseRef("a", calls);

  convertToFavorite("a");

  expect(calls).toEqual([{ tabId: "a", options: undefined }]);
  expect(tabs()["a"]).toBeUndefined();
  expect(ops.discarded).toEqual([["a"]]);
  teardown();
});

test("incognito entity death still discards any same-id residue instead of preserving it", () => {
  teardown();
  installTabs(["i"], { i: { incognito: true } });
  const ops = fakeOps();

  closeTab("i");

  expect(ops.discarded).toEqual([["i"]]);
  expect(closedStack().length).toBe(0);
  teardown();
});

test("closing a sleeping tab preserves its already-captured state for the closed-stack handoff", () => {
  teardown();
  installTabs(["a"]);
  const ops = fakeOps();
  const calls: Array<{ tabId: string; options: unknown }> = [];
  fakeCloseRef("a", calls);

  sleepTab("a");
  webRefs.delete("a");
  closeTab("a");

  expect(calls).toEqual([{ tabId: "a", options: { interactionStateKey: "a" } }]);
  expect(ops.discarded).toEqual([]);
  expect(closedStack()[0]?.interactionStateKey).toBe("a");
  teardown();
});

test("reopen carries the closed tab's key to the first mount exactly once", () => {
  teardown();
  installTabs(["a"]);
  fakeOps();
  closeTab("a");
  const reopened = reopenClosedTab("main");

  expect(reopened).toBeTruthy();
  expect(consumeReopenedInteractionStateKey(reopened!)).toBe("a");
  expect(consumeReopenedInteractionStateKey(reopened!)).toBeUndefined();
  teardown();
});

test("entity death before a reopened tab's first mount discards the unrestored source key", () => {
  teardown();
  installTabs(["a"]);
  const ops = fakeOps();
  closeTab("a");
  const reopened = reopenClosedTab("main");
  expect(reopened).toBeTruthy();

  closeTab(reopened!);

  expect(ops.discarded).toEqual([["a"]]);
  teardown();
});

test("closed-stack overflow discards only evicted interaction-state keys", () => {
  teardown();
  const ids = Array.from({ length: CLOSED_TAB_CAP + 1 }, (_, index) => `t${index}`);
  installTabs(ids);
  const ops = fakeOps();

  for (const id of ids) closeTab(id);

  expect(closedStack().length).toBe(CLOSED_TAB_CAP);
  expect(closedStack()[0].interactionStateKey).toBe("t1");
  expect(ops.discarded).toEqual([["t0"]]);
  teardown();
});

test("favorite removal and ordinary entity death discard retained state keys", () => {
  teardown();
  installTabs(["f"], { f: { kind: "favorite", sleeping: true, url: "https://favorite.example" } });
  const ops = fakeOps();

  removeFavorite("f");

  expect(ops.discarded).toEqual([["f"]]);
  teardown();
});

test("finalizeClosedTab preserves the key for the closed-stack handoff", () => {
  teardown();
  installTabs(["a"]);
  const ops = fakeOps();

  finalizeClosedTab("a");

  expect(ops.discarded).toEqual([]);
  expect(closedStack()[0]?.interactionStateKey).toBe("a");
  teardown();
});

test("clearHistory clears retained interaction states even when the visible log is empty", () => {
  teardown();
  const ops = fakeOps();

  clearHistory();

  expect(ops.clears).toBe(1);
  teardown();
});

test("persistence strips interaction-state correlation keys from closed entries", () => {
  const persistent = persistentClosedTabs([{
    url: "https://example.com/a",
    title: "A",
    favicon: "",
    order: 1,
    spaceId: "s1",
    interactionStateKey: "a-1",
  }]);

  expect(persistent).toEqual([{
    url: "https://example.com/a",
    title: "A",
    favicon: "",
    order: 1,
    spaceId: "s1",
  }]);
  expect(JSON.stringify(persistent)).not.toContain("interactionStateKey");
});
