import { expect, open, test, type App } from "nsh/test";
import { mwSavedSession, mwStorageOf, mwTwoLiveSeed, mwWaitForWindowCount as waitForWindowCount } from "./multiwindow-test-fixtures";
import type { PersistedV5 } from "./src/persist";

function openApp(storage?: Record<string, string>, clock = false) {
  return open("./App.tsx", {
    width: 1200,
    height: 800,
    platform: "macos",
    network: "live",
    ...(storage ? { storage } : {}),
    ...(clock ? { clock: {} } : {}),
  });
}

async function focusOwnedRow(app: App, windowId: string, tabId: string) {
  // Foreground-target injection is not a user mouse-down at the window-server
  // level: the first synthetic press can land while activation is still
  // settling. Retry the benign row activation and still fail if the owning
  // window never becomes focused.
  const start = Date.now();
  while (Date.now() - start < 7000) {
    await app.press(`id:win:${windowId}:tab-row:${tabId}`);
    await app.wait(300);
    if (app.window(windowId).state()?.focused === true) return;
  }
  throw new Error(`${windowId} never became focused after pressing ${tabId}: ${JSON.stringify({ main: app.window("main").state()?.focused, win2: app.window("win2").state()?.focused })}`);
}

test("two windows keep independent active spaces on the real window composition", async () => {
  const seed = mwTwoLiveSeed();
  seed.tabs.b.spaceId = "s2";
  seed.windows[1].activeSpaceId = "s2";
  const app = await openApp(mwStorageOf(seed));
  await waitForWindowCount(app, 2);
  await app.wait(800);

  await focusOwnedRow(app, "main", "a");
  await app.keyboard.press("ctrl+2");
  await app.waitUntil(() => mwSavedSession(app).windows?.find((window) => window.id === "main")?.activeSpaceId === "s2");
  let saved = mwSavedSession(app);
  expect(saved.windows.find((window) => window.id === "win2")?.activeSpaceId).toBe("s2");

  await focusOwnedRow(app, "win2", "b");
  await app.keyboard.press("ctrl+1");
  await app.waitUntil(() => mwSavedSession(app).windows?.find((window) => window.id === "win2")?.activeSpaceId === "s1");
  saved = mwSavedSession(app);
  expect(saved.windows.find((window) => window.id === "main")?.activeSpaceId).toBe("s2");
}, 30000);


test("activating a foreign-owned row in one real window focuses its owning window", async () => {
  const app = await openApp(mwStorageOf(mwTwoLiveSeed()));
  await waitForWindowCount(app, 2);
  await app.wait(800);

  await focusOwnedRow(app, "main", "a");
  expect(app.window("win2").state()?.focused).toBe(false);
  const start = Date.now();
  while (app.window("win2").state()?.focused !== true && Date.now() - start < 7000) {
    await app.press("id:win:main:tab-row:b");
    await app.wait(300);
  }
  expect(app.window("win2").state()?.focused).toBe(true);
  expect(app.window("main").state()?.focused).toBe(false);
  const saved = mwSavedSession(app);
  expect(saved.tabOwners.b).toBe("win2");
  expect(saved.tabs.b.sleeping).toBe(false);
}, 30000);


function ownedTabIds(saved: PersistedV5, windowId: string): string[] {
  return Object.entries(saved.tabOwners ?? {})
    .filter(([, owner]) => owner === windowId)
    .map(([tabId]) => tabId as string);
}

async function createPaletteTab(app: App, windowId: string, focusTabId: string): Promise<string> {
  await focusOwnedRow(app, windowId, focusTabId);
  const before = new Set(ownedTabIds(mwSavedSession(app), windowId));
  await app.keyboard.press("mod+t");
  await app.waitUntil(() => app.count(`id:win:${windowId}:command-palette`) === 1, { timeout: 5000 });
  await app.press("New Tab");
  let created: string | null = null;
  await app.waitUntil(() => {
    created = ownedTabIds(mwSavedSession(app), windowId).find((id) => !before.has(id)) ?? null;
    return created !== null;
  }, { timeout: 5000 });
  return created!;
}

test("palette-created tabs are owned by the real window whose palette created them", async () => {
  const app = await openApp(mwStorageOf(mwTwoLiveSeed()));
  await waitForWindowCount(app, 2);
  await app.wait(800);

  const mainCreated = await createPaletteTab(app, "main", "a");
  const secondCreated = await createPaletteTab(app, "win2", "b");
  expect(mainCreated).not.toBe(secondCreated);
  const saved = mwSavedSession(app);
  expect(saved.tabOwners[mainCreated]).toBe("main");
  expect(saved.tabOwners[secondCreated]).toBe("win2");
  const mainLayout = JSON.stringify(saved.windows.find((window) => window.id === "main")?.layout!.center);
  const secondLayout = JSON.stringify(saved.windows.find((window) => window.id === "win2")?.layout!.center);
  expect(mainLayout.includes(`tab:${mainCreated}`)).toBe(true);
  expect(secondLayout.includes(`tab:${mainCreated}`)).toBe(false);
  expect(secondLayout.includes(`tab:${secondCreated}`)).toBe(true);
  expect(mainLayout.includes(`tab:${secondCreated}`)).toBe(false);
}, 30000);
