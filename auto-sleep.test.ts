import { test, expect } from "nsh/test";
import { tabs } from "./src/state";
import { autoSleepDue, closeTab, sleepTab } from "./src/store";
import { downloadingTabs } from "./src/downloads";
import { handleMediaCaptureEvent, mediaCaptureTabs, mediaPlayingTabs } from "./src/media";
import { ensureMainBrowserWindow } from "./src/windows";
import type { DockAreaLayout } from "nsh/base";
import { group, layoutWith, tabEntity } from "./test-fixtures";

const NOW = 10_000_000_000;
const OLD = NOW - 40 * 60 * 1000; // past the 30 minute threshold
const RECENT = NOW - 60 * 1000;

const tab = (id: string, spaceId: string, extra: Record<string, unknown> = {}) =>
  tabEntity(id, { url: "https://example.com", title: "", spaceId, lastActiveAt: OLD, ...extra });

function installMainLayout(current: DockAreaLayout | null) {
  const main = ensureMainBrowserWindow();
  main.activeSpaceId.set("s1");
  main.layout.set(current);
}

// the visible space's group shows "vis"; the parking group after it holds the
// other space's awake tabs, its own activeIndex panel included
test("autoSleepDue spares only panels actually on screen", () => {
  tabs.set({
    vis: tab("vis", "s1"),
    bgS1: tab("bgS1", "s1"),
    pin: tab("pin", "s1", { kind: "pinned" }),
    parked: tab("parked", "s2"),
    parkedBg: tab("parkedBg", "s2"),
    freshParked: tab("freshParked", "s2", { lastActiveAt: RECENT }),
    fav: tab("fav", "s2", { kind: "favorite" }),
    asleep: tab("asleep", "s1", { sleeping: true }),
  });
  installMainLayout(layoutWith([
    group(2, ["tab:vis", "tab:bgS1", "tab:pin", "tab:asleep"], 0),
    group(3, ["tab:parked", "tab:parkedBg", "tab:freshParked", "tab:fav"], 0),
  ]));
  downloadingTabs.set(new Set());
  expect(autoSleepDue(NOW).sort()).toEqual(["bgS1", "parked", "parkedBg"]);
});

test("autoSleepDue spares a tab with a download in flight", () => {
  tabs.set({
    dl: tab("dl", "s2"),
    parkedBg: tab("parkedBg", "s2"),
  });
  installMainLayout(layoutWith([group(2, [], 0), group(3, ["tab:dl", "tab:parkedBg"], 0)]));
  downloadingTabs.set(new Set(["dl"]));
  expect(autoSleepDue(NOW)).toEqual(["parkedBg"]);
});

test("autoSleepDue spares a tab with playing media", () => {
  tabs.set({
    media: tab("media", "s2"),
    parkedBg: tab("parkedBg", "s2"),
  });
  installMainLayout(layoutWith([group(2, [], 0), group(3, ["tab:media", "tab:parkedBg"], 0)]));
  downloadingTabs.set(new Set());
  mediaPlayingTabs.set(new Set(["media"]));
  expect(autoSleepDue(NOW)).toEqual(["parkedBg"]);
  mediaPlayingTabs.set(new Set());
});

test("autoSleepDue spares a tab using camera or microphone capture", () => {
  tabs.set({
    capture: tab("capture", "s2"),
    parkedBg: tab("parkedBg", "s2"),
  });
  installMainLayout(layoutWith([group(2, [], 0), group(3, ["tab:capture", "tab:parkedBg"], 0)]));
  downloadingTabs.set(new Set());
  mediaCaptureTabs.set(new Set(["capture"]));
  expect(autoSleepDue(NOW)).toEqual(["parkedBg"]);
  mediaCaptureTabs.set(new Set());
});

test("sleepTab clears the tab's runtime capture exemption", () => {
  tabs.set({ capture: tab("capture", "s2") });
  installMainLayout(layoutWith([group(2, [], 0), group(3, ["tab:capture"], 0)]));
  expect(handleMediaCaptureEvent("capture", { camera: true, microphone: false })).toBe(true);
  expect(mediaCaptureTabs().has("capture")).toBe(true);
  sleepTab("capture");
  expect(mediaCaptureTabs().has("capture")).toBe(false);
});

test("closeTab clears the tab's runtime capture exemption", () => {
  tabs.set({ closeCapture: tab("closeCapture", "s2") });
  installMainLayout(layoutWith([group(2, [], 0), group(3, ["tab:closeCapture"], 0)]));
  expect(handleMediaCaptureEvent("closeCapture", { camera: false, microphone: true })).toBe(true);
  expect(mediaCaptureTabs().has("closeCapture")).toBe(true);
  closeTab("closeCapture");
  expect(mediaCaptureTabs().has("closeCapture")).toBe(false);
});

test("autoSleepDue is empty without a layout", () => {
  tabs.set({ vis: tab("vis", "s1") });
  installMainLayout(null);
  expect(autoSleepDue(NOW)).toEqual([]);
});
