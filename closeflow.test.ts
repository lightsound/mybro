// headless state-machine tests of best-effort close protection. the native
// webview is replaced by a fake ref recording probe commands; the store is
// the real one with plain fixture tabs, exactly as the auto-sleep tests do.
import { test, expect } from "nsh/test";
import { tabs, type TabEntity } from "./src/state";
import { webRefs } from "./src/webrefs";
import {
  createBrowserWindowModel, ensureMainBrowserWindow, registerBrowserWindow, tabOwners,
} from "./src/windows";
import {
  requestCloseTab,
  requestCloseTabs,
  closeOthers,
  requestWindowClose,
  handleQuitRequest,
  handleCloseProbeResult,
  invalidateCloseProbe,
  setCloseFlowHooksForTests,
  resetCloseFlowStateForTests,
  closeFlowPendingCount,
} from "./src/closeflow";
import { incognitoQuitCount, privateQuitCopy } from "./src/privatequit";
import type { MyBroWebViewRef } from "./src/panels/mybro-webview";
import { flushMicrotasks, group, layoutWith, resetCloseFlowWorld, tabEntity } from "./test-fixtures";

const tab = (id: string, spaceId: string, extra: Record<string, unknown> = {}) =>
  tabEntity(id, { url: "https://example.com/" + id, spaceId, ...extra });

type FakeRef = {
  began: number[];
  ended: number[];
};

function fakeRef(tabId: string): FakeRef {
  const record: FakeRef = { began: [], ended: [] };
  webRefs.set(tabId, {
    beginCloseProbe: (token: number) => record.began.push(token),
    endCloseProbe: (token: number) => record.ended.push(token),
  } as unknown as MyBroWebViewRef);
  return record;
}

function installTabs(ids: string[], spaceId = "s1") {
  const main = ensureMainBrowserWindow();
  const map: Record<string, TabEntity> = {};
  for (const id of ids) map[id] = tab(id, spaceId);
  tabs.set(map);
  main.activeSpaceId.set(spaceId);
  main.layout.set(layoutWith([group(2, ids.map((id) => "tab:" + id), 0)]));
}

function mainLayout() {
  return ensureMainBrowserWindow().layout();
}

function answerProbe(tabId: string, ref: FakeRef, cancel: boolean) {
  const token = ref.began[ref.began.length - 1];
  handleCloseProbeResult(tabId, {
    token,
    result: { cancel, framesProbed: 1, inaccessibleFrames: 0, errors: 0 },
  });
}

async function sleep(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

const flush = (times = 6) => flushMicrotasks(times);
const teardown = resetCloseFlowWorld;

test("no live ref commits immediately without any probe", () => {
  teardown();
  installTabs(["a"]);
  requestCloseTab("a", "tab-button");
  expect(tabs()["a"]).toBe(undefined);
  expect(closeFlowPendingCount()).toBe(0);
  teardown();
});

test("unprotected probe ends the guard exactly once and commits", () => {
  teardown();
  installTabs(["a"]);
  const ref = fakeRef("a");
  requestCloseTab("a", "tab-button");
  expect(tabs()["a"]).toBeTruthy();
  expect(ref.began.length).toBe(1);
  answerProbe("a", ref, false);
  expect(ref.ended).toEqual(ref.began);
  expect(tabs()["a"]).toBe(undefined);
  expect(mainLayout()).toBeTruthy();
  expect(closeFlowPendingCount()).toBe(0);
  teardown();
});

test("protected probe plus Stay keeps entity and layout, guard ends exactly once", async () => {
  teardown();
  installTabs(["a"]);
  const ref = fakeRef("a");
  let confirmed = -1;
  setCloseFlowHooksForTests({ confirm: async (count) => { confirmed = count; return false; } });
  const layoutBefore = JSON.stringify(mainLayout());
  requestCloseTab("a", "tab-button");
  answerProbe("a", ref, true);
  await flush();
  expect(confirmed).toBe(1);
  expect(tabs()["a"]).toBeTruthy();
  expect(JSON.stringify(mainLayout())).toBe(layoutBefore);
  expect(ref.ended).toEqual(ref.began);
  expect(closeFlowPendingCount()).toBe(0);
  teardown();
});

test("protected probe plus Leave commits the tab", async () => {
  teardown();
  installTabs(["a"]);
  const ref = fakeRef("a");
  setCloseFlowHooksForTests({ confirm: async () => true });
  requestCloseTab("a", "tab-button");
  answerProbe("a", ref, true);
  await flush();
  expect(tabs()["a"]).toBe(undefined);
  expect(ref.ended).toEqual(ref.began);
  teardown();
});

test("probe timeout fails open toward close", async () => {
  teardown();
  installTabs(["a"]);
  const ref = fakeRef("a");
  setCloseFlowHooksForTests({ timeoutMs: 25, confirm: async () => false });
  requestCloseTab("a", "tab-button");
  expect(tabs()["a"]).toBeTruthy();
  await sleep(70);
  expect(tabs()["a"]).toBe(undefined);
  expect(ref.ended).toEqual(ref.began);
  // a late answer after the timeout must be ignored, not crash or resurrect
  answerProbe("a", ref, true);
  await flush();
  expect(tabs()["a"]).toBe(undefined);
  teardown();
});

test("malformed and error probe events fail open toward close", () => {
  teardown();
  installTabs(["a", "b", "c"]);
  const refA = fakeRef("a");
  const refB = fakeRef("b");
  const refC = fakeRef("c");
  requestCloseTab("a", "tab-button");
  handleCloseProbeResult("a", { token: refA.began[0], junk: true });
  expect(tabs()["a"]).toBe(undefined);
  requestCloseTab("b", "tab-button");
  handleCloseProbeResult("b", { token: refB.began[0], error: "native" });
  expect(tabs()["b"]).toBe(undefined);
  requestCloseTab("c", "tab-button");
  handleCloseProbeResult("c", { token: refC.began[0], error: "unsupported" });
  expect(tabs()["c"]).toBe(undefined);
  teardown();
});

test("a stale token answer is ignored while the real probe decides", async () => {
  teardown();
  installTabs(["a"]);
  const ref = fakeRef("a");
  setCloseFlowHooksForTests({ confirm: async () => false });
  requestCloseTab("a", "tab-button");
  const realToken = ref.began[0];
  handleCloseProbeResult("a", {
    token: realToken + 99,
    result: { cancel: false, framesProbed: 1, inaccessibleFrames: 0, errors: 0 },
  });
  // the wrong-token answer must not close the tab; the real answer still does
  expect(tabs()["a"]).toBeTruthy();
  answerProbe("a", ref, false);
  expect(tabs()["a"]).toBe(undefined);
  teardown();
});

test("repeated close requests coalesce into one probe and one confirmation", async () => {
  teardown();
  installTabs(["a"]);
  const ref = fakeRef("a");
  let confirms = 0;
  setCloseFlowHooksForTests({ confirm: async () => { confirms += 1; return false; } });
  requestCloseTab("a", "tab-button");
  requestCloseTab("a", "keyboard");
  requestCloseTab("a", "context-menu");
  expect(ref.began.length).toBe(1);
  answerProbe("a", ref, true);
  await flush();
  expect(confirms).toBe(1);
  expect(ref.ended).toEqual(ref.began);
  expect(tabs()["a"]).toBeTruthy();
  teardown();
});

test("close others closes unprotected independently and confirms protected in aggregate", async () => {
  teardown();
  installTabs(["keep", "x", "y", "z"]);
  const refX = fakeRef("x");
  const refY = fakeRef("y");
  const refZ = fakeRef("z");
  const counts: number[] = [];
  setCloseFlowHooksForTests({ confirm: async (count) => { counts.push(count); return true; } });
  closeOthers(new Set(["keep"]), "close-others", "s1");
  // x unprotected, y and z protected
  answerProbe("x", refX, false);
  expect(tabs()["x"]).toBe(undefined); // closed before any confirmation
  answerProbe("y", refY, true);
  answerProbe("z", refZ, true);
  await flush();
  expect(counts).toEqual([2]); // one aggregate confirmation for both
  expect(tabs()["y"]).toBe(undefined);
  expect(tabs()["z"]).toBe(undefined);
  expect(tabs()["keep"]).toBeTruthy();
  teardown();
});

test("close others with Stay keeps protected tabs and never resurrects closed ones", async () => {
  teardown();
  installTabs(["keep", "x", "y"]);
  const refX = fakeRef("x");
  const refY = fakeRef("y");
  setCloseFlowHooksForTests({ confirm: async () => false });
  closeOthers(new Set(["keep"]), "close-others", "s1");
  answerProbe("x", refX, false);
  expect(tabs()["x"]).toBe(undefined);
  answerProbe("y", refY, true);
  await flush();
  expect(tabs()["y"]).toBeTruthy(); // protected tab survives on Stay
  expect(tabs()["x"]).toBe(undefined); // closed tab is not resurrected
  expect(refX.ended).toEqual(refX.began);
  expect(refY.ended).toEqual(refY.began);
  teardown();
});

test("navigation, error and unmount invalidation fail toward close", () => {
  teardown();
  installTabs(["a", "b", "c"]);
  const refA = fakeRef("a");
  const refB = fakeRef("b");
  const refC = fakeRef("c");
  requestCloseTab("a", "tab-button");
  invalidateCloseProbe("a", "navigation");
  expect(tabs()["a"]).toBe(undefined);
  expect(refA.ended).toEqual(refA.began);
  requestCloseTab("b", "tab-button");
  invalidateCloseProbe("b", "error");
  expect(tabs()["b"]).toBe(undefined);
  expect(refB.ended).toEqual(refB.began);
  requestCloseTab("c", "tab-button");
  invalidateCloseProbe("c", "unmounted");
  expect(tabs()["c"]).toBe(undefined);
  expect(refC.ended).toEqual(refC.began);
  teardown();
});

test("a sleeping tab is never probed: close commits immediately", () => {
  teardown();
  installTabs(["a"]);
  const t = tabs()["a"];
  tabs.set({ ...tabs(), a: { ...t, sleeping: true } });
  ensureMainBrowserWindow().layout.set(layoutWith([group(2, [], 0)]));
  // even if a stale ref existed, the close path for a sleeping tab has no live
  // webview by construction; drop it as the viewport would have
  webRefs.delete("a");
  requestCloseTab("a", "tab-button");
  expect(tabs()["a"]).toBe(undefined);
  expect(closeFlowPendingCount()).toBe(0);
  teardown();
});

test("incognito tabs get the same in-memory protection and nothing persists", async () => {
  teardown();
  installTabs(["a"]);
  tabs.set({ ...tabs(), a: { ...tabs()["a"], incognito: true } });
  const ref = fakeRef("a");
  let confirmed = -1;
  setCloseFlowHooksForTests({ confirm: async (count) => { confirmed = count; return false; } });
  requestCloseTab("a", "tab-button");
  answerProbe("a", ref, true);
  await flush();
  expect(confirmed).toBe(1);
  expect(tabs()["a"]).toBeTruthy(); // Stay works identically for incognito
  // the flow keeps no records: no storage keys, no entity mutation, no stack entry
  expect(tabs()["a"].incognito).toBe(true);
  expect(closeFlowPendingCount()).toBe(0);
  teardown();
});

test("window close probes every awake live document hosted by that window", async () => {
  teardown();
  installTabs(["a", "b"]);
  tabs.set({
    ...tabs(),
    pin: tab("pin", "s1", { kind: "pinned" }),
    asleep: tab("asleep", "s1", { sleeping: true }),
  });
  ensureMainBrowserWindow().layout.set(layoutWith([group(2, ["tab:a", "tab:b", "tab:pin"], 0)]));
  const refA = fakeRef("a");
  const refB = fakeRef("b");
  const refPin = fakeRef("pin");
  // sleeping tab has no live ref by construction
  let closes = 0;
  const confirmCounts: number[] = [];
  setCloseFlowHooksForTests({ confirm: async (count) => { confirmCounts.push(count); return true; } });
  requestWindowClose("main", () => { closes += 1; });
  expect(refA.began.length).toBe(1);
  expect(refB.began.length).toBe(1);
  expect(refPin.began.length).toBe(1); // pinned documents die with the window too
  answerProbe("a", refA, false);
  answerProbe("b", refB, true);
  answerProbe("pin", refPin, false);
  await flush();
  expect(closes).toBe(1);
  expect(confirmCounts).toEqual([1]);
  // window close does not commit individual entities; the window dying does that
  expect(tabs()["b"]).toBeTruthy();
  teardown();
});

test("window close does not probe documents hosted by another window", async () => {
  teardown();
  installTabs(["a"]);
  tabs.set({ ...tabs(), b: tab("b", "s1") });
  const win2 = registerBrowserWindow(createBrowserWindowModel("win2"));
  win2.activeSpaceId.set("s1");
  win2.layout.set(layoutWith([group(9, ["tab:b"], 0)]));
  tabOwners.set({ a: "main", b: "win2" });
  const refA = fakeRef("a");
  const refB = fakeRef("b");
  let closes = 0;
  requestWindowClose("win2", () => { closes += 1; });
  expect(refA.began.length).toBe(0);
  expect(refB.began.length).toBe(1);
  answerProbe("b", refB, false);
  await flush();
  expect(closes).toBe(1);
  expect(tabs()["a"]).toBeTruthy();
  expect(tabs()["b"]).toBeTruthy();
  teardown();
});

test("independent window closes probe in parallel without merging", async () => {
  teardown();
  installTabs(["a"]);
  tabs.set({ ...tabs(), b: tab("b", "s1") });
  const win2 = registerBrowserWindow(createBrowserWindowModel("win2"));
  win2.layout.set(layoutWith([group(9, ["tab:b"], 0)]));
  tabOwners.set({ a: "main", b: "win2" });
  const refA = fakeRef("a");
  const refB = fakeRef("b");
  let mainCloses = 0;
  let win2Closes = 0;
  requestWindowClose("main", () => { mainCloses += 1; });
  requestWindowClose("win2", () => { win2Closes += 1; });
  expect(refA.began.length).toBe(1);
  expect(refB.began.length).toBe(1);
  answerProbe("a", refA, false);
  answerProbe("b", refB, false);
  await flush();
  expect(mainCloses).toBe(1);
  expect(win2Closes).toBe(1);
  teardown();
});

test("overlapping window closes re-probe one shared survivor one at a time", async () => {
  teardown();
  installTabs(["a"]);
  tabOwners.set({ a: "main" });
  const win2 = registerBrowserWindow(createBrowserWindowModel("win2"));
  win2.layout.set(layoutWith([group(9, ["tab:a"], 0)]));
  const ref = fakeRef("a");
  const decisions: ((leave: boolean) => void)[] = [];
  setCloseFlowHooksForTests({
    confirm: () => new Promise<boolean>((resolve) => { decisions.push(resolve); }),
  });
  requestCloseTab("a", "tab-button");
  answerProbe("a", ref, true);
  await flush();
  expect(decisions.length).toBe(1);

  let mainCloses = 0;
  let win2Closes = 0;
  requestWindowClose("main", () => { mainCloses += 1; });
  requestWindowClose("win2", () => { win2Closes += 1; });
  expect(ref.began.length).toBe(1);

  decisions[0](false);
  await flush();
  expect(ref.began.length).toBe(2);
  answerProbe("a", ref, false);
  await flush();
  expect(ref.began.length).toBe(3);
  answerProbe("a", ref, false);
  await flush();
  expect(mainCloses).toBe(1);
  expect(win2Closes).toBe(1);
  expect(closeFlowPendingCount()).toBe(0);
  teardown();
});

test("quit requested during a window close starts after that close settles", async () => {
  teardown();
  installTabs(["a"]);
  tabs.set({ ...tabs(), b: tab("b", "s1") });
  const win2 = registerBrowserWindow(createBrowserWindowModel("win2"));
  win2.layout.set(layoutWith([group(9, ["tab:b"], 0)]));
  tabOwners.set({ a: "main", b: "win2" });
  const refA = fakeRef("a");
  const refB = fakeRef("b");
  let closes = 0;
  let quits = 0;
  let cancels = 0;
  requestWindowClose("main", () => { closes += 1; });
  handleQuitRequest(() => { quits += 1; }, () => { cancels += 1; });
  expect(refA.began.length).toBe(1);
  expect(refB.began.length).toBe(0);
  answerProbe("a", refA, false);
  await flush();
  expect(closes).toBe(1);
  expect(refA.began.length).toBe(2);
  expect(refB.began.length).toBe(1);
  answerProbe("a", refA, false);
  answerProbe("b", refB, false);
  await flush();
  expect(quits).toBe(1);
  expect(cancels).toBe(0);
  teardown();
});

test("quit still probes awake documents across every window", async () => {
  teardown();
  installTabs(["a"]);
  tabs.set({ ...tabs(), b: tab("b", "s1") });
  const win2 = registerBrowserWindow(createBrowserWindowModel("win2"));
  win2.layout.set(layoutWith([group(9, ["tab:b"], 0)]));
  tabOwners.set({ a: "main", b: "win2" });
  const refA = fakeRef("a");
  const refB = fakeRef("b");
  let quits = 0;
  handleQuitRequest(() => { quits += 1; }, () => {});
  expect(refA.began.length).toBe(1);
  expect(refB.began.length).toBe(1);
  answerProbe("a", refA, false);
  answerProbe("b", refB, false);
  await flush();
  expect(quits).toBe(1);
  teardown();
});

test("window close re-probes a protected tab that survived an overlapping tab close", async () => {
  teardown();
  installTabs(["a"]);
  const ref = fakeRef("a");
  const decisions: ((leave: boolean) => void)[] = [];
  setCloseFlowHooksForTests({
    confirm: () => new Promise<boolean>((resolve) => { decisions.push(resolve); }),
  });
  requestCloseTab("a", "tab-button");
  answerProbe("a", ref, true);
  await flush();
  expect(decisions.length).toBe(1);

  let closes = 0;
  requestWindowClose("main", () => { closes += 1; });
  expect(ref.began.length).toBe(1);
  decisions[0](false);
  await flush();

  expect(tabs()["a"]).toBeTruthy();
  expect(ref.began.length).toBe(2);
  answerProbe("a", ref, true);
  await flush();
  expect(decisions.length).toBe(2);
  decisions[1](false);
  await flush();
  expect(closes).toBe(0);
  expect(tabs()["a"]).toBeTruthy();
  expect(ref.ended).toEqual(ref.began);
  teardown();
});

test("window close does not re-probe a tab closed by its overlapping tab close", async () => {
  teardown();
  installTabs(["a"]);
  const ref = fakeRef("a");
  const decisions: ((leave: boolean) => void)[] = [];
  setCloseFlowHooksForTests({
    confirm: () => new Promise<boolean>((resolve) => { decisions.push(resolve); }),
  });
  requestCloseTab("a", "tab-button");
  answerProbe("a", ref, true);
  await flush();

  let closes = 0;
  requestWindowClose("main", () => { closes += 1; });
  decisions[0](true);
  await flush();

  expect(tabs()["a"]).toBeUndefined();
  expect(ref.began.length).toBe(1);
  expect(closes).toBe(1);
  teardown();
});

test("window close with one protected tab and Stay leaves the window open", async () => {
  teardown();
  installTabs(["a"]);
  const ref = fakeRef("a");
  let closes = 0;
  setCloseFlowHooksForTests({ confirm: async () => false });
  requestWindowClose("main", () => { closes += 1; });
  answerProbe("a", ref, true);
  await flush();
  expect(closes).toBe(0);
  expect(ref.ended).toEqual(ref.began);
  // and a later close request starts fresh rather than staying wedged
  requestWindowClose("main", () => { closes += 1; });
  expect(ref.began.length).toBe(2);
  answerProbe("a", ref, false);
  await flush();
  expect(closes).toBe(1);
  teardown();
});

test("quit probes awake documents, then quits or cancels exactly once", async () => {
  teardown();
  installTabs(["a"]);
  const ref = fakeRef("a");
  let quits = 0;
  let cancels = 0;
  setCloseFlowHooksForTests({ confirm: async () => false });
  handleQuitRequest(() => { quits += 1; }, () => { cancels += 1; });
  answerProbe("a", ref, true);
  await flush();
  expect(quits).toBe(0);
  expect(cancels).toBe(1);
  // a second quit request after cancel works again, approves this time
  setCloseFlowHooksForTests({ confirm: async () => true });
  handleQuitRequest(() => { quits += 1; }, () => { cancels += 1; });
  answerProbe("a", ref, true);
  await flush();
  expect(quits).toBe(1);
  expect(cancels).toBe(1);
  teardown();
});

test("repeated window close requests coalesce while a decision is pending", async () => {
  teardown();
  installTabs(["a"]);
  const ref = fakeRef("a");
  let closes = 0;
  setCloseFlowHooksForTests({ confirm: async () => true });
  requestWindowClose("main", () => { closes += 1; });
  requestWindowClose("main", () => { closes += 1; });
  expect(ref.began.length).toBe(1); // exactly one probe despite two requests
  answerProbe("a", ref, false);
  await flush();
  expect(closes).toBe(1); // only the first request's action runs
  teardown();
});

test("window close with no live documents closes immediately", () => {
  teardown();
  installTabs([]);
  tabs.set({ asleep: tab("asleep", "s1", { sleeping: true }) });
  let closes = 0;
  requestWindowClose("main", () => { closes += 1; });
  expect(closes).toBe(1);
  teardown();
});

test("a tab closed while its batch confirmation is up is not resurrected", async () => {
  teardown();
  installTabs(["a", "b"]);
  const refA = fakeRef("a");
  const refB = fakeRef("b");
  const releaseBox: { release?: (leave: boolean) => void } = {};
  setCloseFlowHooksForTests({
    confirm: () => new Promise<boolean>((resolve) => { releaseBox.release = resolve; }),
  });
  requestCloseTabs(["a", "b"], "close-others");
  answerProbe("a", refA, true);
  answerProbe("b", refB, true);
  await flush();
  // while the dialog waits, a is invalidated (its process crashed, say)
  invalidateCloseProbe("a", "error");
  expect(tabs()["a"]).toBe(undefined);
  releaseBox.release?.(false); // user picks Stay
  await flush();
  expect(tabs()["a"]).toBe(undefined); // never resurrected
  expect(tabs()["b"]).toBeTruthy();
  expect(refB.ended).toEqual(refB.began);
  teardown();
});

test("pinned and favorite tabs are never closed by the single-close path", () => {
  teardown();
  installTabs([]);
  tabs.set({
    pin: tab("pin", "s1", { kind: "pinned" }),
    fav: tab("fav", "s1", { kind: "favorite" }),
  });
  fakeRef("pin");
  fakeRef("fav");
  requestCloseTab("pin", "tab-button");
  requestCloseTab("fav", "tab-button");
  expect(tabs()["pin"]).toBeTruthy();
  expect(tabs()["fav"]).toBeTruthy();
  expect(closeFlowPendingCount()).toBe(0);
  teardown();
});

// — private-tab quit warning (C7) —
//
// every quit attempt passes the count-only private warning before any probe.
// these tests drive the state machine through the confirmPrivateQuit hook
// seam; the real AlertDialog wiring is covered by the opened-app tests in
// window-lifecycle.test.ts.

function makeIncognito(id: string) {
  tabs.set({ ...tabs(), [id]: { ...tabs()[id], incognito: true } });
}

function pendingPrivateConfirmations(store: ((value: boolean) => void)[], counts: number[]) {
  return {
    confirmPrivateQuit: (count: number) => new Promise<boolean>((resolve) => {
      counts.push(count);
      store.push(resolve);
    }),
  };
}

test("incognitoQuitCount counts every live incognito entity exactly once", () => {
  expect(incognitoQuitCount({})).toBe(0);
  expect(incognitoQuitCount({ a: { id: "a" }, b: { id: "b", incognito: false } })).toBe(0);
  // awake, sleeping and non-normal kinds all count alike: the function is
  // state-independent because every live entity is equally unrecoverable
  expect(incognitoQuitCount({
    p: { id: "p", incognito: true },
    q: { id: "q", incognito: true },
    n: { id: "n" },
  })).toBe(2);
  // a pathological double-keyed entity is one tab, not two
  expect(incognitoQuitCount({
    p: { id: "p", incognito: true },
    alias: { id: "p", incognito: true },
  })).toBe(1);
});

test("privateQuitCopy interpolates the count and nothing else", () => {
  const one = privateQuitCopy(1);
  expect(one.title).toBe("Quit and close private tab?");
  expect(one.description).toBe(
    "1 private tab is not included in session restore. If you quit now, it will be closed and cannot be recovered.",
  );
  expect(one.cancelLabel).toBe("Cancel");
  expect(one.quitLabel).toBe("Quit");
  const two = privateQuitCopy(2);
  expect(two.title).toBe("Quit and close private tabs?");
  expect(two.description).toBe(
    "2 private tabs are not included in session restore. If you quit now, they will be closed and cannot be recovered.",
  );
  // the exact-match assertions above are the no-page-data proof: the count
  // is the only interpolation the copy truth performs
});

test("quit without incognito tabs never shows the private warning and probes at once", async () => {
  teardown();
  installTabs(["a"]);
  const ref = fakeRef("a");
  let quits = 0;
  let privateConfirms = 0;
  setCloseFlowHooksForTests({ confirmPrivateQuit: async () => { privateConfirms += 1; return false; } });
  handleQuitRequest(() => { quits += 1; }, () => {});
  expect(ref.began.length).toBe(1); // the probe batch starts synchronously, unchanged
  answerProbe("a", ref, false);
  await flush();
  expect(privateConfirms).toBe(0);
  expect(quits).toBe(1);
  teardown();
});

test("incognito cancel runs no probes, cancels exactly once and unwedges", async () => {
  teardown();
  installTabs(["a"]);
  makeIncognito("a");
  const ref = fakeRef("a");
  let quits = 0;
  let cancels = 0;
  const counts: number[] = [];
  setCloseFlowHooksForTests({
    confirmPrivateQuit: async (count) => { counts.push(count); return false; },
  });
  handleQuitRequest(() => { quits += 1; }, () => { cancels += 1; });
  expect(ref.began.length).toBe(0); // the warning comes before any probe
  await flush();
  expect(counts).toEqual([1]);
  expect(cancels).toBe(1);
  expect(quits).toBe(0);
  expect(ref.began.length).toBe(0); // probes never ran, not even late
  expect(tabs()["a"]).toBeTruthy(); // nothing was torn down
  // the machine is not wedged: a later quit request prompts again
  handleQuitRequest(() => { quits += 1; }, () => { cancels += 1; });
  await flush();
  expect(counts).toEqual([1, 1]);
  expect(cancels).toBe(2);
  expect(quits).toBe(0);
  teardown();
});

test("incognito approval probes only after the warning resolves, then quits", async () => {
  teardown();
  installTabs(["a"]);
  makeIncognito("a");
  const ref = fakeRef("a");
  let quits = 0;
  let cancels = 0;
  const counts: number[] = [];
  setCloseFlowHooksForTests({
    confirmPrivateQuit: async (count) => { counts.push(count); return true; },
  });
  handleQuitRequest(() => { quits += 1; }, () => { cancels += 1; });
  expect(ref.began.length).toBe(0); // nothing probes while the warning is open
  await flush();
  expect(counts).toEqual([1]);
  expect(ref.began.length).toBe(1); // approval starts the unchanged probe batch
  expect(quits).toBe(0);
  answerProbe("a", ref, false);
  await flush();
  expect(quits).toBe(1);
  expect(cancels).toBe(0);
  teardown();
});

test("an approved private warning still honors beforeunload protection afterwards", async () => {
  teardown();
  installTabs(["a"]);
  makeIncognito("a");
  const ref = fakeRef("a");
  let quits = 0;
  let cancels = 0;
  const events: string[] = [];
  setCloseFlowHooksForTests({
    confirmPrivateQuit: async () => { events.push("private-warning"); return true; },
    confirm: async () => { events.push("beforeunload-confirm"); return false; },
  });
  handleQuitRequest(() => { quits += 1; }, () => { cancels += 1; });
  await flush();
  answerProbe("a", ref, true); // the page is protected
  await flush();
  // the two prompts are sequential and intentionally ordered: private first
  expect(events).toEqual(["private-warning", "beforeunload-confirm"]);
  expect(quits).toBe(0);
  expect(cancels).toBe(1); // Stay cancels the quit exactly once
  teardown();
});

test("repeated quit requests coalesce while the private warning is open", async () => {
  teardown();
  installTabs(["a"]);
  makeIncognito("a");
  const ref = fakeRef("a");
  let quits = 0;
  let cancels = 0;
  const resolves: ((value: boolean) => void)[] = [];
  const counts: number[] = [];
  setCloseFlowHooksForTests(pendingPrivateConfirmations(resolves, counts));
  handleQuitRequest(() => { quits += 1; }, () => { cancels += 1; });
  handleQuitRequest(() => { quits += 1; }, () => { cancels += 1; });
  handleQuitRequest(() => { quits += 1; }, () => { cancels += 1; });
  await flush();
  expect(resolves.length).toBe(1); // exactly one dialog, never a stack
  resolves[0](false);
  await flush();
  expect(cancels).toBe(1); // the shared pending request is answered exactly once
  expect(quits).toBe(0);
  expect(ref.began.length).toBe(0);
  teardown();
});

test("quit requested during a window close warns only after that close settles", async () => {
  teardown();
  installTabs(["a"]);
  tabs.set({ ...tabs(), p: tab("p", "s1", { incognito: true }) });
  const win2 = registerBrowserWindow(createBrowserWindowModel("win2"));
  win2.layout.set(layoutWith([group(9, ["tab:p"], 0)]));
  tabOwners.set({ a: "main", p: "win2" });
  const refA = fakeRef("a");
  const refP = fakeRef("p");
  let closes = 0;
  let quits = 0;
  let cancels = 0;
  const resolves: ((value: boolean) => void)[] = [];
  const counts: number[] = [];
  setCloseFlowHooksForTests(pendingPrivateConfirmations(resolves, counts));
  requestWindowClose("main", () => { closes += 1; });
  handleQuitRequest(() => { quits += 1; }, () => { cancels += 1; });
  expect(resolves.length).toBe(0); // deferred behind the window close: no warning yet
  expect(refP.began.length).toBe(0);
  answerProbe("a", refA, false);
  await flush();
  expect(closes).toBe(1);
  expect(resolves.length).toBe(1); // the deferred quit now starts with the warning
  expect(refP.began.length).toBe(0); // still no probes ahead of it
  resolves[0](true);
  await flush();
  expect(refA.began.length).toBe(2); // the quit batch re-probes the survivor of the close
  expect(refP.began.length).toBe(1);
  answerProbe("a", refA, false);
  answerProbe("p", refP, false);
  await flush();
  expect(quits).toBe(1);
  expect(cancels).toBe(0);
  teardown();
});

test("a window close starting while the private warning is open defers the approved quit", async () => {
  teardown();
  installTabs(["p"]);
  makeIncognito("p");
  const refP = fakeRef("p");
  let closes = 0;
  let quits = 0;
  let cancels = 0;
  const resolves: ((value: boolean) => void)[] = [];
  const counts: number[] = [];
  setCloseFlowHooksForTests(pendingPrivateConfirmations(resolves, counts));
  handleQuitRequest(() => { quits += 1; }, () => { cancels += 1; });
  await flush();
  expect(resolves.length).toBe(1);
  // a window close becomes active while the warning is unanswered
  requestWindowClose("main", () => { closes += 1; });
  expect(refP.began.length).toBe(1); // the window close's own probe
  resolves[0](true);
  await flush();
  // approval must re-check: the quit neither runs nor probes nor is lost
  expect(quits).toBe(0);
  expect(cancels).toBe(0);
  expect(refP.began.length).toBe(1);
  // when the window close settles, the deferred quit is a fresh attempt: the
  // incognito entity still exists, so the warning is shown again
  answerProbe("p", refP, false);
  await flush();
  expect(closes).toBe(1);
  expect(resolves.length).toBe(2);
  expect(quits).toBe(0);
  expect(refP.began.length).toBe(1);
  resolves[1](true);
  await flush();
  expect(refP.began.length).toBe(2); // now the quit batch probes
  answerProbe("p", refP, false);
  await flush();
  expect(quits).toBe(1);
  expect(cancels).toBe(0);
  teardown();
});

test("a deferred quit whose private tabs disappeared skips the second warning", async () => {
  teardown();
  installTabs(["p"]);
  makeIncognito("p");
  tabs.set({ ...tabs(), n: tab("n", "s1") });
  const win2 = registerBrowserWindow(createBrowserWindowModel("win2"));
  win2.layout.set(layoutWith([group(9, ["tab:n"], 0)]));
  tabOwners.set({ p: "main", n: "win2" });
  const refP = fakeRef("p");
  const refN = fakeRef("n");
  let closes = 0;
  let quits = 0;
  let cancels = 0;
  const resolves: ((value: boolean) => void)[] = [];
  const counts: number[] = [];
  setCloseFlowHooksForTests(pendingPrivateConfirmations(resolves, counts));
  handleQuitRequest(() => { quits += 1; }, () => { cancels += 1; });
  await flush();
  expect(resolves.length).toBe(1);
  requestWindowClose("main", () => { closes += 1; });
  resolves[0](true);
  await flush();
  expect(quits).toBe(0); // deferred behind the window close
  // the window close destroys the incognito entity, as releaseTabsOfWindow
  // does in production: by the time the close settles nothing private remains
  const entities = { ...tabs() };
  delete entities.p;
  tabs.set(entities);
  answerProbe("p", refP, false);
  await flush();
  expect(closes).toBe(1);
  // the count is re-derived for the fresh attempt: zero now, so the quit
  // proceeds straight to the probe batch without a second warning
  expect(resolves.length).toBe(1);
  expect(refN.began.length).toBe(1);
  answerProbe("n", refN, false);
  await flush();
  expect(quits).toBe(1);
  expect(cancels).toBe(0);
  teardown();
});

test("a private-warning dialog error or rejection fails closed toward cancel", async () => {
  teardown();
  installTabs(["a"]);
  makeIncognito("a");
  const ref = fakeRef("a");
  let quits = 0;
  let cancels = 0;
  setCloseFlowHooksForTests({
    confirmPrivateQuit: async () => { throw new Error("dialog died"); },
  });
  handleQuitRequest(() => { quits += 1; }, () => { cancels += 1; });
  await flush();
  expect(cancels).toBe(1);
  expect(quits).toBe(0);
  expect(ref.began.length).toBe(0); // no probes: the error never reaches the batch
  expect(tabs()["a"]).toBeTruthy();
  // a rejection rather than a throw fails closed identically
  setCloseFlowHooksForTests({ confirmPrivateQuit: () => Promise.reject(new Error("nope")) });
  handleQuitRequest(() => { quits += 1; }, () => { cancels += 1; });
  await flush();
  expect(cancels).toBe(2);
  expect(quits).toBe(0);
  expect(ref.began.length).toBe(0);
  teardown();
});

test("sleeping and unmounted incognito entities count toward the warning", async () => {
  teardown();
  installTabs([]);
  tabs.set({
    p: tab("p", "s1", { incognito: true, sleeping: true }),
    q: tab("q", "s1", { incognito: true }), // awake but unmounted: no live ref either
    n: tab("n", "s1"), // normal and ref-less: never counts
  });
  let quits = 0;
  let cancels = 0;
  const counts: number[] = [];
  setCloseFlowHooksForTests({
    confirmPrivateQuit: async (count) => { counts.push(count); return true; },
  });
  handleQuitRequest(() => { quits += 1; }, () => { cancels += 1; });
  await flush();
  expect(counts).toEqual([2]); // both incognito entities count despite no live refs
  expect(quits).toBe(1); // nothing awake to probe: approval quits at once
  expect(cancels).toBe(0);
  teardown();
});

test("a test reset retires an unanswered private warning", async () => {
  teardown();
  installTabs(["a"]);
  makeIncognito("a");
  const ref = fakeRef("a");
  let quits = 0;
  let cancels = 0;
  const resolves: ((value: boolean) => void)[] = [];
  const counts: number[] = [];
  setCloseFlowHooksForTests(pendingPrivateConfirmations(resolves, counts));
  handleQuitRequest(() => { quits += 1; }, () => { cancels += 1; });
  await flush();
  expect(resolves.length).toBe(1);
  resetCloseFlowStateForTests(); // the harness resets while the dialog is unanswered
  resolves[0](true); // the stale approval arrives afterwards
  await flush();
  expect(quits).toBe(0); // it invokes nothing: no quit, no cancel, no probes
  expect(cancels).toBe(0);
  expect(ref.began.length).toBe(0);
  expect(closeFlowPendingCount()).toBe(0);
  // and a fresh quit request starts cleanly in the new generation
  setCloseFlowHooksForTests({ confirmPrivateQuit: async () => true });
  handleQuitRequest(() => { quits += 1; }, () => { cancels += 1; });
  await flush();
  expect(ref.began.length).toBe(1);
  answerProbe("a", ref, false);
  await flush();
  expect(quits).toBe(1);
  teardown();
});
