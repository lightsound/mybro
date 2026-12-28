import { test, expect } from "nsh/test";
import { spaces, tabMru, tabs } from "./src/state";
import {
  handleCloseProbeResult, setCloseFlowHooksForTests,
} from "./src/closeflow";
import { webRefs } from "./src/webrefs";
import { closeBrowserWindow } from "./src/window-lifecycle";
import {
  createBrowserWindowModel, registerBrowserWindow, tabOwners, windowModels,
} from "./src/windows";
import type { MyBroWebViewRef } from "./src/panels/mybro-webview";
import type { DockAreaLayout } from "nsh/base";
import { flushMicrotasks, resetCloseFlowWorld, tabEntity as ent } from "./test-fixtures";

const layoutWith = (keys: string[], id = 2): DockAreaLayout => ({
  center: { type: "split", id: 1, axis: "horizontal", children: [{ type: "tabs", id, panels: keys, activeIndex: 0 }], sizes: [null] },
});

function fakeRef(tabId: string) {
  const record = {
    began: [] as number[],
    ended: [] as number[],
    ref: {
      browserClose() {},
      beginCloseProbe(token: number) { record.began.push(token); },
      endCloseProbe(token: number) { record.ended.push(token); },
    },
  };
  webRefs.set(tabId, record.ref as MyBroWebViewRef);
  return record;
}

function answerProbe(tabId: string, record: { began: number[] }, cancel: boolean) {
  handleCloseProbeResult(tabId, {
    token: record.began[record.began.length - 1],
    result: { cancel, framesProbed: 1, inaccessibleFrames: 0, errors: 0 },
  });
}

const flush = (times = 8) => flushMicrotasks(times);

function reset() {
  resetCloseFlowWorld();
  spaces.set([{ id: "s1", name: "Main", icon: "🏠" }]);
  tabMru.set([]);
}

function installWindow(windowId: string, tabId: string) {
  const model = registerBrowserWindow(createBrowserWindowModel(windowId));
  model.activeSpaceId.set("s1");
  model.layout.set(layoutWith([`tab:${tabId}`], windowId === "main" ? 2 : 4));
  tabOwners.set({ ...tabOwners(), [tabId]: windowId });
}

test("closeBrowserWindow preserves ownership on Stay and releases it after approval", async () => {
  reset();
  tabs.set({ a: ent("a"), b: ent("b") });
  installWindow("main", "a");
  installWindow("win2", "b");
  const refB = fakeRef("b");
  setCloseFlowHooksForTests({ confirm: async () => false });

  closeBrowserWindow("win2");
  answerProbe("b", refB, true);
  await flush();

  expect(windowModels().win2).toBeTruthy();
  expect(tabOwners().b).toBe("win2");
  expect(tabs().b).toBeTruthy();

  setCloseFlowHooksForTests({ confirm: async () => true });
  closeBrowserWindow("win2");
  answerProbe("b", refB, true);
  await flush();

  expect(windowModels().win2).toBeUndefined();
  expect(tabOwners().b).toBeUndefined();
  expect(tabs().b).toBeTruthy();
  expect(webRefs.has("b")).toBe(false);
  expect(windowModels().main).toBeTruthy();
  expect(tabOwners().a).toBe("main");
  reset();
});
