import { test, open, expect } from "nsh/test";
import rulesUrl from "./ext/mybro-native/content-blocking-rules.json?url";
import { contentBlockingEnabledFrom } from "./src/contentblocking";
import { v5StorageOf } from "./test-persistence-seed";

const SAVE_KEY = "mybro-state-v5";

test("content-blocking setting sanitizes to protection-on except explicit false", () => {
  expect(contentBlockingEnabledFrom(null)).toBe(true);
  expect(contentBlockingEnabledFrom({})).toBe(true);
  expect(contentBlockingEnabledFrom({ contentBlocking: true })).toBe(true);
  expect(contentBlockingEnabledFrom({ contentBlocking: false })).toBe(false);
  expect(contentBlockingEnabledFrom({ contentBlocking: "off" })).toBe(true);
});

test("bundled content rules are valid conservative WebKit blocker JSON", async () => {
  const text = await (await fetch(rulesUrl)).text();
  const rules: unknown = JSON.parse(text);
  expect(Array.isArray(rules)).toBe(true);
  if (!Array.isArray(rules)) return;
  expect(rules.length).toBeGreaterThan(0);
  expect(rules.length).toBeLessThanOrEqual(150_000);
  expect(rules.length).toBeLessThanOrEqual(300);

  const filters = new Set<string>();
  const forbiddenInfrastructure = ["gstatic.com", "googleapis.com", "cloudflare.com", "cloudfront.net", "jquery", "jsdelivr", "unpkg"];
  for (const rule of rules) {
    expect(typeof rule).toBe("object");
    if (!rule || typeof rule !== "object") continue;
    const trigger = rule.trigger;
    const action = rule.action;
    expect(trigger && typeof trigger === "object").toBe(true);
    expect(action && typeof action === "object").toBe(true);
    if (!trigger || !action) continue;

    expect(typeof trigger["url-filter"]).toBe("string");
    expect(trigger["url-filter"].length).toBeGreaterThan(0);
    expect(/^[\x00-\x7f]+$/.test(trigger["url-filter"])).toBe(true);
    expect(() => new RegExp(trigger["url-filter"])).not.toThrow();
    expect(filters.has(trigger["url-filter"])).toBe(false);
    filters.add(trigger["url-filter"]);
    for (const forbidden of forbiddenInfrastructure) expect(trigger["url-filter"].includes(forbidden)).toBe(false);

    expect(action.type).toBe("block");
    expect(Object.keys(action)).toEqual(["type"]);
    expect(trigger["load-type"]).toEqual(["third-party"]);
    expect(Array.isArray(trigger["resource-type"])).toBe(true);
    expect(trigger["resource-type"]).not.toContain("document");
    expect(trigger["resource-type"]).not.toContain("top-document");
    expect(trigger["resource-type"]).not.toContain("child-document");
    expect(trigger["resource-type"]).toContain("script");
    expect(trigger["resource-type"]).toContain("image");
    expect(trigger["resource-type"]).toContain("raw");
  }

  const doubleclick = rules
    .map((rule) => rule.trigger["url-filter"] as string)
    .find((filter) => filter.includes("doubleclick"));
  expect(typeof doubleclick).toBe("string");
  const hostRule = new RegExp(doubleclick!);
  expect(hostRule.test("https://doubleclick.net/")).toBe(true);
  expect(hostRule.test("https://a.b.doubleclick.net:443/pixel")).toBe(true);
  expect(hostRule.test("https://user@doubleclick.net/pixel")).toBe(true);
  expect(hostRule.test("https://notdoubleclick.net/")).toBe(false);
  expect(hostRule.test("https://doubleclick.net.evil.example/")).toBe(false);

  const metaPixel = rules
    .map((rule) => rule.trigger["url-filter"] as string)
    .find((filter) => filter.includes("fbevents"));
  expect(typeof metaPixel).toBe("string");
  expect(new RegExp(metaPixel!).test("https://connect.facebook.net/en_US/fbevents.js")).toBe(true);
  expect(new RegExp(metaPixel!).test("https://connect.facebook.net/en_US/sdk.js")).toBe(false);
});

test("the palette shows content blocking and toggling persists it", async () => {
  const app = await open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: v5StorageOf({
      contentBlocking: false,
      searchEngine: "duckduckgo",
      tabs: {},
      spaces: [{ id: "s1", name: "Main", icon: "🏠" }],
      activeSpaceId: "s1",
      layout: null,
    }),
  });
  await app.wait(1200);
  await app.keyboard.press("mod+t");
  await app.wait(500);
  expect(app.shows("text:Content Blocking: Off")).toBe(true);
  await app.press("Content Blocking: Off");
  await app.wait(900);
  expect(JSON.parse(app.storage()[SAVE_KEY] ?? "{}").contentBlocking).toBe(true);
  await app.keyboard.press("mod+t");
  await app.wait(500);
  expect(app.shows("text:Content Blocking: On")).toBe(true);
  await app.press("Content Blocking: On");
  await app.wait(900);
  expect(JSON.parse(app.storage()[SAVE_KEY] ?? "{}").contentBlocking).toBe(false);
}, 30000);

test("the palette defaults content blocking on when the setting is absent", async () => {
  const app = await open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: v5StorageOf({
      tabs: {},
      spaces: [{ id: "s1", name: "Main", icon: "🏠" }],
      activeSpaceId: "s1",
      layout: null,
    }),
  });
  await app.wait(1200);
  await app.keyboard.press("mod+t");
  await app.wait(500);
  expect(app.shows("text:Content Blocking: On")).toBe(true);
}, 30000);
