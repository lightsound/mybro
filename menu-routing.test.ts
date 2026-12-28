import { test, open, expect, type App } from "nsh/test";
import type { PersistedV5 } from "./src/persist";
import { mwSavedSession as savedSession } from "./multiwindow-test-fixtures";

function openApp() {
  return open("./App.tsx", {
    width: 1200,
    height: 800,
    platform: "macos",
  });
}

function ownedTabIds(saved: PersistedV5, windowId: string): string[] {
  return Object.entries(saved.tabOwners ?? {})
    .filter(([, owner]) => owner === windowId)
    .map(([tabId]) => tabId);
}

async function waitForOwnedTab(app: App, windowId: string): Promise<string> {
  let found: string | null = null;
  await app.waitUntil(() => {
    found = ownedTabIds(savedSession(app), windowId)[0] ?? null;
    return found != null;
  });
  if (found == null) throw new Error(`no owned tab persisted for ${windowId}`);
  return found;
}

async function focusWindow(app: App, windowId: string) {
  const tabId = await waitForOwnedTab(app, windowId);
  await app.press(`id:win:${windowId}:tab-row:${tabId}`);
  await app.waitUntil(() => app.window(windowId).state()?.focused === true);
}

async function openTwoWindows() {
  const app = await openApp();
  await app.wait(1200);
  await app.keyboard.press("mod+n");
  await app.waitUntil(() => app.windowIds().length === 2);
  const ids = app.windowIds();
  expect(ids[0]).toBe("main");
  await app.waitUntil(() => app.window(ids[1]).state()?.focused === true);
  await waitForOwnedTab(app, "main");
  await waitForOwnedTab(app, ids[1]);
  return { app, ids, second: ids[1] };
}

function paletteId(windowId: string): string {
  return `id:win:${windowId}:command-palette`;
}

async function closePalette(app: App, windowId: string) {
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count(paletteId(windowId)) === 0);
}

test("New Tab and New Private Tab menu shortcuts open the palette in the focused browser window", async () => {
  const { app, second } = await openTwoWindows();

  await focusWindow(app, "main");
  await app.keyboard.press("mod+t");
  await app.waitUntil(() => app.count(paletteId("main")) === 1);
  expect(app.count(paletteId(second))).toBe(0);
  expect(app.texts().indexOf("New Tab")).toBeGreaterThanOrEqual(0);
  expect(app.texts().indexOf("New Tab")).toBeLessThan(app.texts().indexOf("New Private Tab"));
  await closePalette(app, "main");

  await focusWindow(app, second);
  await app.keyboard.press("mod+t");
  await app.waitUntil(() => app.count(paletteId(second)) === 1);
  expect(app.count(paletteId("main"))).toBe(0);
  await closePalette(app, second);

  await app.keyboard.press("mod+shift+n");
  await app.waitUntil(() => app.count(paletteId(second)) === 1);
  expect(app.count(paletteId("main"))).toBe(0);
  expect(app.texts().indexOf("New Private Tab")).toBeGreaterThanOrEqual(0);
  expect(app.texts().indexOf("New Private Tab")).toBeLessThan(app.texts().indexOf("New Tab"));
}, 30000);

test("window-scoped Close Tab and the Reopen menu shortcut hit the focused browser window", async () => {
  const { app, second } = await openTwoWindows();
  const initialMainTab = await waitForOwnedTab(app, "main");
  const initialSecondTab = await waitForOwnedTab(app, second);

  await focusWindow(app, "main");
  await app.keyboard.press("mod+w");
  await app.waitUntil(() => savedSession(app).tabs?.[initialMainTab] == null, { timeout: 7000 });
  let saved = savedSession(app);
  expect(saved.tabs[initialSecondTab]).toBeTruthy();
  expect(saved.tabOwners[initialSecondTab]).toBe(second);

  await focusWindow(app, second);
  await app.keyboard.press("mod+shift+t");
  await app.waitUntil(() => ownedTabIds(savedSession(app), second).length === 2, { timeout: 7000 });
  saved = savedSession(app);
  const reopenedId = ownedTabIds(saved, second).find((id) => id !== initialSecondTab);
  expect(reopenedId).toBeTruthy();
  expect(saved.tabOwners[initialMainTab]).toBeUndefined();

  const mainRow = saved.windows.find((window) => window.id === "main");
  const secondRow = saved.windows.find((window) => window.id === second);
  expect(JSON.stringify(secondRow!.layout!.center).includes(`tab:${reopenedId}`)).toBe(true);
  expect(JSON.stringify(mainRow!.layout!.center).includes(`tab:${reopenedId}`)).toBe(false);
}, 30000);

test("the Close Window menu shortcut closes the focused browser window only", async () => {
  const { app, second } = await openTwoWindows();
  try {
    await app.screenshot();
  } catch {
    console.log("CLOSE WINDOW SKIP: platform menu roles are inert under the headless target");
    return;
  }
  const secondTab = await waitForOwnedTab(app, second);

  await focusWindow(app, second);
  await app.keyboard.press("mod+shift+w");
  await app.waitUntil(() => app.windowIds().length === 1, { timeout: 7000 });

  expect(app.windowIds()).toEqual(["main"]);
  const saved = savedSession(app);
  expect(saved.windows.map((window) => window.id)).toEqual(["main"]);
  expect(saved.tabOwners[secondTab]).toBeUndefined();
  expect(saved.tabs[secondTab]).toBeTruthy();
}, 30000);
