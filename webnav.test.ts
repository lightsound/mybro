import { test, expect } from "nsh/test";
import { burstWindowAdmission, classifyNavUrl, externalOpenPromptText, externalOpenPrompts, handleWebNavMessage, installNavBridge, markdownLink, NAV_BRIDGE_SCRIPT, requestExternalOpen, resetExternalOpenStateForTests, sanitizeNavUrl, webMenuItems } from "./src/webnav";
import { GEOLOCATION_SCRIPT, installGeolocationBridge } from "./src/geolocation";
import { installNotificationBridge, NOTIFICATION_SCRIPT } from "./src/notificationshim";
import { installVaultCaptureBridge, VAULT_CAPTURE_SCRIPT } from "./src/vaultcapture";
import { serializedInstallerSource, stripNshCoverageHits } from "./src/injectedscript";
import {
  tabs, spaces, panelKey,
  allGroupsInCenter, openUrlInNewTab,
} from "./src/store";
import { ensureMainBrowserWindow } from "./src/windows";
import type { NavElement, NavEvent, NavWindow } from "./src/navpage";
import { tabEntity } from "./test-fixtures";

// a menu item as these tests read it: a separator has no label and no action
type MenuRow = { type?: "separator"; label?: string; onSelect?: () => void };
type FakeEvent = NavEvent & { defaultPrevented: boolean; button: number; metaKey: boolean; ctrlKey: boolean };

test("classifyNavUrl routes web, external and blocked schemes", () => {
  expect(classifyNavUrl("https://a.example/x")).toBe("tab");
  expect(classifyNavUrl("http://a.example")).toBe("tab");
  expect(classifyNavUrl("HTTPS://A.EXAMPLE")).toBe("tab");
  expect(classifyNavUrl("mailto:a@b.c")).toBe("external");
  expect(classifyNavUrl("tel:+12345")).toBe("external");
  expect(classifyNavUrl("slack://channel")).toBe("external");
  expect(classifyNavUrl("javascript:alert(1)")).toBe("ignore");
  expect(classifyNavUrl("JAVASCRIPT:alert(1)")).toBe("ignore");
  expect(classifyNavUrl("data:text/html,x")).toBe("ignore");
  expect(classifyNavUrl("file:///etc/passwd")).toBe("ignore");
  expect(classifyNavUrl("blob:https://a.example/1")).toBe("ignore");
  expect(classifyNavUrl("not a url")).toBe("ignore");
});

test("sanitizeNavUrl refuses non-absolute and blocked urls", () => {
  expect(sanitizeNavUrl("https://a.example/x")).toBe("https://a.example/x");
  expect(sanitizeNavUrl("  mailto:a@b.c ")).toBe("mailto:a@b.c");
  expect(sanitizeNavUrl("/relative/path")).toBe(null);
  expect(sanitizeNavUrl("javascript:alert(1)")).toBe(null);
  expect(sanitizeNavUrl("java\tscript:alert(1)")).toBe(null);
  expect(sanitizeNavUrl("data:text/html,x")).toBe(null);
  expect(sanitizeNavUrl("")).toBe(null);
  expect(sanitizeNavUrl(42)).toBe(null);
  expect(sanitizeNavUrl(null)).toBe(null);
});

async function flushMicrotasks(times = 4) {
  for (let index = 0; index < times; index += 1) await Promise.resolve();
}

test("burstWindowAdmission admits three requests and drops until the window ages", () => {
  let state: number[] = [];
  for (const at of [1_000, 1_100, 1_200]) {
    const admitted = burstWindowAdmission(state, at);
    expect(admitted.admitted).toBe(true);
    state = admitted.recent;
  }
  const fourth = burstWindowAdmission(state, 1_300);
  expect(fourth.admitted).toBe(false);
  expect(fourth.recent).toEqual([1_000, 1_100, 1_200]);
  expect(burstWindowAdmission(fourth.recent, 10_999).admitted).toBe(false);
  const cleared = burstWindowAdmission(fourth.recent, 11_000);
  expect(cleared.admitted).toBe(true);
  expect(cleared.recent).toEqual([1_100, 1_200, 11_000]);
});

test("requestExternalOpen confirms before exactly one external open", async () => {
  resetExternalOpenStateForTests();
  const opened: string[] = [];
  const seen: string[] = [];
  const outcome = requestExternalOpen("mailto:a@b.c", { tabId: "s1", origin: "https://a.example" }, {
    opener: async (url) => { opened.push(url); },
    confirm: async (prompt) => {
      seen.push(`${prompt.scheme}:${prompt.url}:${prompt.origin}`);
      return true;
    },
  });
  expect(outcome).toBe("prompt");
  expect(externalOpenPrompts().map((prompt) => prompt.url)).toEqual(["mailto:a@b.c"]);
  expect(opened).toEqual([]);
  await flushMicrotasks();
  expect(seen).toEqual(["mailto:mailto:a@b.c:https://a.example"]);
  expect(opened).toEqual(["mailto:a@b.c"]);
  expect(externalOpenPrompts()).toEqual([]);
  expect(requestExternalOpen("https://a.example", { tabId: "s1" }, { opener: async () => {} })).toBe("invalid");
  expect(requestExternalOpen("javascript:alert(1)", { tabId: "s1" }, { opener: async () => {} })).toBe("invalid");
  resetExternalOpenStateForTests();
});

test("requestExternalOpen cancel and rejected confirmation never open", async () => {
  resetExternalOpenStateForTests();
  const opened: string[] = [];
  const deps = {
    opener: async (url: string) => { opened.push(url); },
    confirm: async () => false,
  };
  expect(requestExternalOpen("mailto:cancel@example.com", { tabId: "s1" }, deps)).toBe("prompt");
  await flushMicrotasks();
  expect(opened).toEqual([]);
  expect(externalOpenPrompts()).toEqual([]);
  const throwing = { ...deps, confirm: async () => { throw new Error("dialog failed"); } };
  expect(requestExternalOpen("mailto:error@example.com", { tabId: "s1" }, throwing)).toBe("prompt");
  await flushMicrotasks();
  expect(opened).toEqual([]);
  expect(externalOpenPrompts()).toEqual([]);
  resetExternalOpenStateForTests();
});

test("requestExternalOpen drops a concurrent request for the same tab only", async () => {
  resetExternalOpenStateForTests();
  const opened: string[] = [];
  const prompts: string[] = [];
  let releaseFirst: (open: boolean) => void = () => {};
  const confirm = (prompt: { url: string; tabId: string }) => {
    prompts.push(`${prompt.tabId}:${prompt.url}`);
    if (prompt.tabId === "s1") return new Promise<boolean>((resolve) => { releaseFirst = resolve; });
    return Promise.resolve(true);
  };
  const deps = { opener: async (url: string) => { opened.push(url); }, confirm };
  expect(requestExternalOpen("mailto:first@example.com", { tabId: "s1" }, deps)).toBe("prompt");
  expect(requestExternalOpen("mailto:busy@example.com", { tabId: "s1" }, deps)).toBe("busy");
  expect(requestExternalOpen("mailto:other@example.com", { tabId: "s2" }, deps)).toBe("prompt");
  expect(prompts).toEqual(["s1:mailto:first@example.com", "s2:mailto:other@example.com"]);
  releaseFirst(true);
  await flushMicrotasks();
  expect(opened).toEqual(["mailto:other@example.com", "mailto:first@example.com"]);
  expect(externalOpenPrompts()).toEqual([]);
  resetExternalOpenStateForTests();
});

test("requestExternalOpen burst drops the fourth rapid request globally", async () => {
  resetExternalOpenStateForTests();
  const opened: string[] = [];
  const deps = {
    now: () => 50_000,
    opener: async (url: string) => { opened.push(url); },
    confirm: async () => true,
  };
  const outcomes = ["s1", "s2", "s3", "s4"].map((tabId) => requestExternalOpen(`mailto:${tabId}@example.com`, { tabId }, deps));
  expect(outcomes).toEqual(["prompt", "prompt", "prompt", "burst"]);
  await flushMicrotasks();
  expect(opened).toEqual(["mailto:s1@example.com", "mailto:s2@example.com", "mailto:s3@example.com"]);
  expect(externalOpenPrompts()).toEqual([]);
  resetExternalOpenStateForTests();
});

test("externalOpenPromptText names the requester, scheme and full sane url", () => {
  const text = externalOpenPromptText({ url: "zoommtg://zoom.us/join?123", scheme: "zoommtg", origin: "https://a.example" });
  expect(text.title).toBe("Open external application?");
  expect(text.description.includes("https://a.example wants to open this link")).toBe(true);
  expect(text.description.includes("Scheme: zoommtg")).toBe(true);
  expect(text.description.includes("zoommtg://zoom.us/join?123")).toBe(true);
  const long = "x".repeat(700);
  const truncated = externalOpenPromptText({ url: `ext:${long}`, scheme: "ext", origin: "" }).description;
  expect(truncated.includes("A page wants to open this link")).toBe(true);
  expect(truncated.length < 620).toBe(true);
  expect(truncated.includes("…")).toBe(true);
});

const ent = (id: string, order: number) => tabEntity(id, { order });

function mainWindow() {
  return ensureMainBrowserWindow();
}

function seed() {
  tabs.set({ s1: ent("s1", 1), s2: ent("s2", 2), s3: ent("s3", 3) });
  spaces.set([{ id: "s1", name: "Main", icon: "🏠" }]);
  mainWindow().activeSpaceId.set("s1");
  mainWindow().focusedGroupId.set(20);
  mainWindow().layout.set({
    center: {
      type: "split", id: 1, axis: "horizontal",
      children: [
        { type: "tabs", id: 10, panels: [panelKey("s1"), panelKey("s2")], activeIndex: 0 },
        { type: "tabs", id: 20, panels: [panelKey("s3")], activeIndex: 0 },
      ],
      sizes: [null, null],
    },
  });
}

const group = (id: number) => allGroupsInCenter(mainWindow().layout()).find((g) => g.id === id);

test("openUrlInNewTab places the tab in the source tab's group", () => {
  seed();
  const id = openUrlInNewTab("https://new.example", "s1");
  expect(id).not.toBe(null);
  expect(tabs()[id!]?.spaceId).toBe("s1");
  const g = group(10)!;
  expect(g.panels).toContain(panelKey(id!));
  // foreground: the new panel is active in its own group, not the focused one
  expect(g.panels[g.activeIndex ?? 0]).toBe(panelKey(id!));
  expect(group(20)!.panels).not.toContain(panelKey(id!));
  expect(mainWindow().focusedGroupId()).toBe(10);
});

test("openUrlInNewTab background keeps the active panel", () => {
  seed();
  const first = openUrlInNewTab("https://first.example", "s1");
  const second = openUrlInNewTab("https://bg.example", "s1", { background: true });
  const g = group(10)!;
  expect(g.panels).toContain(panelKey(second!));
  expect(g.panels[g.activeIndex ?? 0]).toBe(panelKey(first!));
  expect(mainWindow().focusedGroupId()).toBe(10);
});

test("openUrlInNewTab returns null for an unknown source tab", () => {
  seed();
  expect(openUrlInNewTab("https://x.example", "missing")).toBe(null);
});

test("handleWebNavMessage opens reported urls as tabs and routes external urls to the funnel", async () => {
  seed();
  resetExternalOpenStateForTests();
  handleWebNavMessage("s1", { type: "mybro:open-tab", url: "https://msg.example", background: true });
  const ids = Object.keys(tabs()).filter((k) => tabs()[k].url === "https://msg.example");
  expect(ids.length).toBe(1);
  const g = group(10)!;
  expect(g.panels).toContain(panelKey(ids[0]));
  expect(g.panels[g.activeIndex ?? 0]).not.toBe(panelKey(ids[0]));
  // blocked urls never become tabs; a forgeable external message reaches the
  // same confirmation funnel rather than opening a tab or the OS directly
  const opened: string[] = [];
  handleWebNavMessage("s1", { type: "mybro:open-tab", url: "javascript:alert(1)" });
  handleWebNavMessage("s1", { type: "mybro:open-external", url: "mailto:a@b.c" }, {
    externalOpen: {
      opener: async (url) => { opened.push(url); },
      confirm: async () => true,
    },
  });
  await flushMicrotasks();
  expect(opened).toEqual(["mailto:a@b.c"]);
  expect(Object.values(tabs()).filter((t) => t.url.startsWith("javascript:") || t.url.startsWith("mailto:")).length).toBe(0);
  resetExternalOpenStateForTests();
});

test("handleWebNavMessage dispatches error-page actions to their viewport hooks", () => {
  seed();
  let retries = 0;
  let proceeds = 0;
  let retryNonce: unknown = "unset";
  let proceedNonce: unknown = "unset";
  const hooks = {
    retryErrorPage: (nonce: unknown) => { retries += 1; retryNonce = nonce; },
    proceedInsecure: (nonce: unknown) => { proceeds += 1; proceedNonce = nonce; },
  };
  handleWebNavMessage("s1", { type: "mybro:retry-error-page", nonce: "retry-nonce" }, hooks);
  handleWebNavMessage("s1", { type: "mybro:proceed-insecure", nonce: "proceed-nonce" }, hooks);
  expect(retries).toBe(1);
  expect(proceeds).toBe(1);
  expect(retryNonce).toBe("retry-nonce");
  expect(proceedNonce).toBe("proceed-nonce");
  expect(Object.keys(tabs()).length).toBe(3);
  handleWebNavMessage("s1", { type: "mybro:retry-error-page" });
  handleWebNavMessage("s1", { type: "mybro:proceed-insecure" });
  expect(retries).toBe(1);
  expect(proceeds).toBe(1);
});

test("webMenuItems builds link and image sections", () => {
  const both = webMenuItems("s1", "https://a.example/x", "Example", "https://img.example/i.png");
  expect(both.map((i: MenuRow) => i.label ?? "separator")).toEqual([
    "Open Link in New Tab",
    "Open Link in Background Tab",
    "Copy Link",
    "Copy Link Without Tracking",
    "Copy Link as Markdown",
    "separator",
    "Open Image in New Tab",
    "Copy Image URL",
  ]);
  const linkOnly = webMenuItems("s1", "https://a.example/x", "", null);
  expect(linkOnly.map((i: MenuRow) => i.label ?? "separator")).toEqual([
    "Open Link in New Tab",
    "Open Link in Background Tab",
    "Copy Link",
    "Copy Link Without Tracking",
    "Copy Link as Markdown",
  ]);
  // external schemes have no tracker hygiene to apply, so the exact copy is
  // the only copy the menu offers
  const external = webMenuItems("s1", "mailto:a@b.c", "", null);
  expect(external.map((i: MenuRow) => i.label ?? "separator")).toEqual([
    "Open Link",
    "Copy Link",
    "Copy Link as Markdown",
  ]);
  expect(webMenuItems("s1", "javascript:alert(1)", "", "data:image/png,x")).toEqual([]);
});

test("webMenuItems adds download actions only for web file URLs", () => {
  const downloaded: string[] = [];
  const actions = { downloadFile: (url: string) => downloaded.push(url) };
  const both = webMenuItems("s1", "https://a.example/file.zip", "", "https://img.example/i.png", actions);
  expect(both.map((i: MenuRow) => i.label ?? "separator")).toEqual([
    "Open Link in New Tab",
    "Open Link in Background Tab",
    "Download Linked File",
    "Copy Link",
    "Copy Link Without Tracking",
    "Copy Link as Markdown",
    "separator",
    "Open Image in New Tab",
    "Save Image",
    "Copy Image URL",
  ]);
  (both.find((i: MenuRow) => i.label === "Download Linked File") as MenuRow).onSelect!();
  (both.find((i: MenuRow) => i.label === "Save Image") as MenuRow).onSelect!();
  expect(downloaded).toEqual(["https://a.example/file.zip", "https://img.example/i.png"]);

  const external = webMenuItems("s1", "mailto:a@b.c", "", null, actions);
  expect(external.map((i: MenuRow) => i.label)).not.toContain("Download Linked File");
  const blocked = webMenuItems("s1", "javascript:alert(1)", "", "data:image/png,x", actions);
  expect(blocked).toEqual([]);
});

test("webMenuItems orders page navigation before Save Page as PDF", () => {
  const calls: string[] = [];
  const actions = {
    back: () => calls.push("back"),
    forward: () => calls.push("forward"),
    reload: () => calls.push("reload"),
    savePdf: () => calls.push("pdf"),
  };
  const plain = webMenuItems("s1", null, "", null, actions);
  expect(plain.map((i: MenuRow) => i.label ?? "separator")).toEqual([
    "Back",
    "Forward",
    "Reload",
    "separator",
    "Save Page as PDF",
  ]);
  for (const item of plain) if (!("type" in item)) (item as MenuRow).onSelect!();
  expect(calls).toEqual(["back", "forward", "reload", "pdf"]);

  const link = webMenuItems("s1", "https://a.example/x", "", null, actions);
  expect(link.map((i: MenuRow) => i.label ?? "separator")).toEqual([
    "Open Link in New Tab",
    "Open Link in Background Tab",
    "Copy Link",
    "Copy Link Without Tracking",
    "Copy Link as Markdown",
    "separator",
    "Back",
    "Forward",
    "Reload",
    "separator",
    "Save Page as PDF",
  ]);
});

test("webMenuItems puts Save Page as PDF in the general section", () => {
  let saves = 0;
  const actions = { savePdf: () => { saves += 1; } };
  const pageOnly = webMenuItems("s1", null, "", null, actions);
  expect(pageOnly.map((i: MenuRow) => i.label ?? "separator")).toEqual(["Save Page as PDF"]);
  (pageOnly[0] as MenuRow).onSelect!();
  expect(saves).toBe(1);

  const link = webMenuItems("s1", "https://a.example/x", "", null, actions);
  expect(link.map((i: MenuRow) => i.label ?? "separator")).toEqual([
    "Open Link in New Tab",
    "Open Link in Background Tab",
    "Copy Link",
    "Copy Link Without Tracking",
    "Copy Link as Markdown",
    "separator",
    "Save Page as PDF",
  ]);
  (link.find((i: MenuRow) => i.label === "Save Page as PDF") as MenuRow).onSelect!();
  expect(saves).toBe(2);
});

test("copy rows write the exact, cleaned and markdown urls through the copy seam", () => {
  const url = "https://a.example/x?id=42&utm_source=newsletter&fbclid=abc";
  const written: string[] = [];
  const items = webMenuItems("s1", url, "Example", null, { copyText: (text) => written.push(text) });
  const write = (label: string) => {
    written.length = 0;
    (items.find((i: MenuRow) => i.label === label) as MenuRow).onSelect!();
    return written;
  };
  // Copy Link is the exact copy: every tracking parameter survives in it
  expect(write("Copy Link")).toEqual([url]);
  expect(write("Copy Link Without Tracking")).toEqual(["https://a.example/x?id=42"]);
  // markdown is sharing copy, so it carries the cleaned url
  expect(write("Copy Link as Markdown")).toEqual(["- [Example](https://a.example/x?id=42)"]);
});

test("copy rows leave already-clean and external urls byte-exact", () => {
  const written: string[] = [];
  const actions = { copyText: (text: string) => written.push(text) };
  const clean = webMenuItems("s1", "https://a.example/x?id=42", "", null, actions);
  (clean.find((i: MenuRow) => i.label === "Copy Link Without Tracking") as MenuRow).onSelect!();
  (clean.find((i: MenuRow) => i.label === "Copy Link as Markdown") as MenuRow).onSelect!();
  const external = webMenuItems("s1", "mailto:a@b.c?utm_source=x", "", null, actions);
  expect(external.map((i: MenuRow) => i.label)).not.toContain("Copy Link Without Tracking");
  (external.find((i: MenuRow) => i.label === "Copy Link as Markdown") as MenuRow).onSelect!();
  expect(written).toEqual([
    "https://a.example/x?id=42",
    "- [https://a.example/x?id=42](https://a.example/x?id=42)",
    "- [mailto:a@b.c?utm_source=x](mailto:a@b.c?utm_source=x)",
  ]);
});

test("copy image url writes through the same copy seam", () => {
  const written: string[] = [];
  const items = webMenuItems("s1", null, "", "https://img.example/i.png", { copyText: (text) => written.push(text) });
  (items.find((i: MenuRow) => i.label === "Copy Image URL") as MenuRow).onSelect!();
  expect(written).toEqual(["https://img.example/i.png"]);
});

// the bridge against a stubbed window: listeners are captured, postMessage
// payloads collected, clicks dispatched by hand
function installBridge() {
  const listeners = new Map<string, Array<(event: NavEvent) => void>>();
  const posted: unknown[] = [];
  const timeouts: Array<{ fn: () => void; ms: number }> = [];
  const win: NavWindow = {
    addEventListener(type: string, fn: (event: NavEvent) => void) {
      const arr = listeners.get(type) ?? [];
      arr.push(fn);
      listeners.set(type, arr);
    },
    setTimeout(fn: () => void, ms: number) {
      timeouts.push({ fn, ms });
      return timeouts.length;
    },
    nsh: { postMessage(d: string) { posted.push(JSON.parse(d)); } },
  };
  installNavBridge(win);
  return {
    win,
    posted,
    fire(type: string, ev: NavEvent) {
      for (const fn of listeners.get(type) ?? []) fn(ev);
    },
  };
}

const fakeTarget = (anchor: NavElement | null, img: NavElement | null) => ({
  closest(sel: string) {
    if (sel === "a[href],area[href]") return anchor;
    if (sel === "img") return img;
    return null;
  },
});

const fakeEvent = (target: NavElement | null, over: Partial<FakeEvent> = {}) => {
  const e = { target, defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, ...over } as FakeEvent;
  e.preventDefault = () => { e.defaultPrevented = true; };
  return e;
};

const fakeAnchor = (href: string, target = "") => ({
  href, target, textContent: "  Example\n link ", hasAttribute: () => false,
});

test("NAV_BRIDGE_SCRIPT embeds the self-contained installer", () => {
  expect(typeof NAV_BRIDGE_SCRIPT).toBe("string");
  expect(NAV_BRIDGE_SCRIPT.length > 1000).toBe(true);
  expect(NAV_BRIDGE_SCRIPT.includes("__mybroNav")).toBe(true);
  expect(NAV_BRIDGE_SCRIPT.includes("mybro:open-tab")).toBe(true);
  expect(NAV_BRIDGE_SCRIPT.includes("mybro:context-menu")).toBe(true);
  expect(NAV_BRIDGE_SCRIPT.includes("mybro:hover")).toBe(true);
  expect(NAV_BRIDGE_SCRIPT.includes("auxclick")).toBe(true);
  expect(NAV_BRIDGE_SCRIPT.includes("mouseover")).toBe(true);
  expect(NAV_BRIDGE_SCRIPT.includes("mouseout")).toBe(true);
  expect(NAV_BRIDGE_SCRIPT.includes("win.open =")).toBe(false);
  expect(NAV_BRIDGE_SCRIPT.includes("win.setTimeout")).toBe(true);
});

test("copy link as markdown uses the tab copy format", () => {
  expect(markdownLink("Example", "https://a.example/x")).toBe("- [Example](https://a.example/x)");
  expect(markdownLink("", "https://a.example/x")).toBe("- [https://a.example/x](https://a.example/x)");
});

test("nav bridge leaves click activation to native capture", () => {
  const b = installBridge();
  for (const [url, over] of [
    ["https://a.example/x", {}],
    ["https://b.example/y", { metaKey: true }],
    ["mailto:a@b.c", {}],
  ] as const) {
    const click = fakeEvent(fakeTarget(fakeAnchor(url, "_blank"), null), over);
    b.fire("click", click);
    expect(click.defaultPrevented).toBe(false);
  }
  expect(b.posted).toEqual([]);
});

test("nav bridge script keeps middle-click capture", () => {
  const b = installBridge();
  const mid = fakeEvent(fakeTarget(fakeAnchor("https://c.example/z"), null), { button: 1 });
  b.fire("auxclick", mid);
  expect(mid.defaultPrevented).toBe(true);
  expect(b.posted).toContainEqual({ type: "mybro:open-tab", url: "https://c.example/z", background: true });

  // middle button other than 1 is not ours
  b.posted.length = 0;
  b.fire("auxclick", fakeEvent(fakeTarget(fakeAnchor("https://e.example/v"), null), { button: 2 }));
  expect(b.posted).toEqual([]);
});

test("nav bridge middle clicks route external schemes and refuse dangerous ones", () => {
  const b = installBridge();
  const mail = fakeEvent(fakeTarget(fakeAnchor("mailto:a@b.c"), null), { button: 1 });
  b.fire("auxclick", mail);
  expect(mail.defaultPrevented).toBe(true);
  expect(b.posted).toContainEqual({ type: "mybro:open-external", url: "mailto:a@b.c" });

  b.posted.length = 0;
  const js = fakeEvent(fakeTarget(fakeAnchor("javascript:alert(1)"), null), { button: 1 });
  b.fire("auxclick", js);
  expect(js.defaultPrevented).toBe(true);
  expect(b.posted).toEqual([]);
});

test("nav bridge script reports page context menus but preserves editing menus", () => {
  const b = installBridge();
  const both = fakeEvent(fakeTarget(
    fakeAnchor("https://a.example/x"),
    { currentSrc: "https://img.example/i.png", src: "" },
  ));
  b.fire("contextmenu", both);
  expect(both.defaultPrevented).toBe(true);
  expect(b.posted).toEqual([{
    type: "mybro:context-menu",
    link: { url: "https://a.example/x", text: "Example link" },
    image: { url: "https://img.example/i.png" },
  }]);

  // an ordinary page surface gets mybro's menu for page-level actions
  b.posted.length = 0;
  const plain = fakeEvent(fakeTarget(null, null));
  b.fire("contextmenu", plain);
  expect(plain.defaultPrevented).toBe(true);
  expect(b.posted).toEqual([{ type: "mybro:context-menu" }]);

  // editable text keeps the platform menu
  b.posted.length = 0;
  const editableTarget = {
    closest(selector: string): NavElement | null {
      return selector === "input,textarea,[contenteditable]" ? { tagName: "INPUT" } as NavElement : null;
    },
  };
  const editable = fakeEvent(editableTarget);
  b.fire("contextmenu", editable);
  expect(editable.defaultPrevented).toBe(false);
  expect(b.posted).toEqual([]);

  // selected text keeps the platform menu
  b.win.getSelection = () => ({
    isCollapsed: false,
    toString: () => "selected text",
  });
  const selected = fakeEvent(fakeTarget(null, null));
  b.fire("contextmenu", selected);
  expect(selected.defaultPrevented).toBe(false);
  expect(b.posted).toEqual([]);
  delete b.win.getSelection;

  // a page that already handled the menu keeps it
  b.posted.length = 0;
  const handled = fakeEvent(fakeTarget(fakeAnchor("https://a.example/x"), null), { defaultPrevented: true });
  b.fire("contextmenu", handled);
  expect(b.posted).toEqual([]);
});

test("handleWebNavMessage routes sanitized hover state to the viewport hook", () => {
  seed();
  const seen: (string | null)[] = [];
  const hooks = { hover: (url: string | null) => seen.push(url) };
  handleWebNavMessage("s1", { type: "mybro:hover", url: " https://a.example/x " }, hooks);
  handleWebNavMessage("s1", { type: "mybro:hover" }, hooks);
  handleWebNavMessage("s1", { type: "mybro:hover", url: "javascript:alert(1)" }, hooks);
  handleWebNavMessage("s1", { type: "mybro:hover", url: "/relative" }, hooks);
  expect(seen).toEqual(["https://a.example/x", null]);
  expect(Object.keys(tabs()).length).toBe(3);
});

test("nav bridge reports link hover once and clears once outside links", () => {
  const b = installBridge();
  const anchor = fakeAnchor("https://a.example/x");
  const inside = fakeTarget(anchor, null);
  b.fire("mouseover", fakeEvent(inside));
  expect(b.posted).toEqual([{ type: "mybro:hover", url: "https://a.example/x" }]);

  // moving across descendants of the same anchor is not a display-state change
  b.fire("mouseover", fakeEvent(fakeTarget(anchor, null)));
  b.fire("mouseout", fakeEvent(inside, { relatedTarget: fakeTarget(anchor, null) }));
  expect(b.posted.length).toBe(1);

  // the first non-link mouseover clears; moving across more non-links posts nothing
  b.fire("mouseover", fakeEvent(fakeTarget(null, null)));
  expect(b.posted).toEqual([
    { type: "mybro:hover", url: "https://a.example/x" },
    { type: "mybro:hover" },
  ]);
  b.fire("mouseover", fakeEvent(fakeTarget(null, null)));
  expect(b.posted.length).toBe(2);
});

test("nav bridge coalesces direct anchor-to-anchor movement", () => {
  const b = installBridge();
  const a = fakeAnchor("https://a.example/x");
  const targetA = fakeTarget(a, null);
  const targetB = fakeTarget(fakeAnchor("https://b.example/y"), null);
  b.fire("mouseover", fakeEvent(targetA));
  b.fire("mouseout", fakeEvent(targetA, { relatedTarget: targetB }));
  b.fire("mouseover", fakeEvent(targetB));
  expect(b.posted).toEqual([
    { type: "mybro:hover", url: "https://a.example/x" },
    { type: "mybro:hover", url: "https://b.example/y" },
  ]);

  // leaving the window has no related target, so the status still clears
  b.fire("mouseout", fakeEvent(targetB, { relatedTarget: null }));
  expect(b.posted).toEqual([
    { type: "mybro:hover", url: "https://a.example/x" },
    { type: "mybro:hover", url: "https://b.example/y" },
    { type: "mybro:hover" },
  ]);
});

test("nav bridge hover supports svg hrefs and skips blocked schemes", () => {
  const b = installBridge();
  const svgAnchor = { href: { baseVal: "https://svg.example/x" }, textContent: "svg", hasAttribute: () => false };
  b.fire("mouseover", fakeEvent(fakeTarget(svgAnchor, null)));
  expect(b.posted).toEqual([{ type: "mybro:hover", url: "https://svg.example/x" }]);

  b.fire("mouseover", fakeEvent(fakeTarget(fakeAnchor("javascript:alert(1)"), null)));
  expect(b.posted).toEqual([
    { type: "mybro:hover", url: "https://svg.example/x" },
    { type: "mybro:hover" },
  ]);
  b.posted.length = 0;
  b.fire("mouseover", fakeEvent(fakeTarget(fakeAnchor("javascript:alert(1)"), null)));
  expect(b.posted).toEqual([]);
});

// NSH test bundles deliberately disable dynamic code compilation, so the
// guard cannot simply `new Function` the serialized installer. This is a
// deliberately small lexical analysis instead: enough to catch obvious
// references that are neither declared inside the installer nor standard JS
// globals. It is not a complete JavaScript parser. In particular it treats
// declarations as function-wide, understands only simple object keys, and its
// regexp/division discrimination is heuristic. That is an acceptable trade-off
// for these intentionally ES5-style installers; a failure here is a prompt to
// keep the installer self-contained, not something to silence casually.

type Token = { text: string; kind: "id" | "literal" | "punct" };

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*/;

function regexAllowedAfter(previous: string): boolean {
  return !previous ||
    ["=", "(", "{", "[", ",", ";", ":", "!", "?", "+", "-", "*", "%", "&", "|", "^", "~", "<", ">"].includes(previous) ||
    ["return", "typeof", "case", "delete", "void", "in", "of", "new", "else", "do"].includes(previous);
}

type Scan = { next: number; token: Token } | null;

function skipInsignificant(source: string, i: number): number | null {
  const ch = source[i];
  if (/\s/.test(ch)) return i + 1;
  if (source.startsWith("//", i)) {
    const end = source.indexOf("\n", i + 2);
    return end < 0 ? source.length : end + 1;
  }
  if (source.startsWith("/*", i)) {
    const end = source.indexOf("*/", i + 2);
    return end < 0 ? source.length : end + 2;
  }
  return null;
}

function scanQuotedString(source: string, i: number): Scan {
  const quote = source[i];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  i += 1;
  while (i < source.length) {
    if (source[i] === "\\") i += 2;
    else if (source[i] === quote) {
      i += 1;
      break;
    } else i += 1;
  }
  return { next: i, token: { text: "literal", kind: "literal" } };
}

function scanRegexLiteral(source: string, i: number, previous: string): Scan {
  if (source[i] !== "/" || !regexAllowedAfter(previous)) return null;
  i += 1;
  let inClass = false;
  while (i < source.length) {
    if (source[i] === "\\") i += 2;
    else if (source[i] === "[") {
      inClass = true;
      i += 1;
    } else if (source[i] === "]") {
      inClass = false;
      i += 1;
    } else if (source[i] === "/" && !inClass) {
      i += 1;
      while (/[a-z]/i.test(source[i] ?? "")) i += 1;
      break;
    } else i += 1;
  }
  return { next: i, token: { text: "literal", kind: "literal" } };
}

function scanIdentifier(source: string, i: number): Scan {
  const ident = IDENT.exec(source.slice(i))?.[0];
  if (!ident) return null;
  return { next: i + ident.length, token: { text: ident, kind: "id" } };
}

function scanNumberLiteral(source: string, i: number): Scan {
  if (!/[0-9]/.test(source[i])) return null;
  const number = /^[0-9][A-Za-z0-9_.]*/.exec(source.slice(i))?.[0] ?? source[i];
  return { next: i + number.length, token: { text: "literal", kind: "literal" } };
}

function scanPunctuation(source: string, i: number): { next: number; token: Token } {
  return { next: i + 1, token: { text: source[i], kind: "punct" } };
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let previous = "";
  while (i < source.length) {
    const skipped = skipInsignificant(source, i);
    if (skipped !== null) {
      i = skipped;
      continue;
    }
    const scanned =
      scanQuotedString(source, i) ??
      scanRegexLiteral(source, i, previous) ??
      scanIdentifier(source, i) ??
      scanNumberLiteral(source, i) ??
      scanPunctuation(source, i);
    tokens.push(scanned.token);
    previous = scanned.token.text;
    i = scanned.next;
  }
  return tokens;
}

const KEYWORDS = new Set([
  "break", "case", "catch", "continue", "debugger", "default", "delete", "do", "else", "finally", "for", "function",
  "if", "in", "instanceof", "new", "return", "switch", "this", "throw", "try", "typeof", "var", "void", "while", "with",
  "let", "const", "null", "true", "false", "undefined",
]);

const STANDARD_GLOBALS = new Set([
  "Array", "Boolean", "Date", "Error", "Infinity", "JSON", "Map", "Math", "NaN", "Number", "Object", "Promise", "arguments",
  "RegExp", "Set", "String", "TypeError", "decodeURIComponent", "encodeURIComponent", "globalThis", "isFinite", "isNaN",
  "parseFloat", "parseInt", "setTimeout", "clearTimeout",
]);

function declareFunctionNames(tokens: Token[], i: number, declared: Set<string>) {
  if (tokens[i + 1]?.kind === "id") declared.add(tokens[i + 1].text);
  const open = tokens.findIndex((token, index) => index >= i && token.text === "(");
  if (open < 0) return;
  let depth = 0;
  for (let j = open + 1; j < tokens.length; j += 1) {
    if (tokens[j].text === "(") depth += 1;
    if (tokens[j].text === ")") {
      if (depth === 0) break;
      depth -= 1;
    }
    if (depth === 0 && tokens[j].kind === "id") declared.add(tokens[j].text);
  }
}

function declareVarStatement(tokens: Token[], i: number, declared: Set<string>) {
  let expectName = true;
  let depth = 0;
  for (let j = i + 1; j < tokens.length; j += 1) {
    const token = tokens[j];
    if (token.text === ";" && depth === 0) break;
    if (["(", "[", "{"].includes(token.text)) depth += 1;
    if ([")", "]", "}"].includes(token.text)) depth -= 1;
    if (depth === 0 && token.text === ",") {
      expectName = true;
      continue;
    }
    if (depth === 0 && expectName && token.kind === "id") {
      declared.add(token.text);
      expectName = false;
    }
  }
}

function declareCatchParam(tokens: Token[], i: number, declared: Set<string>) {
  if (tokens[i + 1]?.text !== "(") return;
  for (let j = i + 2; j < tokens.length && tokens[j].text !== ")"; j += 1) {
    if (tokens[j].kind === "id") declared.add(tokens[j].text);
  }
}

function declaredIdentifiers(tokens: Token[]): Set<string> {
  const declared = new Set<string>();
  for (let i = 0; i < tokens.length; i += 1) {
    const text = tokens[i].text;
    if (text === "function") declareFunctionNames(tokens, i, declared);
    if (text === "var" || text === "let" || text === "const") declareVarStatement(tokens, i, declared);
    if (text === "catch") declareCatchParam(tokens, i, declared);
  }
  return declared;
}

function isFreeCandidate(tokens: Token[], i: number, declared: Set<string>): boolean {
  const token = tokens[i];
  if (token.kind !== "id" || KEYWORDS.has(token.text) || STANDARD_GLOBALS.has(token.text) || declared.has(token.text)) return false;
  const previous = tokens[i - 1]?.text ?? "";
  const next = tokens[i + 1]?.text ?? "";
  if (previous === ".") return false;
  if ((previous === "{" || previous === ",") && next === ":") return false;
  return true;
}

function freeIdentifiers(source: string): string[] {
  const tokens = tokenize(source);
  const declared = declaredIdentifiers(tokens);
  const free = new Set<string>();
  for (let i = 0; i < tokens.length; i += 1) {
    if (isFreeCandidate(tokens, i, declared)) free.add(tokens[i].text);
  }
  return [...free].sort();
}

function expectSelfContained(installer: (...args: never[]) => void) {
  const serialized = serializedInstallerSource(installer);
  expect(serialized.length > 100).toBe(true);
  expect(freeIdentifiers(serialized)).toEqual([]);
}

test("installer serialization strips NSH coverage hit statements", () => {
  const instrumented = "function x(win) {\n\thits$2[1]++;\n\twin.x = 1;\n\thits[2]++;\n}";
  expect(stripNshCoverageHits(instrumented)).toBe("function x(win) {\n\twin.x = 1;\n}");
});

test("injected installer scripts carry no NSH coverage hit statements", () => {
  const hitStatement = /\bhits(?:\$\d+)?\[\d+\]\+\+/;
  for (const script of [NAV_BRIDGE_SCRIPT, GEOLOCATION_SCRIPT, NOTIFICATION_SCRIPT, VAULT_CAPTURE_SCRIPT]) {
    expect(hitStatement.test(script)).toBe(false);
  }
});

test("navigation installer serialization has no obvious free identifiers", () => {
  expectSelfContained(installNavBridge);
});

test("geolocation installer serialization has no obvious free identifiers", () => {
  expectSelfContained(installGeolocationBridge);
});

test("notification installer serialization has no obvious free identifiers", () => {
  expectSelfContained(installNotificationBridge);
});

test("vault capture installer serialization has no obvious free identifiers", () => {
  expectSelfContained(installVaultCaptureBridge);
});

test("installer free-identifier scan catches an obvious captured module binding", () => {
  const source = "function installer(win){ var local=function(m){ win.nsh.postMessage(JSON.stringify(m)); }; local(1); capturedModule(); }";
  expect(freeIdentifiers(source)).toEqual(["capturedModule"]);
});
