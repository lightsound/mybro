import { test, open, expect } from "nsh/test";
import {
  SITE_SETTINGS_KEY, canonicalSiteKey, siteSettings, sitePermissionSnapshot, sanitizeSiteSettings,
  rememberSiteZoom, siteZoomForUrl, rememberSitePermission, handleSitePermissionEvent,
  forgetSiteSettings, resetSiteSettingsForTests,
} from "./src/sitesettings";
import { tabs, spaces, closedStack, tabMru } from "./src/state";
import { createTab, updateTab, zoomTab } from "./src/store";
import { forgetFocusedSiteSettings } from "./src/ui";
import { webRefs } from "./src/panels/viewport";
import { ensureMainBrowserWindow } from "./src/windows";
import { v5StorageOf } from "./test-persistence-seed";
import type { MyBroWebViewRef } from "./src/panels/mybro-webview";
import { group, layoutWith } from "./test-fixtures";

function mainWindow() {
  return ensureMainBrowserWindow();
}

function resetBrowser() {
  tabs.set({});
  spaces.set([{ id: "s1", name: "Main", icon: "🏠" }]);
  mainWindow().activeSpaceId.set("s1");
  mainWindow().layout.set(null);
  mainWindow().focusedGroupId.set(null);
  closedStack.set([]);
  tabMru.set([]);
  webRefs.clear();
  resetSiteSettingsForTests();
}

test("site keys are full canonical http(s) origins and reject non-sites", () => {
  expect(canonicalSiteKey("HTTPS://EXAMPLE.COM:443/some/path")).toBe("https://example.com");
  expect(canonicalSiteKey("http://example.com:80")).toBe("http://example.com");
  expect(canonicalSiteKey("http://example.com:8080")).toBe("http://example.com:8080");
  expect(canonicalSiteKey("https://[::1]:443/")).toBe("https://[::1]");
  expect(canonicalSiteKey("https://user@example.com/")).toBe("https://example.com");
  expect(canonicalSiteKey("https://sub.example.com")).not.toBe(canonicalSiteKey("https://example.com"));
  expect(canonicalSiteKey("file:///tmp/page.html")).toBe(null);
  expect(canonicalSiteKey("about:blank")).toBe(null);
  expect(canonicalSiteKey("not a url")).toBe(null);
  expect(canonicalSiteKey("ftp://example.com/")).toBe(null);
});

test("site settings sanitize corrupt data, canonicalize keys and roundtrip v1", () => {
  const clean = sanitizeSiteSettings({
    version: 1,
    sites: {
      "HTTPS://EXAMPLE.COM:443/path": {
        zoom: 9,
        updatedAt: 10,
        permissions: { geolocation: "allow", notification: "deny", "media:camera": "allow", bogus: "allow", "media:microphone": "sometimes" },
      },
      "file:///tmp/a": { zoom: 1.5, updatedAt: 1 },
      "https://empty.example": { updatedAt: 1 },
    },
  });
  const entry = clean.sites["https://example.com"];
  expect(entry.zoom).toBe(2);
  expect(entry.updatedAt).toBe(10);
  expect(entry.permissions).toEqual({ geolocation: "allow", notification: "deny", "media:camera": "allow" });
  expect(clean.sites["file:///tmp/a"]).toBeUndefined();
  expect(clean.sites["https://empty.example"]).toBeUndefined();
  expect(sanitizeSiteSettings(JSON.parse(JSON.stringify(clean)))).toEqual(clean);
  expect(sanitizeSiteSettings({ version: 0, sites: {} }).sites).toEqual({});
  expect(sanitizeSiteSettings("corrupt").sites).toEqual({});
});

test("site settings prune the oldest entries at the cap", () => {
  const sites: Record<string, unknown> = {};
  for (let i = 0; i < 205; i++) {
    sites[`https://site${i}.example`] = { zoom: 1.2, updatedAt: i + 1 };
  }
  const clean = sanitizeSiteSettings({ version: 1, sites });
  expect(Object.keys(clean.sites).length).toBe(200);
  expect(clean.sites["https://site0.example"]).toBeUndefined();
  expect(clean.sites["https://site4.example"]).toBeUndefined();
  expect(clean.sites["https://site5.example"]).toBeDefined();
  expect(clean.sites["https://site204.example"]).toBeDefined();
});

test("zoom memory roundtrips, reset deletes the override, and incognito neither reads nor writes", () => {
  resetSiteSettingsForTests();
  expect(rememberSiteZoom("https://example.com/path", 1.4)).toBe(true);
  expect(siteZoomForUrl("https://example.com/other")).toBe(1.4);
  expect(siteZoomForUrl("https://sub.example.com/other")).toBeUndefined();
  expect(rememberSiteZoom("https://example.com/path", 1)).toBe(true);
  expect(siteZoomForUrl("https://example.com/other")).toBeUndefined();
  expect(siteSettings().sites["https://example.com"]).toBeUndefined();

  expect(rememberSiteZoom("https://example.com/path", Number.NaN)).toBe(false);
  expect(rememberSiteZoom("file:///tmp/page", 1.4)).toBe(false);
  expect(rememberSiteZoom("about:blank", 1.4)).toBe(false);
  expect(rememberSiteZoom("https://private.example", 1.4, true)).toBe(false);
  expect(siteZoomForUrl("https://private.example", true)).toBeUndefined();
});

test("permission decisions validate host payloads, persist allow and deny, and forget removes a site", () => {
  resetSiteSettingsForTests();
  expect(handleSitePermissionEvent({ action: "decision", origin: "HTTPS://EXAMPLE.COM:443", kind: "notification", decision: "allow" }, false)).toBe(true);
  expect(rememberSitePermission("https://example.com", "geolocation", "deny")).toBe(true);
  expect(rememberSitePermission("https://example.com", "media:camera", "allow")).toBe(true);
  expect(sitePermissionSnapshot()["https://example.com"]).toEqual({ notification: "allow", geolocation: "deny", "media:camera": "allow" });

  expect(handleSitePermissionEvent({ action: "decision", origin: "https://evil.example", kind: "bogus", decision: "allow" }, false)).toBe(false);
  expect(handleSitePermissionEvent({ action: "decision", origin: "file:///tmp/a", kind: "notification", decision: "allow" }, false)).toBe(false);
  expect(handleSitePermissionEvent({ action: "decision", origin: "https://private.example", kind: "notification", decision: "allow" }, true)).toBe(false);
  expect(sitePermissionSnapshot()["https://private.example"]).toBeUndefined();

  expect(rememberSiteZoom("https://example.com", 1.3)).toBe(true);
  expect(forgetSiteSettings("https://example.com")).toBe(true);
  expect(siteSettings().sites["https://example.com"]).toBeUndefined();
  expect(sitePermissionSnapshot()["https://example.com"]).toBeUndefined();
});

test("tab zoom writes site memory and future tabs plus cross-site visits inherit it", () => {
  resetBrowser();
  const first = createTab("https://example.com/a", { activate: false }, "main");
  zoomTab(first, "in");
  expect(tabs()[first].zoom).toBe(1.1);
  expect(siteZoomForUrl("https://example.com")).toBe(1.1);

  const second = createTab("https://example.com/b", { activate: false }, "main");
  expect(tabs()[second].zoom).toBe(1.1);
  const subdomain = createTab("https://sub.example.com/b", { activate: false }, "main");
  expect(tabs()[subdomain].zoom).toBeUndefined();

  updateTab(first, { url: "https://other.example/a" });
  expect(tabs()[first].zoom).toBe(1);
  updateTab(first, { url: "https://example.com/c" });
  expect(tabs()[first].zoom).toBe(1.1);
  zoomTab(first, "in");
  expect(tabs()[first].zoom).toBe(1.2);
  updateTab(first, { url: "https://example.com/deeper" });
  expect(tabs()[first].zoom).toBe(1.2);

  zoomTab(first, "reset");
  expect(tabs()[first].zoom).toBe(1);
  expect(siteZoomForUrl("https://example.com")).toBeUndefined();
});

test("non-persistable urls never count as one shared site across navigation", () => {
  resetBrowser();
  const id = createTab("file:///tmp/a.html", { activate: false }, "main");
  zoomTab(id, "in");
  expect(tabs()[id].zoom).toBe(1.1);
  expect(siteZoomForUrl("file:///tmp/a.html")).toBeUndefined();
  updateTab(id, { url: "file:///tmp/b.html" });
  expect(tabs()[id].zoom).toBe(1);
  updateTab(id, { url: "about:blank" });
  expect(tabs()[id].zoom).toBe(1);
});

test("incognito zoom remains tab-local and never touches persistent memory", () => {
  resetBrowser();
  const normal = createTab("https://example.com/a", { activate: false }, "main");
  zoomTab(normal, "in");
  expect(siteZoomForUrl("https://example.com")).toBe(1.1);

  const privateTab = createTab("https://example.com/a", { activate: false, incognito: true }, "main");
  expect(tabs()[privateTab].zoom).toBeUndefined();
  zoomTab(privateTab, "in");
  expect(tabs()[privateTab].zoom).toBe(1.1);
  expect(siteZoomForUrl("https://example.com")).toBe(1.1);
  updateTab(privateTab, { url: "https://other.example/a" });
  expect(tabs()[privateTab].zoom).toBe(1);
  updateTab(privateTab, { url: "https://example.com/b" });
  expect(tabs()[privateTab].zoom).toBe(1);
});

test("forget focused site settings clears stored memory and live native session memory", () => {
  resetBrowser();
  const id = createTab("https://example.com/a", { activate: false }, "main");
  mainWindow().layout.set(layoutWith([group(2, ["tab:" + id], 0)]));
  mainWindow().focusedGroupId.set(2);
  expect(rememberSiteZoom("https://example.com", 1.4)).toBe(true);
  expect(rememberSitePermission("https://example.com", "notification", "allow")).toBe(true);
  const forgotten: string[] = [];
  webRefs.set(id, { forgetSitePermissions: (origin: string) => forgotten.push(origin) } as unknown as MyBroWebViewRef);

  expect(forgetFocusedSiteSettings("main")).toBe("https://example.com");
  expect(siteSettings().sites["https://example.com"]).toBeUndefined();
  expect(forgotten).toEqual(["https://example.com"]);
});

test("forget focused site settings is unavailable for private or non-persistable tabs", () => {
  resetBrowser();
  const id = createTab("file:///tmp/page.html", { activate: false, incognito: true }, "main");
  const main = mainWindow();
  main.layout.set(layoutWith([group(2, ["tab:" + id], 0)]));
  main.focusedGroupId.set(2);
  expect(forgetFocusedSiteSettings("main")).toBe(null);
});

test("the command palette forgets the focused tab's site settings", async () => {
  const tab = {
    id: "t1", url: "https://a.example/page", title: "Alpha", kind: "normal", spaceId: "s1",
    sleeping: false, scrollY: 0, lastActiveAt: 1, order: 1, favicon: "",
  };
  const app = await open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: {
      ...v5StorageOf({
        tabs: { t1: tab },
        spaces: [{ id: "s1", name: "Main", icon: "🏠" }],
        activeSpaceId: "s1",
        layout: {
          center: { type: "split", id: 1, axis: "horizontal", children: [{ type: "tabs", id: 2, panels: ["tab:t1"], activeIndex: 0 }], sizes: [null] },
        },
      }),
      [SITE_SETTINGS_KEY]: JSON.stringify({
        version: 1,
        sites: {
          "https://a.example": {
            zoom: 1.4,
            permissions: { notification: "deny" },
            updatedAt: 1,
          },
        },
      }),
    },
  });
  await app.wait(1200);
  await app.keyboard.press("mod+t");
  await app.wait(500);
  expect(app.shows("text:Forget Site Settings: https://a.example")).toBe(true);
  await app.press("Forget Site Settings: https://a.example");
  await app.wait(1000);
  const stored = JSON.parse(app.storage()[SITE_SETTINGS_KEY] ?? "{}");
  expect(stored.sites?.["https://a.example"]).toBeUndefined();
}, 30000);
