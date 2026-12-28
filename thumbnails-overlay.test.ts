// Opened-app integration coverage of the wake placeholder overlay. The app is
// the real one; only the outermost file edges are stubbed — the native
// Thumbnails bridge in memory and `process.dataDir` as a token path, the
// contentblocking-palette pattern. what is proven here is shell behavior:
// which mounts read, when the overlay shows and when it must be gone. the
// pixels inside the image are the real harness's evidence, not this suite's.
import { test, open, expect } from "nsh/test";
import { v5StorageOf } from "./test-persistence-seed";
import type { TabEntity } from "./src/state";
import { tabEntity } from "./test-fixtures";

// the tabs these tests seed: one awake, one asleep outside the layout
const awake = tabEntity("a1", { url: "https://a.example" });
const asleep = tabEntity("s1", { url: "https://s.example", sleeping: true, order: 2 });

// one awake tab in the center group plus a sleeping one outside the layout,
// so the wake runs through the real row-press → activateTab → wakeTab path.
// the left dock carries the vertical tab list the rows render in, as the tab
// ops seeds do.
function seed(tabs: TabEntity[]) {
  const awakeKeys = tabs.filter((t) => !t.sleeping).map((t) => `tab:${t.id}`);
  return {
    tabs: Object.fromEntries(tabs.map((t) => [t.id, t])),
    spaces: [{ id: "s1", name: "Main", icon: "🏠" }],
    activeSpaceId: "s1",
    layout: {
      center: { type: "split", id: 1, axis: "horizontal", children: [{ type: "tabs", id: 2, panels: awakeKeys, activeIndex: 0 }], sizes: [null] },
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

// in-memory stand-in for the native Thumbnails file ops. reads and removals
// are recorded per tab id so absence is as observable as presence.
function memoryThumbnails(files: Record<string, string | null> = {}) {
  const record = {
    reads: [] as string[],
    removed: [] as string[],
    cleanups: 0,
    files: new Map(Object.entries(files)),
  };
  const functions = {
    "Thumbnails.read": (_dir: string, tabId: string) => {
      record.reads.push(tabId);
      return record.files.get(tabId) ?? null;
    },
    "Thumbnails.remove": (_dir: string, tabId: string) => {
      record.removed.push(tabId);
      record.files.delete(tabId);
    },
    "Thumbnails.cleanup": () => {
      record.cleanups += 1;
    },
  };
  return { functions, record };
}

const JPEG_DATA_URL = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD";

function openApp(seeded: TabEntity[], mem: ReturnType<typeof memoryThumbnails>) {
  return open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: v5StorageOf(seed(seeded)),
    clock: {},
    modules: {
      process: { dataDir: "/probe-data" },
      "mybro-native": mem.functions,
    },
  });
}

test("a real wake shows the stored capture and the first load completion retires it", async () => {
  const mem = memoryThumbnails({ s1: JPEG_DATA_URL });
  const app = await openApp([awake, asleep], mem);
  await app.waitFor("id:win:main:tab-row:s1");
  // boot swept the store exactly once, before anything user-visible ran
  expect(mem.record.cleanups).toBe(1);
  expect(app.count("id:wake-thumb-s1")).toBe(0);

  await app.press("id:win:main:tab-row:s1");
  await app.waitUntil(() => app.count("id:wake-thumb-s1") === 1);
  expect(mem.record.reads).toEqual(["s1"]);

  await app.nativeEvent("id:webview-s1", "load", { url: "https://s.example", loading: false });
  await app.waitUntil(() => app.count("id:wake-thumb-s1") === 0);
  // a later ordinary load does not bring it back: the marker retired for good
  await app.nativeEvent("id:webview-s1", "load", { url: "https://s.example/next", loading: false });
  await app.wait(400);
  expect(app.count("id:wake-thumb-s1")).toBe(0);
}, 30000);

test("a load error retires the placeholder just as completion does", async () => {
  const mem = memoryThumbnails({ s1: JPEG_DATA_URL });
  const app = await openApp([awake, asleep], mem);
  await app.waitFor("id:win:main:tab-row:s1");
  await app.press("id:win:main:tab-row:s1");
  await app.waitUntil(() => app.count("id:wake-thumb-s1") === 1);

  await app.nativeEvent("id:webview-s1", "error", {
    message: "The Internet connection appears to be offline.",
    domain: "NSURLErrorDomain",
    nsError: -1009,
    provisional: true,
    url: "https://s.example",
  });
  await app.waitUntil(() => app.count("id:wake-thumb-s1") === 0);
}, 30000);

test("a missing capture means no overlay even on a real wake", async () => {
  const mem = memoryThumbnails();
  const app = await openApp([awake, asleep], mem);
  await app.waitFor("id:win:main:tab-row:s1");
  await app.press("id:win:main:tab-row:s1");
  // the read happened — absence is a store answer, not a skipped read — and
  // still no overlay shows
  await app.waitUntil(() => mem.record.reads.includes("s1"));
  await app.wait(400);
  expect(app.count("id:wake-thumb-s1")).toBe(0);
}, 30000);

test("an ordinary awake mount never reads and never shows the overlay", async () => {
  const mem = memoryThumbnails({ a1: JPEG_DATA_URL });
  const app = await openApp([awake], mem);
  await app.waitFor("id:webview-a1");
  await app.nativeEvent("id:webview-a1", "load", { url: "https://a.example", loading: false });
  await app.wait(400);
  expect(mem.record.reads).toEqual([]);
  expect(app.count("id:wake-thumb-a1")).toBe(0);
}, 30000);

// the late-resolution race, with the ordering proven rather than hoped for:
// the read stays pending for over a second of real time while the load event
// is fired and awaited. the event step measurably completes before the
// resolution (the pending module call does not block it), so the dismissal is
// settled state when the answer finally arrives — without the generation
// guard the overlay would appear then and nothing would ever retire it.
// incognito seeds are impossible here because restore scrubs private tabs
// even from hand-written state (correct privacy hygiene); the incognito
// absence evidence is the store-level marker tests plus the capture harness.
test("a read resolving after the wake reload finished never resurrects the overlay", async () => {
  const reads: string[] = [];
  const functions = {
    "Thumbnails.read": (_dir: string, tabId: string) => {
      reads.push(tabId);
      return new Promise<string | null>((resolve) => {
        setTimeout(() => resolve(JPEG_DATA_URL), 1500);
      });
    },
    "Thumbnails.remove": () => {},
    "Thumbnails.cleanup": () => {},
  };
  const app = await open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: v5StorageOf(seed([awake, asleep])),
    clock: {},
    modules: { process: { dataDir: "/probe-data" }, "mybro-native": functions },
  });
  const realSleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  await app.waitFor("id:win:main:tab-row:s1");
  // the press itself stays pending until the read resolves — its quietness
  // tracks the chain it triggered — so it is deliberately not awaited here
  const pressing = app.press("id:win:main:tab-row:s1");
  pressing.catch(() => {});
  await realSleep(300);
  expect(reads).toEqual(["s1"]);
  // fired early and awaited to completion long before the 1500ms resolution:
  // the placeholder retirement is provably settled first
  const dismissed = app.nativeEvent("id:webview-s1", "load", { url: "https://s.example", loading: false });
  await dismissed;
  await pressing;
  await realSleep(400);
  expect(app.count("id:wake-thumb-s1")).toBe(0);
}, 30000);

test("closing a tab removes its file through the real store path", async () => {
  const mem = memoryThumbnails({ a1: JPEG_DATA_URL });
  const app = await openApp([awake, tabEntity("b1", { url: "https://b.example", order: 2 })], mem);
  await app.waitFor("id:win:main:tab-row:a1");
  // close through the dock's own row close control path: middle-click is the
  // direct close protection entry the tab ops tests use
  await app.press("id:win:main:tab-row:a1", { button: "middle" });
  await app.waitUntil(() => mem.record.removed.includes("a1"), { timeout: 7000 });
  expect(mem.record.removed).toEqual(["a1"]);
}, 30000);
