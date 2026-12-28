// headless store-level tests of the sleep-wake thumbnail wiring: the wake
// marker transitions at the updateTab choke point, the capture gating of
// sleep/favorite teardown, entity-death file cleanup and the orphan sweep
// plan. the webview is a fake ref recording capture commands; the file ops
// seam is an in-memory recording double, exactly as the closeflow tests fake
// their edges. pixel truth belongs to the real harness, not here.
import { test, expect } from "nsh/test";
import { tabs } from "./src/state";
import { webRefs } from "./src/webrefs";
import { resetWindowRegistryForTests } from "./src/windows";
import {
  closeTab,
  convertToFavorite,
  convertToNormal,
  createTab,
  finalizeClosedTab,
  removeFavorite,
  reopenClosedTab,
  sleepTab,
  updateTab,
} from "./src/store";
import {
  captureThumbnailNow,
  cleanupOrphanThumbnails,
  markTabWoken,
  resetThumbnailsForTests,
  setThumbnailCaptureHookForTests,
  setThumbnailOpsForTests,
  tabWokenPending,
  thumbnailKeepIds,
  wakeTransitionMarksThumbnail,
} from "./src/thumbnails";
import type { MyBroWebViewRef } from "./src/panels/mybro-webview";
import { installExampleTabs as installTabs } from "./test-fixtures";

function fakeRef(tabId: string): { captured: string[] } {
  const record = { captured: [] as string[] };
  webRefs.set(tabId, {
    captureThumbnail: (id: string) => record.captured.push(id),
  } as unknown as MyBroWebViewRef);
  return record;
}

function fakeOps() {
  const record = {
    removed: [] as string[],
    cleanups: [] as string[][],
    reads: [] as string[],
    files: new Map<string, string>(),
  };
  setThumbnailOpsForTests({
    read: async (tabId: string) => {
      record.reads.push(tabId);
      return record.files.get(tabId) ?? null;
    },
    remove: (tabId: string) => {
      record.removed.push(tabId);
      record.files.delete(tabId);
    },
    cleanup: (keepTabIds: string[]) => {
      record.cleanups.push(keepTabIds);
    },
  });
  return record;
}

function teardown() {
  resetThumbnailsForTests();
  resetWindowRegistryForTests();
  webRefs.clear();
  tabs.set({});
}

test("wake transition detection is exactly sleeping-to-awake and never incognito", () => {
  expect(wakeTransitionMarksThumbnail(true, false, false)).toBe(true);
  expect(wakeTransitionMarksThumbnail(true, false, true)).toBe(false);
  expect(wakeTransitionMarksThumbnail(false, false, false)).toBe(false);
  expect(wakeTransitionMarksThumbnail(true, undefined, false)).toBe(false);
  expect(wakeTransitionMarksThumbnail(false, undefined, false)).toBe(false);
  expect(wakeTransitionMarksThumbnail(true, true, false)).toBe(false);
});

test("updateTab marks a real wake and ordinary patches never do", () => {
  teardown();
  installTabs(["a"]);
  updateTab("a", { sleeping: true });
  expect(tabWokenPending("a")).toBe(false);
  updateTab("a", { title: "renamed" });
  expect(tabWokenPending("a")).toBe(false);
  updateTab("a", { sleeping: false });
  expect(tabWokenPending("a")).toBe(true);
  // a second awake patch while already awake is not a transition either
  updateTab("a", { sleeping: false });
  updateTab("a", { url: "https://example.com/elsewhere" });
  expect(tabWokenPending("a")).toBe(true);
  teardown();
});

test("an incognito tab is never wake-marked even across the exact transition", () => {
  teardown();
  installTabs(["i"], { i: { incognito: true } });
  updateTab("i", { sleeping: true });
  updateTab("i", { sleeping: false });
  expect(tabWokenPending("i")).toBe(false);
  teardown();
});

test("capture requests honor the entity privacy gate and survive dead refs", () => {
  teardown();
  installTabs(["a", "i"], { i: { incognito: true } });
  const a = fakeRef("a");
  const i = fakeRef("i");
  const hooked: string[] = [];
  setThumbnailCaptureHookForTests((id) => hooked.push(id));
  captureThumbnailNow("a");
  captureThumbnailNow("i");
  captureThumbnailNow("missing");
  expect(a.captured).toEqual(["a"]);
  expect(i.captured).toEqual([]);
  // the hook fires after the gate, so its silence is the absence evidence
  expect(hooked).toEqual(["a"]);
  // a tab whose ref is gone must not throw: teardown paths call this blindly
  webRefs.delete("a");
  captureThumbnailNow("a");
  expect(a.captured).toEqual(["a"]);
  teardown();
});

test("sleep captures once before teardown and clears the wake marker", () => {
  teardown();
  installTabs(["a"]);
  const a = fakeRef("a");
  markTabWoken("a");
  sleepTab("a");
  expect(a.captured).toEqual(["a"]);
  expect(tabs()["a"]?.sleeping).toBe(true);
  expect(tabWokenPending("a")).toBe(false);
  teardown();
});

test("sleeping an incognito tab never captures", () => {
  teardown();
  installTabs(["i"], { i: { incognito: true } });
  const i = fakeRef("i");
  sleepTab("i");
  expect(i.captured).toEqual([]);
  teardown();
});

test("favorite conversion captures unless a duplicate swallows the entity", () => {
  teardown();
  installTabs(["a", "b"]);
  const a = fakeRef("a");
  convertToFavorite("a");
  expect(a.captured).toEqual(["a"]);
  expect(tabs()["a"]?.kind).toBe("favorite");
  // b now converts to the same url as the favorite: the duplicate path
  // deletes the entity, so a capture could only race its own deletion
  const dupFav = tabs()["a"]!;
  tabs.set({ ...tabs(), b: { ...tabs()["b"]!, url: dupFav.url } });
  const b = fakeRef("b");
  convertToFavorite("b");
  expect(b.captured).toEqual([]);
  expect(tabs()["b"]).toBe(undefined);
  teardown();
});

test("close deletes the thumbnail file through the ops seam", () => {
  teardown();
  installTabs(["a"]);
  const ops = fakeOps();
  ops.files.set("a", "data:image/jpeg;base64,xx");
  closeTab("a");
  expect(ops.removed).toEqual(["a"]);
  expect(ops.files.has("a")).toBe(false);
  teardown();
});

test("finalizeClosedTab deletes the file and favorite removal does too", () => {
  teardown();
  installTabs(["a", "f"], { f: { kind: "favorite", url: "https://fav.example" } });
  const ops = fakeOps();
  finalizeClosedTab("a");
  removeFavorite("f");
  expect(ops.removed).toEqual(["a", "f"]);
  teardown();
});

test("entity death clears a pending wake marker", () => {
  teardown();
  installTabs(["a"]);
  fakeOps();
  updateTab("a", { sleeping: true });
  updateTab("a", { sleeping: false });
  expect(tabWokenPending("a")).toBe(true);
  finalizeClosedTab("a");
  expect(tabWokenPending("a")).toBe(false);
  teardown();
});

test("the orphan sweep keeps every live non-incognito tab id, awake or sleeping", () => {
  teardown();
  installTabs(["a", "i", "s"], { i: { incognito: true }, s: { sleeping: true } });
  const all = tabs();
  const keep = thumbnailKeepIds(all);
  expect(keep.sort()).toEqual(["a", "s"]);
  const ops = fakeOps();
  cleanupOrphanThumbnails();
  expect(ops.cleanups.length).toBe(1);
  expect([...ops.cleanups[0]!].sort()).toEqual(["a", "s"]);
  teardown();
});

test("a favorite converted back to a normal tab counts as a real wake", () => {
  teardown();
  installTabs(["f"], { f: { kind: "favorite", sleeping: true, url: "https://fav.example" } });
  convertToNormal("f", 0, "main");
  expect(tabWokenPending("f")).toBe(true);
  expect(tabs()["f"]?.sleeping).toBe(false);
  teardown();
});

test("reopening a closed tab is not a wake and carries no marker", () => {
  teardown();
  installTabs(["a"]);
  fakeOps();
  closeTab("a");
  const reopened = reopenClosedTab("main");
  expect(reopened).toBeTruthy();
  expect(tabWokenPending(reopened!)).toBe(false);
  expect(tabs()[reopened!]?.sleeping).toBe(false);
  teardown();
});

test("createTab never wake-marks a fresh awake tab", () => {
  teardown();
  installTabs([]);
  const id = createTab("https://new.example", {}, "main");
  expect(tabWokenPending(id)).toBe(false);
  teardown();
});
