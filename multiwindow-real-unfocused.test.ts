import { expect, open, test } from "nsh/test";
import { mwSavedSession, mwShellLayout, mwStorageOf, mwTwoLiveSeed, mwWaitForWindowCount as waitForWindowCount } from "./multiwindow-test-fixtures";
import { tabAt } from "./test-fixtures";

const FIXTURE_PORT = 18081;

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

function offscreenSeed() {
  return {
    tabs: {},
    spaces: [{ id: "s1", name: "Main", icon: "🏠" }],
    windows: [
      { id: "main", activeSpaceId: "s1", layout: mwShellLayout([], 1), arrangementsBySpace: {} },
      { id: "win2", activeSpaceId: "s1", layout: mwShellLayout([], 21), arrangementsBySpace: {} },
    ],
    tabOwners: {},
  };
}

function autoSleepSeed() {
  const old = Date.now() - 31 * 60 * 1000;
  const tab = (id: string, spaceId: string, host: string, order: number) => tabAt(
    id,
    `http://${host}.localhost:${FIXTURE_PORT}/simple?tab=${id}`,
    id,
    { spaceId, order, lastActiveAt: old },
  );
  return {
    tabs: {
      activeMain: tab("activeMain", "s1", "m0", 1),
      idleMain: tab("idleMain", "s1", "m1", 2),
      activeSecond: tab("activeSecond", "s2", "m2", 3),
      idleSecond: tab("idleSecond", "s2", "m3", 4),
      parked: tab("parked", "s1", "m4", 5),
      activeThird: tab("activeThird", "s1", "m5", 6),
      idleThird: tab("idleThird", "s1", "m6", 7),
    },
    spaces: [
      { id: "s1", name: "Main", icon: "🏠" },
      { id: "s2", name: "Work", icon: "🛠" },
    ],
    windows: [
      { id: "main", activeSpaceId: "s1", layout: mwShellLayout(["tab:activeMain", "tab:idleMain"], 1), arrangementsBySpace: {} },
      { id: "win2", activeSpaceId: "s2", layout: mwShellLayout(["tab:activeSecond", "tab:idleSecond", "tab:parked"], 21), arrangementsBySpace: {} },
      { id: "win3", activeSpaceId: "s1", layout: mwShellLayout(["tab:activeThird", "tab:idleThird"], 41), arrangementsBySpace: {} },
    ],
    tabOwners: {
      activeMain: "main", idleMain: "main",
      activeSecond: "win2", idleSecond: "win2", parked: "win2",
      activeThird: "win3", idleThird: "win3",
    },
  };
}

async function realSleep(ms: number) {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

test("off-screen restoreBounds are fitted onto an available display", async () => {
  const frame = JSON.stringify({
    mode: "normal",
    bounds: { origin: { x: -1500, y: 100 }, size: { width: 800, height: 600 } },
  });
  const app = await openApp({
    ...mwStorageOf(offscreenSeed()),
    "nsh.window:win2": frame,
  });
  await waitForWindowCount(app, 2);
  const state = app.window("win2").state();
  const bounds = state?.bounds;
  console.log("MW RESTORE EVIDENCE", JSON.stringify({ visible: state?.visible, bounds, display: state?.display, scaleFactor: state?.scaleFactor, placement: state?.placement }));
  expect(state?.visible).toBe(true);
  expect(bounds?.origin.x).not.toBe(-1500);
  expect(bounds?.origin.x).toBeGreaterThanOrEqual(0);
  expect(bounds?.origin.y).toBeGreaterThanOrEqual(0);
  expect(bounds?.size.width).toBeGreaterThan(0);
  expect(bounds?.size.height).toBeGreaterThan(0);
}, 30000);

test("closing a real browser window tears down its NSWindow state and screenshot channel only there", async () => {
  const app = await openApp(mwStorageOf(mwTwoLiveSeed()));
  await waitForWindowCount(app, 2);
  await app.wait(800);
  const before = app.window("main").state();
  expect(before).not.toBe(null);

  await app.window("win2").pressClose();
  await waitForWindowCount(app, 1);
  expect(app.window("win2").state()).toBe(null);
  await expect(app.window("win2").screenshot()).rejects.toThrow();
  expect(app.window("main").state()?.visible).toBe(true);
  expect(mwSavedSession(app).windows.map((window) => window.id)).toEqual(["main"]);
}, 30000);

test("auto sleep unions on-screen panels across several real windows", async () => {
  const app = await openApp(mwStorageOf(autoSleepSeed()), true);
  await waitForWindowCount(app, 3);
  await realSleep(2500);
  console.log("MW PHASE windows-open");

  // Restoration may legitimately touch a row while the real composition is
  // built. Advance beyond the full 30 minute idle threshold from boot time,
  // not merely beyond the seeded timestamp, so the assertion cannot depend on
  // which rows restoration happened to touch.
  await app.clock!.fastForward(31 * 60_000);
  await app.waitUntil(() => {
    const saved = mwSavedSession(app);
    return saved.tabs?.idleMain?.sleeping === true
      && saved.tabs?.idleSecond?.sleeping === true
      && saved.tabs?.idleThird?.sleeping === true
      && saved.tabs?.parked?.sleeping === true;
  }, { timeout: 7000 });

  const saved = mwSavedSession(app);
  expect(saved.tabs.activeMain.sleeping).toBe(false);
  expect(saved.tabs.activeSecond.sleeping).toBe(false);
  expect(saved.tabs.activeThird.sleeping).toBe(false);
  expect(saved.tabOwners.activeMain).toBe("main");
  expect(saved.tabOwners.activeSecond).toBe("win2");
  expect(saved.tabOwners.activeThird).toBe("win3");
  expect(saved.tabOwners.idleMain).toBeUndefined();
  expect(saved.tabOwners.idleSecond).toBeUndefined();
  expect(saved.tabOwners.idleThird).toBeUndefined();
  expect(saved.tabOwners.parked).toBeUndefined();
  console.log("MW PHASE autoslept");

  await app.window("win2").pressClose();
  await waitForWindowCount(app, 2);
  expect(app.window("win2").state()).toBe(null);
  expect(app.window("main").state()?.visible).toBe(true);
  expect(app.window("win3").state()?.visible).toBe(true);
  console.log("MW PHASE win2-closed");
  await realSleep(1500);
  console.log("MW PHASE complete");
}, 45000);
