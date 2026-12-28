import { test, open, expect, type App } from "nsh/test";
import { SAVE_KEY_V5 } from "./src/persist";
import { v5StorageOf } from "./test-persistence-seed";
import type { Space, TabEntity } from "./src/state";
import { tabAt as tab } from "./test-fixtures";

// a persisted state with the given tabs: awake tabs of the active space sit in
// the first center group, awake tabs of other spaces in a parking group after it
function seed(tabs: TabEntity[], spaces: Space[] = [{ id: "s1", name: "Main", icon: "🏠" }], activeSpaceId = "s1") {
  const key = (t: { id: string }) => `tab:${t.id}`;
  const activeKeys = tabs.filter((t) => !t.sleeping && (t.kind === "favorite" || t.spaceId === activeSpaceId)).map(key);
  const parkedKeys = tabs.filter((t) => !t.sleeping && t.kind !== "favorite" && t.spaceId !== activeSpaceId).map(key);
  const groups = [
    { type: "tabs", id: 2, panels: activeKeys, activeIndex: 0 },
    ...(parkedKeys.length ? [{ type: "tabs", id: 3, panels: parkedKeys, activeIndex: 0 }] : []),
  ];
  if (!activeKeys.length && !parkedKeys.length) groups[0].panels = [];
  return {
    tabs: Object.fromEntries(tabs.map((t) => [t.id, t])),
    spaces,
    activeSpaceId,
    layout: {
      center: { type: "split", id: 1, axis: "horizontal", children: groups, sizes: groups.map(() => null) },
      left: {
        layout: {
          type: "split", axis: "vertical", id: 4,
          children: [
            { type: "split", id: 5, axis: "horizontal", children: [{ type: "tabs", id: 6, panels: ["favorites"], activeIndex: 0 }], sizes: [null] },
            { type: "split", id: 7, axis: "horizontal", children: [{ type: "tabs", id: 8, panels: ["tabs"], activeIndex: 0 }], sizes: [null] },
          ],
          sizes: [null, null],
        },
        size: 230, open: true,
      },
      bottom: {
        layout: { type: "split", id: 9, axis: "horizontal", children: [{ type: "tabs", id: 10, panels: ["extensions"], activeIndex: 0 }], sizes: [null] },
        size: 100, open: false,
      },
    },
  };
}

const openSeeded = (tabs: TabEntity[], spaces?: Space[], activeSpaceId?: string, manualClock = false) =>
  open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: v5StorageOf(seed(tabs, spaces, activeSpaceId)),
    ...(manualClock ? { clock: {} } : {}),
  });

const openSeededManualClock = (tabs: TabEntity[]) => openSeeded(tabs, undefined, undefined, true);

interface SavedSessionTab {
  kind?: string;
  sleeping?: boolean;
}

interface SavedSessionShape {
  tabs?: Record<string, SavedSessionTab>;
  tabOwners?: Record<string, string>;
  windows?: { id?: string; layout?: unknown }[];
}

function savedSession(app: App): SavedSessionShape {
  return JSON.parse(app.storage()[SAVE_KEY_V5] ?? "{}");
}

function savedTabs(app: App): Record<string, SavedSessionTab> {
  return savedSession(app).tabs ?? {};
}

test("middle-clicking a normal tab row closes it through close protection", async () => {
  const app = await openSeededManualClock([
    tab("t1", "https://a.example", "Alpha"),
    tab("t2", "https://b.example", "Beta"),
  ]);
  await app.wait(1200);
  await app.press("id:win:main:tab-row:t1", { button: "middle" });
  // t1 starts active, so its viewport ref is live. the manual clock keeps the
  // probe timeout from racing this check: direct deletion would already have
  // removed the row, while close protection is still asynchronous here.
  expect(app.count("id:win:main:tab-row:t1")).toBe(1);
  await app.waitUntil(() => savedTabs(app).t1 == null, { timeout: 7000 });
  const entities = savedTabs(app);
  expect(entities.t1).toBeUndefined();
  expect(entities.t2).toBeTruthy();
  expect(entities.t2?.sleeping).toBe(false);
  expect(app.shows("text:Alpha")).toBe(false);
  expect(app.shows("text:Beta")).toBe(true);
}, 25000);

test("middle-clicking a pinned tab row sleeps it without deleting it", async () => {
  const app = await openSeededManualClock([
    tab("p1", "https://pinned.example", "Pinned Alpha", { kind: "pinned" }),
    tab("t1", "https://a.example", "Alpha", { order: 2 }),
  ]);
  await app.wait(1200);
  await app.press("id:win:main:tab-row:p1", { button: "middle" });
  await app.waitUntil(() => savedTabs(app).p1?.sleeping === true, { timeout: 7000 });
  const saved = savedSession(app);
  expect(saved.tabs?.p1).toBeTruthy();
  expect(saved.tabs?.p1?.kind).toBe("pinned");
  expect(saved.tabs?.t1).toBeTruthy();
  expect(saved.tabOwners?.p1).toBeUndefined();
  expect(JSON.stringify(saved.windows?.[0]?.layout ?? null).includes("tab:p1")).toBe(false);
}, 25000);

test("a non-middle aux click on a tab row is inert", async () => {
  const app = await openSeededManualClock([
    tab("t1", "https://a.example", "Alpha"),
    tab("t2", "https://b.example", "Beta"),
  ]);
  await app.wait(1200);
  await app.press("id:win:main:tab-row:t1", { button: "forward" });
  // a mistaken close would need the asynchronous probe and save debounce to
  // settle; a mistaken sleep would need the same save debounce
  await app.wait(1200);
  const entities = savedTabs(app);
  expect(entities.t1).toBeTruthy();
  expect(entities.t1?.sleeping).toBe(false);
  expect(entities.t2).toBeTruthy();
  expect(entities.t2?.sleeping).toBe(false);
}, 25000);

test("context menu pins and unpins a tab", async () => {
  const app = await openSeeded([
    tab("t1", "https://a.example", "Alpha"),
    tab("t2", "https://b.example", "Beta"),
  ]);
  await app.wait(1200);
  expect(app.shows("text:Pinned")).toBe(false);
  await app.rightClick("Alpha");
  const menu = app.menu();
  if (!menu?.some((m) => m.label === "Pin Tab")) throw new Error(`no Pin Tab in menu: ${JSON.stringify(menu)}`);
  await app.chooseMenuItem("Pin Tab");
  await app.waitFor("text:Pinned");
  await app.rightClick("Alpha");
  await app.chooseMenuItem("Unpin Tab");
  await app.wait(400);
  expect(app.shows("text:Pinned")).toBe(false);
}, 25000);

test("copy as markdown writes one link per line", async () => {
  const app = await openSeeded([
    tab("t1", "https://a.example", "Alpha"),
    tab("t2", "https://b.example", "Beta"),
  ]);
  await app.wait(1200);
  await app.rightClick("Alpha");
  await app.chooseMenuItem("Copy as Markdown");
  await app.wait(300);
  expect(app.clipboard()).toBe("- [Alpha](https://a.example)");
}, 20000);

test("copy as markdown covers a multi-selection", async () => {
  const app = await openSeeded([
    tab("t1", "https://a.example", "Alpha"),
    tab("t2", "https://b.example", "Beta"),
  ]);
  await app.wait(1200);
  await app.rightClick("Alpha");
  await app.closeMenu();
  await app.keyboard.down("mod");
  await app.press("Beta");
  await app.keyboard.up("mod");
  await app.rightClick("Beta");
  await app.chooseMenuItem("Copy 2 as Markdown");
  await app.wait(300);
  expect(app.clipboard()).toBe("- [Alpha](https://a.example)\n- [Beta](https://b.example)");
}, 25000);

test("copy as markdown strips tracking parameters while copy url stays exact", async () => {
  const tracked = "https://a.example/page?id=42&utm_source=newsletter&fbclid=abc";
  const app = await openSeeded([
    tab("t1", tracked, "Alpha"),
    tab("t2", "https://b.example", "Beta"),
  ]);
  await app.wait(1200);
  await app.rightClick("Alpha");
  await app.chooseMenuItem("Copy as Markdown");
  await app.wait(300);
  expect(app.clipboard()).toBe("- [Alpha](https://a.example/page?id=42)");
  // the plain url copy feeds the paste-expansion transfer workflow, so it
  // carries the exact url with every tracking parameter intact
  await app.rightClick("Alpha");
  await app.chooseMenuItem("Copy URL");
  await app.wait(300);
  expect(app.clipboard()).toBe(tracked);
}, 25000);

test("mod+digit activates a tab and mod+w closes it", async () => {
  const app = await openSeeded([
    tab("t1", "https://a.example", "Alpha"),
    tab("t2", "https://b.example", "Beta"),
  ]);
  await app.wait(1200);
  await app.keyboard.press("mod+2");
  await app.keyboard.press("mod+w");
  // close protection is asynchronous: the native probe round trip must settle
  // (or time out worst-case) before the commit lands
  await app.wait(1400);
  expect(app.shows("text:Beta")).toBe(false);
  expect(app.shows("text:Alpha")).toBe(true);
}, 25000);

test("ctrl+tab cycles tabs in the focused group", async () => {
  const app = await openSeeded([
    tab("t1", "https://a.example", "Alpha"),
    tab("t2", "https://b.example", "Beta"),
    tab("t3", "https://c.example", "Gamma"),
  ]);
  await app.wait(1200);
  // Alpha active -> ctrl+tab Beta -> ctrl+tab Gamma -> ctrl+shift+tab Beta;
  // mod+w then closes the active one (Beta), leaving Alpha and Gamma
  await app.keyboard.press("ctrl+tab");
  await app.keyboard.press("ctrl+tab");
  await app.keyboard.press("ctrl+shift+tab");
  await app.keyboard.press("mod+w");
  // close protection is asynchronous: the probe settles or times out first
  await app.wait(1400);
  expect(app.shows("text:Alpha")).toBe(true);
  expect(app.shows("text:Beta")).toBe(false);
  expect(app.shows("text:Gamma")).toBe(true);
}, 25000);

test("ctrl+digit switches spaces", async () => {
  const app = await openSeeded(
    [
      tab("t1", "https://a.example", "Alpha"),
      tab("t3", "https://c.example", "Gamma", { spaceId: "s2", order: 3 }),
    ],
    [
      { id: "s1", name: "Main", icon: "🏠" },
      { id: "s2", name: "Two", icon: "🌙" },
    ],
  );
  await app.wait(1200);
  expect(app.shows("text:Alpha")).toBe(true);
  expect(app.shows("text:Gamma")).toBe(false);
  await app.keyboard.press("ctrl+2");
  await app.wait(600);
  expect(app.shows("text:Gamma")).toBe(true);
  expect(app.shows("text:Alpha")).toBe(false);
  await app.keyboard.press("ctrl+1");
  await app.wait(600);
  expect(app.shows("text:Alpha")).toBe(true);
}, 30000);
