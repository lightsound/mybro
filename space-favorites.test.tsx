import { test, open, expect } from "nsh/test";
import { tabs, spaces, type TabEntity, type Space } from "./src/state";
import { addFavorite, allGroupsInCenter, deleteSpace, removeFavorite, renameSpace, setSpaceIcon } from "./src/store";
import { ensureMainBrowserWindow } from "./src/windows";
import { v5StorageOf } from "./test-persistence-seed";
import type { TabsTree } from "./src/tree";
import { group, layoutWith, tabEntity } from "./test-fixtures";

const space = (id: string, name: string, icon: string) => ({ id, name, icon });

const tab = (id: string, spaceId: string, extra: Record<string, unknown> = {}) => tabEntity(id, { spaceId, ...extra });

function mainWindow() {
  return ensureMainBrowserWindow();
}

function seedState(entries: TabEntity[], spaceRows: Space[], active = "s1", groups: TabsTree[] | null = null) {
  tabs.set(Object.fromEntries(entries.map((t) => [t.id, { ...t }])));
  spaces.set(spaceRows.map((s) => ({ ...s })));
  const main = mainWindow();
  main.activeSpaceId.set(active);
  main.layout.set(groups ? layoutWith(groups) : null);
  main.focusedGroupId.set(null);
}

function seedLayout(entries: TabEntity[], spaceRows: Space[], activeSpace = "s1") {
  const key = (t: { id: string }) => `tab:${t.id}`;
  const activeKeys = entries.filter((t) => !t.sleeping && (t.kind === "favorite" || t.spaceId === activeSpace)).map(key);
  const parkedKeys = entries.filter((t) => !t.sleeping && t.kind !== "favorite" && t.spaceId !== activeSpace).map(key);
  const groups = [
    { type: "tabs", id: 2, panels: activeKeys, activeIndex: 0 },
    ...(parkedKeys.length ? [{ type: "tabs", id: 3, panels: parkedKeys, activeIndex: 0 }] : []),
  ];
  return {
    tabs: Object.fromEntries(entries.map((t) => [t.id, t])),
    spaces: spaceRows,
    activeSpaceId: activeSpace,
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
    },
  };
}

const openSeeded = (entries: TabEntity[], spaceRows: Space[] = [space("s1", "Main", "🏠")], activeSpace = "s1") =>
  open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: v5StorageOf(seedLayout(entries, spaceRows, activeSpace)),
  });

test("renameSpace and setSpaceIcon trim values and reject empty ones", () => {
  seedState([], [space("s1", "Main", "🏠")]);
  renameSpace("s1", "  Work  ");
  setSpaceIcon("s1", "  💼  ");
  expect(spaces()[0]?.name).toBe("Work");
  expect(spaces()[0]?.icon).toBe("💼");
  renameSpace("s1", "   ");
  setSpaceIcon("s1", "   ");
  expect(spaces()[0]?.name).toBe("Work");
  expect(spaces()[0]?.icon).toBe("💼");
});

test("deleteSpace moves normal and pinned tabs to the next space without closing them", () => {
  const rows = [
    tab("fav", "s1", { kind: "favorite", order: 1 }),
    tab("other", "s2", { order: 5 }),
    tab("moved-normal", "s1", { order: 10 }),
    tab("moved-pinned", "s1", { kind: "pinned", order: 20 }),
  ];
  seedState(
    rows,
    [space("s1", "Main", "🏠"), space("s2", "Two", "🌙"), space("s3", "Three", "⭐️")],
    "s1",
    [group(2, ["tab:moved-normal", "tab:moved-pinned", "tab:fav"]), group(3, ["tab:other"])],
  );
  expect(deleteSpace("s1")).toBe(true);
  expect(spaces().map((s) => s.id)).toEqual(["s2", "s3"]);
  expect(mainWindow().activeSpaceId()).toBe("s2");
  expect(tabs()["moved-normal"]?.spaceId).toBe("s2");
  expect(tabs()["moved-normal"]?.order).toBe(10);
  expect(tabs()["moved-pinned"]?.spaceId).toBe("s2");
  expect(tabs()["moved-pinned"]?.order).toBe(20);
  expect(tabs()["fav"]?.spaceId).toBe("s1");
  const groups = allGroupsInCenter(mainWindow().layout());
  const panels = groups.flatMap((g) => g.panels ?? []);
  expect(panels).toContain("tab:moved-normal");
  expect(panels).toContain("tab:moved-pinned");
  expect(panels).toContain("tab:other");
  expect(panels).toContain("tab:fav");
});

test("deleteSpace moving tabs into the active previous space makes their awake panels visible there", () => {
  seedState(
    [tab("active", "s1", { order: 1 }), tab("incoming", "s2", { order: 2 })],
    [space("s1", "Main", "🏠"), space("s2", "Two", "🌙")],
    "s1",
    [group(2, ["tab:active"]), group(3, ["tab:incoming"])],
  );
  expect(deleteSpace("s2")).toBe(true);
  expect(mainWindow().activeSpaceId()).toBe("s1");
  expect(tabs()["incoming"]?.spaceId).toBe("s1");
  const groups = allGroupsInCenter(mainWindow().layout());
  expect(groups.length).toBe(1);
  expect(groups[0]?.panels).toContain("tab:active");
  expect(groups[0]?.panels).toContain("tab:incoming");
});

test("deleteSpace recreates a Main space when the last space is deleted", () => {
  seedState([tab("keep", "s1", { order: 7 })], [space("s1", "Main", "🏠")], "s1");
  expect(deleteSpace("s1")).toBe(true);
  expect(spaces().length).toBe(1);
  const replacement = spaces()[0];
  expect(replacement?.id).not.toBe("s1");
  expect(replacement?.name).toBe("Main");
  expect(mainWindow().activeSpaceId()).toBe(replacement?.id);
  expect(tabs()["keep"]?.spaceId).toBe(replacement?.id);
  expect(tabs()["keep"]?.order).toBe(7);
});

test("addFavorite dedupes by url and removeFavorite deletes only that favorite", () => {
  seedState([], [space("s1", "Main", "🏠")]);
  const first = addFavorite("https://example.com", "Example");
  const again = addFavorite("https://example.com", "Example again");
  const second = addFavorite("https://other.example", "Other");
  expect(again).toBe(first);
  expect(Object.values(tabs()).filter((t) => t.kind === "favorite").length).toBe(2);
  removeFavorite(first);
  expect(tabs()[first]).toBe(undefined);
  expect(tabs()[second]?.kind).toBe("favorite");
});

test("tab context menu adds to favorites once while keeping the tab open", async () => {
  const app = await openSeeded([
    tab("t1", "s1", { url: "https://alpha.example", title: "Alpha" }),
  ]);
  await app.wait(1200);
  expect(app.count("id:favorite-tile")).toBe(0);
  await app.rightClick("text:Alpha");
  const menu = app.menu();
  if (!menu?.some((m) => m.label === "Add to Favorites")) throw new Error(`no Add to Favorites in menu: ${JSON.stringify(menu)}`);
  await app.chooseMenuItem("Add to Favorites");
  await app.waitUntil(() => app.count("id:favorite-tile") === 1);
  await app.rightClick("text:Alpha");
  await app.chooseMenuItem("Add to Favorites");
  await app.wait(400);
  expect(app.count("id:favorite-tile")).toBe(1);
  expect(app.shows("text:Alpha")).toBe(true);
}, 25000);

test("favorite tile context menu removes the favorite", async () => {
  const app = await openSeeded([
    tab("f1", "s1", { url: "https://fav.example", title: "Fav", kind: "favorite", sleeping: true }),
  ]);
  await app.wait(1200);
  expect(app.count("id:favorite-tile")).toBe(1);
  await app.rightClick("id:favorite-tile");
  await app.chooseMenuItem("Remove Favorite");
  await app.waitUntil(() => app.count("id:favorite-tile") === 0);
}, 25000);

test("space tile menu opens rename and icon prompts", async () => {
  const app = await openSeeded([], [space("s1", "Main", "🏠")]);
  const titles: (string | null | undefined)[] = [];
  app.onDialog((dialog) => {
    titles.push(dialog.title);
    return "Cancel";
  });
  await app.wait(1200);
  await app.rightClick("id:space-tile >> nth=0");
  await app.chooseMenuItem("Rename Space…");
  await app.wait(300);
  await app.rightClick("id:space-tile >> nth=0");
  await app.chooseMenuItem("Change Icon…");
  await app.wait(300);
  expect(titles).toContain("Rename Space");
  expect(titles).toContain("Change Space Icon");
}, 25000);

test("space tile menu confirms deletion and keeps the deleted space's tabs", async () => {
  const app = await openSeeded(
    [
      tab("t1", "s1", { url: "https://alpha.example", title: "Alpha", order: 1 }),
      tab("t2", "s2", { url: "https://beta.example", title: "Beta", order: 2 }),
    ],
    [space("s1", "Main", "🏠"), space("s2", "Two", "🌙")],
  );
  let sawDeleteConfirm = false;
  app.onDialog((dialog) => {
    if (dialog.title?.includes("Delete")) sawDeleteConfirm = true;
    return dialog.title?.includes("Delete") ? "Delete Space" : "Cancel";
  });
  await app.wait(1200);
  expect(app.count("id:space-tile")).toBe(2);
  await app.rightClick("id:space-tile >> nth=0");
  const menu = app.menu();
  for (const label of ["Rename Space…", "Change Icon…", "Delete Space"]) {
    if (!menu?.some((m) => m.label === label)) throw new Error(`missing ${label}: ${JSON.stringify(menu)}`);
  }
  await app.chooseMenuItem("Delete Space");
  await app.waitUntil(() => app.count("id:space-tile") === 1);
  expect(sawDeleteConfirm).toBe(true);
  expect(app.shows("text:Alpha")).toBe(true);
  expect(app.shows("text:Beta")).toBe(true);
}, 30000);
