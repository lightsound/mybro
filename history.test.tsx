import { test, open, expect } from "nsh/test";
import { tabs, spaces, closedStack, tabMru, type TabEntity } from "./src/state";
import { history, recordVisit, updateVisitTitle, deleteHistoryEntry, clearHistory } from "./src/history";
import { openHistoryEntryById } from "./src/historyactions";
import { activateTab, closeTab, reopenClosedTab } from "./src/store";
import { ensureMainBrowserWindow } from "./src/windows";
import { v5StorageOf, type ReadLayout } from "./test-persistence-seed";
import { group, tabAt as tab, showGroups } from "./test-fixtures";

function mainWindow() {
  return ensureMainBrowserWindow();
}

function reset() {
  tabs.set({});
  spaces.set([{ id: "s1", name: "Main", icon: "🏠" }]);
  mainWindow().activeSpaceId.set("s1");
  mainWindow().layout.set(null);
  closedStack.set([]);
  tabMru.set([]);
  history.set([]);
}

test("recordVisit skips empty and about: urls", () => {
  reset();
  recordVisit("t1", "", "x", "s1");
  recordVisit("t1", "about:blank", "x", "s1");
  expect(history().length).toBe(0);
});

test("recordVisit dedupes a tab's repeat url into a title update", () => {
  reset();
  recordVisit("t1", "https://a.example", "", "s1", 100);
  recordVisit("t1", "https://a.example", "Page A", "s1", 200);
  expect(history().length).toBe(1);
  expect(history()[0].title).toBe("Page A");
  expect(history()[0].visitedAt).toBe(100);
  recordVisit("t1", "https://b.example", "", "s1", 300);
  expect(history().length).toBe(2);
  expect(history()[0].url).toBe("https://b.example");
  // the same url in another tab is its own entry
  recordVisit("t2", "https://b.example", "", "s1", 400);
  expect(history().length).toBe(3);
});

test("history is capped at 2000 entries", () => {
  reset();
  for (let i = 0; i < 2005; i++) recordVisit("t" + (i % 50), "https://e" + i + ".example", "", "s1", i);
  expect(history().length).toBe(2000);
  expect(history()[0].url).toBe("https://e2004.example");
});

test("updateVisitTitle fills only the tab's current-url entry", () => {
  reset();
  recordVisit("t1", "https://a.example", "", "s1", 1);
  recordVisit("t1", "https://b.example", "", "s1", 2);
  updateVisitTitle("t1", "https://a.example", "Stale");
  expect(history()[0].title).toBe("");
  updateVisitTitle("t1", "https://b.example", "Page B");
  expect(history()[0].title).toBe("Page B");
  expect(history()[1].title).toBe("");
});

test("closeTab records the closed tab and reopenClosedTab restores it into the active space", () => {
  reset();
  tabs.set({
    a: tab("a", "https://a.example", "Alpha", { order: 1 }),
    b: tab("b", "https://b.example", "Beta", { order: 2 }),
  });
  showGroups(group(2, ["tab:a", "tab:b"], 0));
  closeTab("b"); // background tab: focus stays put
  expect(closedStack().length).toBe(1);
  expect(closedStack()[0].url).toBe("https://b.example");
  const nid = reopenClosedTab("main");
  expect(nid).not.toBeNull();
  expect(closedStack().length).toBe(0);
  expect(tabs()[nid!].spaceId).toBe("s1");
  expect(tabs()[nid!].url).toBe("https://b.example");
});

test("closedStack keeps at most 25 entries", () => {
  reset();
  const m: Record<string, TabEntity> = {};
  for (let i = 0; i < 30; i++) m["t" + i] = tab("t" + i, "https://e" + i + ".example", "T" + i, { order: i });
  tabs.set(m);
  for (let i = 0; i < 30; i++) closeTab("t" + i);
  expect(closedStack().length).toBe(25);
  expect(closedStack()[24].url).toBe("https://e29.example");
});

test("closing the active tab focuses the most recently used tab, not the neighbour", () => {
  reset();
  tabs.set({
    a: tab("a", "https://a.example", "Alpha", { order: 1 }),
    b: tab("b", "https://b.example", "Beta", { order: 2 }),
    c: tab("c", "https://c.example", "Gamma", { order: 3 }),
  });
  showGroups(group(2, ["tab:a", "tab:b", "tab:c"], 0));
  activateTab("a", "main");
  activateTab("c", "main"); // MRU: c, a — c is on screen
  closeTab("c");
  const g = (mainWindow().layout() as ReadLayout).center.children[0];
  expect(g.panels[g.activeIndex]).toBe("tab:a");
  expect(tabs()["c"]).toBeUndefined();
});

test("closing a background tab leaves the active panel alone", () => {
  reset();
  tabs.set({
    a: tab("a", "https://a.example", "Alpha", { order: 1 }),
    b: tab("b", "https://b.example", "Beta", { order: 2 }),
  });
  tabMru.set(["b", "a"]);
  showGroups(group(2, ["tab:a", "tab:b"], 0));
  closeTab("b");
  const g = (mainWindow().layout() as ReadLayout).center.children[0];
  expect(g.panels[g.activeIndex]).toBe("tab:a");
  expect(tabMru()).toEqual(["a"]);
});

test("the MRU candidate skips tabs of other spaces", () => {
  reset();
  spaces.set([
    { id: "s1", name: "Main", icon: "🏠" },
    { id: "s2", name: "Two", icon: "🌙" },
  ]);
  tabs.set({
    a: tab("a", "https://a.example", "Alpha", { order: 1 }),
    x: tab("x", "https://x.example", "X", { spaceId: "s2", order: 2 }),
    c: tab("c", "https://c.example", "Gamma", { order: 3 }),
  });
  tabMru.set(["x", "a"]);
  showGroups(group(2, ["tab:a", "tab:c"], 0), group(3, ["tab:x"], 0));
  activateTab("c", "main"); // MRU: c, x, a
  closeTab("c"); // x belongs to s2 -> a takes focus
  const g = (mainWindow().layout() as ReadLayout).center.children[0];
  expect(g.panels[g.activeIndex]).toBe("tab:a");
});

test("deleteHistoryEntry removes one row and clearHistory empties the log", () => {
  reset();
  recordVisit("t1", "https://a.example", "A", "s1", 1);
  recordVisit("t1", "https://b.example", "B", "s1", 2);
  expect(deleteHistoryEntry("missing")).toBe(false);
  const first = history()[0];
  expect(deleteHistoryEntry(first.id)).toBe(true);
  expect(history().map((entry) => entry.url)).toEqual(["https://a.example"]);
  clearHistory();
  expect(history()).toEqual([]);
});

test("openHistoryEntryById prefers an awake tab already on the entry's URL", () => {
  reset();
  tabs.set({
    a: tab("a", "https://a.example", "Alpha", { order: 1 }),
    b: tab("b", "https://b.example", "Beta", { order: 2 }),
  });
  showGroups(group(2, ["tab:a", "tab:b"], 0));
  history.set([{ id: "h1", url: "https://b.example", title: "Beta", visitedAt: 1, spaceId: "s1", tabId: "gone" }]);
  openHistoryEntryById("h1", "main");
  const g = (mainWindow().layout() as ReadLayout).center.children[0];
  expect(g.panels[g.activeIndex]).toBe("tab:b");
  expect(Object.keys(tabs()).sort()).toEqual(["a", "b"]);
});

// ---------- persistence + palette integration ----------

const SAVE_KEY = "mybro-state-v5";
const CLOSED_KEY = "mybro-closed-v1";
const HISTORY_KEY = "mybro-history-v1";

function seedState(entries: TabEntity[]) {
  const key = (t: { id: string }) => `tab:${t.id}`;
  const activeKeys = entries.filter((t) => !t.sleeping && (t.kind === "favorite" || t.spaceId === "s1")).map(key);
  const groups = [{ type: "tabs", id: 2, panels: activeKeys, activeIndex: 0 }];
  return {
    tabs: Object.fromEntries(entries.map((t) => [t.id, t])),
    spaces: [{ id: "s1", name: "Main", icon: "🏠" }],
    activeSpaceId: "s1",
    layout: {
      center: { type: "split", id: 1, axis: "horizontal", children: groups, sizes: [null] },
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

test("closed stack and history survive a relaunch and feed the palette", async () => {
  const app = await open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: {
      ...v5StorageOf(seedState([tab("t1", "https://a.example", "Alpha", { order: 1 })])),
      [CLOSED_KEY]: JSON.stringify([{ url: "https://closed.example", title: "Closed Page", favicon: "", order: 9, spaceId: "s1" }]),
      [HISTORY_KEY]: JSON.stringify([{ id: "h1", url: "https://hist.example", title: "Hist Page", visitedAt: 1, spaceId: "s1", tabId: "gone" }]),
    },
  });
  await app.wait(1200);
  // the persisted closed tab reopens through the menu shortcut
  await app.keyboard.press("mod+shift+t");
  await app.wait(600);
  expect(app.shows("text:Closed Page")).toBe(true);
  // the stack was consumed and saved back empty
  await app.wait(800);
  expect(JSON.parse(app.storage()[CLOSED_KEY] ?? "[]")).toEqual([]);
  // the persisted history entry shows in the command palette
  await app.keyboard.press("mod+t");
  await app.wait(500);
  expect(app.shows("text:Hist Page")).toBe(true);
  await app.keyboard.press("escape");
}, 30000);

test("closing the active tab focuses the previously used tab", async () => {
  const app = await open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: {
      ...v5StorageOf(seedState([
        tab("t1", "https://a.example", "Alpha", { order: 1 }),
        tab("t2", "https://b.example", "Beta", { order: 2 }),
        tab("t3", "https://c.example", "Gamma", { order: 3 }),
      ])),
    },
  });
  await app.wait(1200);
  // use Alpha then Gamma; closing Gamma must focus Alpha (MRU), not neighbour Beta.
  // the second mod+w then closes whichever tab took focus — Alpha iff MRU worked.
  await app.keyboard.press("mod+1");
  await app.keyboard.press("mod+3");
  await app.keyboard.press("mod+w");
  // close protection is asynchronous: while the first close probes, a repeated
  // mod+w coalesces into it instead of closing the next tab. wait for the
  // commit before pressing again, as a real user's second keystroke would
  // land after the tab visibly closed.
  await app.wait(1300);
  expect(app.shows("text:Gamma")).toBe(false);
  await app.keyboard.press("mod+w");
  await app.wait(1300);
  expect(app.shows("text:Alpha")).toBe(false);
  expect(app.shows("text:Beta")).toBe(true);
  expect(app.shows("text:Gamma")).toBe(false);
}, 30000);

test("legacy layouts open the history panel; rows open, copy, delete and clear behind confirmation", async () => {
  const app = await open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: {
      ...v5StorageOf(seedState([
        tab("t1", "https://a.example", "Alpha", { order: 1 }),
        tab("t2", "https://hist.example", "Beta", { order: 2 }),
      ])),
      [HISTORY_KEY]: JSON.stringify([
        { id: "h1", url: "https://hist.example", title: "Hist Page", visitedAt: 2, spaceId: "s1", tabId: "gone" },
        { id: "h2", url: "https://other.example", title: "Other Page", visitedAt: 1, spaceId: "s1", tabId: "gone" },
      ]),
    },
  });
  await app.wait(1200);
  expect(app.count("id:history-panel")).toBe(0);
  await app.keyboard.press("mod+t");
  await app.wait(500);
  expect(app.shows("text:Show History Panel")).toBe(true);
  await app.press("Show History Panel");
  await app.waitFor("id:history-panel");
  expect(app.shows("text:Hist Page")).toBe(true);
  expect(app.shows("text:Other Page")).toBe(true);

  await app.type("Search history", "Other");
  await app.wait(250);
  expect(app.shows("text:Hist Page")).toBe(false);
  expect(app.shows("text:Other Page")).toBe(true);
  await app.clear("Search history");
  await app.wait(250);
  expect(app.shows("text:Hist Page")).toBe(true);

  await app.press("text:Hist Page");
  await app.wait(900);
  const saved = JSON.parse(app.storage()[SAVE_KEY] ?? "{}");
  expect(saved.windows[0].layout.center.children[0].activeIndex).toBe(1);

  await app.rightClick("id:history-row-h1");
  const menu = app.menu();
  for (const label of ["Open", "Copy URL", "Delete Entry", "Clear History…"]) {
    if (!menu?.some((m) => m.label === label)) throw new Error(`missing ${label}: ${JSON.stringify(menu)}`);
  }
  await app.chooseMenuItem("Copy URL");
  await app.waitUntil(() => app.clipboard() === "https://hist.example");
  await app.rightClick("id:history-row-h1");
  await app.chooseMenuItem("Delete Entry");
  await app.waitUntil(() => !app.shows("text:Hist Page"));
  expect(app.shows("text:Other Page")).toBe(true);

  let confirmClear = false;
  let sawConfirmation = false;
  app.onDialog((dialog) => {
    if (dialog.title === "Clear History?") sawConfirmation = true;
    return confirmClear ? "Clear History" : "Cancel";
  });
  await app.press("text:Clear");
  await app.wait(400);
  expect(sawConfirmation).toBe(true);
  expect(app.shows("text:Other Page")).toBe(true);
  confirmClear = true;
  await app.press("text:Clear");
  await app.waitUntil(() => app.shows("text:No history yet"));
}, 30000);

test("legacy layouts open the downloads panel; terminal rows copy, remove and clear behind confirmation", async () => {
  const DOWNLOADS_KEY = "mybro-downloads-v1";
  const rows = [
    { id: "d1", kind: "download", url: "https://example.com/file-one.txt", filename: "file-one.txt", path: "/tmp/file-one.txt", state: "finished", bytes: 2048, startedAt: 100, finishedAt: 200, tabId: "", incognito: false },
    { id: "d2", kind: "download", url: "https://example.com/file-two.zip", filename: "file-two.zip", path: "/tmp/file-two.zip", state: "failed", message: "network", startedAt: 50, finishedAt: 100, tabId: "", incognito: false },
  ];
  const app = await open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: {
      ...v5StorageOf(seedState([tab("t1", "https://a.example", "Alpha", { order: 1 })])),
      [DOWNLOADS_KEY]: JSON.stringify(rows),
    },
  });
  await app.wait(1200);
  expect(app.count("id:downloads-panel")).toBe(0);
  await app.keyboard.press("mod+t");
  await app.wait(500);
  expect(app.shows("text:Show Downloads Panel")).toBe(true);
  await app.press("Show Downloads Panel");
  await app.waitFor("id:downloads-panel");
  expect(app.shows("text:file-one.txt")).toBe(true);
  expect(app.shows("text:file-two.zip")).toBe(true);

  await app.type("Search downloads", "zero");
  await app.wait(250);
  expect(app.shows("text:No matching downloads")).toBe(true);
  await app.clear("Search downloads");
  await app.wait(250);
  expect(app.shows("text:file-one.txt")).toBe(true);

  await app.rightClick("id:download-row-d1");
  const menu = app.menu();
  for (const label of ["Open", "Reveal in Finder", "Copy URL", "Copy Path", "Remove Record", "Clear Finished Records…"]) {
    if (!menu?.some((m) => m.label === label)) throw new Error(`missing ${label}: ${JSON.stringify(menu)}`);
  }
  await app.chooseMenuItem("Copy URL");
  await app.waitUntil(() => app.clipboard() === "https://example.com/file-one.txt");
  await app.rightClick("id:download-row-d1");
  await app.chooseMenuItem("Remove Record");
  await app.waitUntil(() => !app.shows("text:file-one.txt"));
  await app.wait(700);
  expect((JSON.parse(app.storage()[DOWNLOADS_KEY] ?? "[]") as Array<{ id: string }>).map((r) => r.id)).toEqual(["d2"]);

  let confirmClear = false;
  let sawConfirmation = false;
  app.onDialog((dialog) => {
    if (dialog.title === "Clear Finished Records?") sawConfirmation = true;
    return confirmClear ? "Clear Records" : "Cancel";
  });
  await app.press("text:Clear Finished");
  await app.wait(400);
  expect(sawConfirmation).toBe(true);
  expect(app.shows("text:file-two.zip")).toBe(true);
  confirmClear = true;
  await app.press("text:Clear Finished");
  await app.waitUntil(() => app.shows("text:No downloads yet"));
  await app.wait(700);
  expect(JSON.parse(app.storage()[DOWNLOADS_KEY] ?? "[]")).toEqual([]);
}, 30000);
