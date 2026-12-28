import { test, open, expect, type App } from "nsh/test";
import { SAVE_KEY_V5 } from "./src/persist";
import type { DockAreaLayout } from "nsh/base";
import { tabAt as ent } from "./test-fixtures";
import { mwSavedSession as savedSession, mwWaitForWindowCount as waitForWindowCount } from "./multiwindow-test-fixtures";

function shellLayout(panels: string[], base: number): DockAreaLayout {
  return {
    center: {
      type: "split", id: base, axis: "horizontal",
      children: [{ type: "tabs", id: base + 1, panels, activeIndex: 0 }],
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

function storageOf(state: unknown) {
  return { [SAVE_KEY_V5]: JSON.stringify(state) };
}

function twoWindowEmptySeed() {
  return {
    tabs: {
      c: ent("c", "https://c.example", "Crest", { sleeping: true, order: 1 }),
      d: ent("d", "https://d.example", "Dawn", { sleeping: true, order: 2 }),
    },
    spaces: [
      { id: "s1", name: "Main", icon: "🏠" },
      { id: "s2", name: "Work", icon: "🛠" },
    ],
    windows: [
      { id: "main", activeSpaceId: "s1", layout: shellLayout([], 1), arrangementsBySpace: { s1: [["tab:c"]] } },
      { id: "win2", activeSpaceId: "s2", layout: shellLayout([], 21), arrangementsBySpace: { s2: [["tab:d"]] } },
    ],
    tabOwners: {},
  };
}

function twoWindowLiveSeed() {
  return {
    tabs: {
      a: ent("a", "https://a.example", "Alpha", { order: 1 }),
      b: ent("b", "https://b.example", "Beta", { order: 2 }),
    },
    spaces: [{ id: "s1", name: "Main", icon: "🏠" }],
    windows: [
      { id: "main", activeSpaceId: "s1", layout: shellLayout(["tab:a"], 1), arrangementsBySpace: {} },
      { id: "win2", activeSpaceId: "s1", layout: shellLayout(["tab:b"], 21), arrangementsBySpace: {} },
    ],
    tabOwners: { a: "main", b: "win2" } as Record<string, string>,
  };
}

function openApp(storage?: Record<string, string>) {
  return open("./App.tsx", {
    width: 1200,
    height: 800,
    platform: "macos",
    ...(storage ? { storage } : {}),
  });
}

// opens the app on a seed that must leave exactly this one window, and lets
// it settle
async function openToOneWindow(seed: unknown, windowId: string, settleMs: number) {
  const app = await openApp(storageOf(seed));
  await waitForWindowCount(app, 1);
  expect(app.windowIds()).toEqual([windowId]);
  expect(app.window(windowId).state()).not.toBe(null);
  await app.wait(settleMs);
  return app;
}

test("fresh launch opens only the declarative main window", async () => {
  const app = await openApp();
  await app.wait(1200);
  expect(app.windowIds()).toEqual(["main"]);
  expect(app.window("main").state()).not.toBe(null);
}, 30000);

test("New Window opens a focused unique window with its own fresh tab", async () => {
  const app = await openApp();
  await app.wait(1200);
  await app.keyboard.press("mod+n");
  await waitForWindowCount(app, 2);
  const ids = app.windowIds();
  expect(ids[0]).toBe("main");
  expect(ids[1].startsWith("win:")).toBe(true);
  expect(app.window(ids[1]).state()?.focused).toBe(true);
  await app.wait(1000);
  const saved = savedSession(app);
  const row = saved.windows.find((window) => window.id === ids[1]);
  const owned = Object.entries(saved.tabOwners).filter(([, owner]) => owner === ids[1]);
  expect(saved.windows).toHaveLength(2);
  expect(row).toBeTruthy();
  expect(JSON.stringify(row!.layout!.center).includes("tab:")).toBe(true);
  expect(owned).toHaveLength(1);
  expect(saved.tabs[owned[0][0] as string]?.url).toBe("");
  expect(app.storage()["nsh.window:main"]).toBeTruthy();
  expect(app.storage()[`nsh.window:${ids[1]}`]).toBeTruthy();
}, 30000);

test("repeated New Window commands allocate distinct stable window ids", async () => {
  const app = await openApp();
  await app.wait(1000);
  await app.keyboard.press("mod+n");
  await app.keyboard.press("mod+n");
  await waitForWindowCount(app, 3);
  const ids = app.windowIds();
  expect(new Set(ids).size).toBe(3);
  expect(ids.slice(1).every((id) => id.startsWith("win:"))).toBe(true);
  await app.wait(800);
  expect(savedSession(app).windows.map((window) => window.id)).toEqual(ids);
}, 30000);

test("two persisted windows open as real windows and survive a storage round trip", async () => {
  const first = await openApp(storageOf(twoWindowEmptySeed()));
  await waitForWindowCount(first, 2);
  await first.wait(1000);
  expect(new Set(first.windowIds())).toEqual(new Set(["main", "win2"]));
  expect(first.window("main").state()).not.toBe(null);
  expect(first.window("win2").state()).not.toBe(null);
  const saved = savedSession(first);
  expect(saved.windows.map((window) => [window.id, window.activeSpaceId])).toEqual([["main", "s1"], ["win2", "s2"]]);
  expect(saved.windows[0].arrangementsBySpace).toEqual({ s1: [["tab:c"]] });
  expect(saved.windows[1].arrangementsBySpace).toEqual({ s2: [["tab:d"]] });

  const second = await openApp({ [SAVE_KEY_V5]: first.storage()[SAVE_KEY_V5] });
  await waitForWindowCount(second, 2);
  expect(new Set(second.windowIds())).toEqual(new Set(["main", "win2"]));
  expect(second.window("main").state()).not.toBe(null);
  expect(second.window("win2").state()).not.toBe(null);
}, 30000);

test("a v5 session without a main window restores only the persisted windows", async () => {
  const seed = twoWindowLiveSeed();
  seed.windows = seed.windows.filter((window) => window.id !== "main");
  seed.tabOwners = { b: "win2" };
  const app = await openToOneWindow(seed, "win2", 1000);
  const saved = savedSession(app);
  expect(saved.tabOwners).toEqual({ b: "win2" });
  expect(saved.windows.map((window) => window.id)).toEqual(["win2"]);
  expect(saved.windows[0].activeSpaceId).toBe("s1");
  await app.reopen();
  await app.wait(300);
  expect(app.windowIds()).toEqual(["win2"]);
  expect(app.window("win2").state()?.focused).toBe(true);
}, 30000);

test("an empty v5 window list synthesizes a fresh main window on launch", async () => {
  const seed = twoWindowEmptySeed();
  seed.windows = [];
  seed.tabOwners = {};
  const app = await openToOneWindow(seed, "main", 800);
  expect(savedSession(app).windows.map((window) => window.id)).toEqual(["main"]);
}, 30000);

test("quitting after main closes restores only the surviving window on the next launch", async () => {
  const first = await openApp(storageOf(twoWindowEmptySeed()));
  await waitForWindowCount(first, 2);
  await first.window("main").pressClose();
  await waitForWindowCount(first, 1);
  await first.quitRequest();
  await first.waitUntil(() => first.quit());
  const saved = savedSession(first);
  expect(saved.windows.map((window) => window.id)).toEqual(["win2"]);
  const second = await openApp(first.storage());
  await waitForWindowCount(second, 1);
  expect(second.windowIds()).toEqual(["win2"]);
  expect(second.window("win2").state()).not.toBe(null);
}, 30000);

test("a restored imperative window uses its persisted restoreBounds frame", async () => {
  const frame = JSON.stringify({
    mode: "normal",
    bounds: { origin: { x: 40, y: 50 }, size: { width: 640, height: 500 } },
  });
  const app = await openApp({
    ...storageOf(twoWindowEmptySeed()),
    "nsh.window:win2": frame,
  });
  await waitForWindowCount(app, 2);
  const bounds = app.window("win2").state()?.bounds;
  expect(bounds?.origin.x).toBe(40);
  expect(bounds?.origin.y).toBe(50);
  expect(bounds?.size.width).toBe(640);
  expect(bounds?.size.height).toBe(500);
}, 30000);

test("persisted window array order survives restoration", async () => {
  const seed = twoWindowEmptySeed();
  seed.windows.reverse();
  const app = await openApp(storageOf(seed));
  await waitForWindowCount(app, 2);
  await app.wait(1000);
  expect(savedSession(app).windows.map((window) => window.id)).toEqual(["win2", "main"]);
}, 30000);

test("closing one window releases only its ownership and preserves the surviving window", async () => {
  const app = await openApp(storageOf(twoWindowLiveSeed()));
  await waitForWindowCount(app, 2);
  await app.wait(1000);
  const before = savedSession(app);
  const mainLayoutBefore = before.windows.find((window) => window.id === "main")?.layout;
  await app.window("win2").pressClose();
  await waitForWindowCount(app, 1);
  await app.waitUntil(() => savedSession(app).windows?.length === 1);
  const saved = savedSession(app);
  expect(app.windowIds()).toEqual(["main"]);
  expect(saved.windows[0].id).toBe("main");
  expect(saved.windows[0].layout).toEqual(mainLayoutBefore);
  expect(saved.tabOwners).toEqual({ a: "main" });
  expect(saved.tabs.b).toBeTruthy();
  expect(saved.tabs.b.sleeping).toBe(false);
}, 30000);

test("activating a foreign-owned row in main focuses the owning window", async () => {
  const app = await openApp(storageOf(twoWindowLiveSeed()));
  await waitForWindowCount(app, 2);
  await app.press("id:win:main:tab-row:a");
  await app.waitUntil(() => app.window("main").state()?.focused === true);
  expect(app.window("win2").state()?.focused).toBe(false);
  await app.press("id:win:main:tab-row:b");
  await app.waitUntil(() => app.window("win2").state()?.focused === true);
  expect(app.window("main").state()?.focused).toBe(false);
  await app.wait(800);
  expect(savedSession(app).tabOwners.b).toBe("win2");
}, 30000);

test("reopen with live windows focuses the appropriate existing window without duplicating it", async () => {
  const app = await openApp(storageOf(twoWindowLiveSeed()));
  await waitForWindowCount(app, 2);
  await app.press("id:win:main:tab-row:a");
  await app.waitUntil(() => app.window("main").state()?.focused === true);
  const before = app.windowIds();
  await app.reopen();
  await app.wait(200);
  expect(app.windowIds()).toEqual(before);
  expect(app.windowIds()).toHaveLength(2);
  expect(app.window("main").state()?.focused).toBe(true);
  await app.press("id:win:win2:tab-row:b");
  await app.waitUntil(() => app.window("win2").state()?.focused === true);
  await app.reopen();
  await app.wait(200);
  expect(app.windowIds()).toEqual(before);
  expect(app.window("win2").state()?.focused).toBe(true);
}, 30000);

test("an incognito tab dies with its window and never reappears in the survivor", async () => {
  const app = await openApp(storageOf(twoWindowEmptySeed()));
  await waitForWindowCount(app, 2);
  await app.press("id:win:main:tab-row:c");
  await app.waitUntil(() => app.window("main").state()?.focused === true);
  await app.keyboard.press("mod+shift+n");
  await app.waitFor("text:New Private Tab");
  await app.press("New Private Tab");
  await app.waitUntil(() => app.texts().some((text) => text.includes("🕵️")));
  await app.window("main").pressClose();
  await waitForWindowCount(app, 1);
  expect(app.windowIds()).toEqual(["win2"]);
  await app.waitUntil(() => !app.texts().some((text) => text.includes("🕵️")));
  const saved = savedSession(app);
  expect(saved.windows.map((window) => window.id)).toEqual(["win2"]);
  expect(JSON.stringify(saved).includes("incognito")).toBe(false);
}, 30000);

test("an approved quit preserves both open windows and their ownership for the next launch", async () => {
  const app = await openApp(storageOf(twoWindowLiveSeed()));
  await waitForWindowCount(app, 2);
  await app.wait(1000);
  const before = savedSession(app);
  await app.quitRequest();
  await app.waitUntil(() => app.quit());
  const saved = savedSession(app);
  expect(saved.windows.map((window) => window.id)).toEqual(before.windows.map((window) => window.id));
  expect(saved.tabOwners).toEqual(before.tabOwners);
  expect(saved.tabOwners).toEqual({ a: "main", b: "win2" });
}, 30000);

async function openPrivateTabThroughUi(app: App) {
  await app.keyboard.press("mod+shift+n");
  await app.waitFor("text:New Private Tab");
  await app.press("New Private Tab");
  await app.waitUntil(() => app.texts().some((text: string) => text.includes("🕵️")));
}

test("a quit with a live private tab warns with count-only copy and cancel keeps the app alive", async () => {
  const app = await openApp();
  await app.wait(1200);
  await openPrivateTabThroughUi(app);
  const seen: { title?: string | null; message?: string | null; buttons: string[] }[] = [];
  app.onDialog((dialog) => {
    seen.push({ title: dialog.title, message: dialog.message, buttons: [...dialog.buttons] });
    return "Cancel";
  });
  await app.quitRequest();
  await app.waitUntil(() => seen.length === 1);
  await app.wait(500);
  // cancel keeps the app fully alive: no quit, windows open, the private tab intact
  expect(app.quit()).toBe(false);
  expect(app.windowIds()).toEqual(["main"]);
  expect(app.texts().some((text) => text.includes("🕵️"))).toBe(true);
  // the warning is count-only browser chrome: exact copy with the count as the
  // sole interpolation, and never a title, url, host or favicon of any page
  expect(seen[0].title).toBe("Quit and close private tab?");
  expect(seen[0].message).toBe(
    "1 private tab is not included in session restore. If you quit now, it will be closed and cannot be recovered.",
  );
  expect(seen[0].buttons).toEqual(["Cancel", "Quit"]);
  // the machine is not wedged: a second quit request warns again, and
  // cancelling it still keeps the app alive
  await app.quitRequest();
  await app.waitUntil(() => seen.length === 2);
  await app.wait(500);
  expect(app.quit()).toBe(false);
  expect(app.windowIds()).toEqual(["main"]);
}, 30000);

test("approving the private quit warning lets the app quit and nothing private persists", async () => {
  const app = await openApp();
  await app.wait(1200);
  await openPrivateTabThroughUi(app);
  const titles: string[] = [];
  app.onDialog((dialog) => {
    titles.push(dialog.title ?? "");
    if ((dialog.title ?? "").startsWith("Quit and close private")) return "Quit";
    // a fresh empty private tab has no beforeunload protection, so the generic
    // Stay/Leave confirmation is not expected; answer it destructively anyway
    // rather than faking its absence if one ever appears
    return "Leave";
  });
  await app.quitRequest();
  await app.waitUntil(() => titles.length >= 1);
  await app.waitUntil(() => app.quit());
  expect(app.quit()).toBe(true);
  expect(titles[0]).toBe("Quit and close private tab?");
  // the quit-time session save carries no private tab: every entity is
  // non-private and no incognito-true marker survives anywhere. (normal
  // entities carry an explicit `incognito: false` key, so the privacy
  // invariant is about the value, never the key's presence)
  const saved = savedSession(app);
  expect(Object.values(saved.tabs).every((entity) => entity.incognito !== true)).toBe(true);
  expect(JSON.stringify(saved).includes('"incognito":true')).toBe(false);
}, 30000);

test("closing the last window keeps the app alive and reopen creates a fresh main", async () => {
  const app = await openApp(storageOf(twoWindowEmptySeed()));
  await waitForWindowCount(app, 2);
  await app.window("win2").pressClose();
  await waitForWindowCount(app, 1);
  await app.window("main").pressClose();
  await waitForWindowCount(app, 0);
  expect(app.quit()).toBe(false);
  await app.waitUntil(() => savedSession(app).windows?.length === 0);
  expect(savedSession(app).windows).toEqual([]);
  await app.reopen();
  await waitForWindowCount(app, 1);
  expect(app.windowIds()).toEqual(["main"]);
  expect(app.window("main").state()).not.toBe(null);
  await app.waitUntil(() => app.texts().includes("New tab"));
  await app.waitUntil(() => savedSession(app).windows?.length === 1);
  const saved = savedSession(app);
  expect(saved.windows[0].id).toBe("main");
  expect(JSON.stringify(saved.windows[0].layout!.center).includes("tab:")).toBe(true);
  expect(Object.keys(saved.tabOwners)).toHaveLength(1);
}, 30000);
