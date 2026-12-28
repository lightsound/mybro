import { test, open, expect, type App, type ViewLayout } from "nsh/test";

const toolStrip = (panel: string) => `id:win:main:tool-strip:${panel}`;
const toolGrip = (panel: string) => `id:win:main:tool-grip:${panel}`;
const browserGrip = "id:win:main:browser-grip";

function expectInside(inner: ViewLayout | null, outer: ViewLayout | null) {
  expect(inner!.x).toBeGreaterThanOrEqual(outer!.x);
  expect(inner!.y).toBeGreaterThanOrEqual(outer!.y);
  expect(inner!.x + inner!.width).toBeLessThanOrEqual(outer!.x + outer!.width);
  expect(inner!.y + inner!.height).toBeLessThanOrEqual(outer!.y + outer!.height);
}

function expectToolGrip(app: App, panel: string) {
  const strip = app.layout(toolStrip(panel));
  const grip = app.layout(toolGrip(panel));
  expect(strip?.width).toBe(60);
  expect(strip?.height).toBe(12);
  expect(grip?.width).toBe(28);
  expect(grip?.height).toBe(3);
  expect(app.viewStyle(toolGrip(panel))?.backgroundColor).toBe("#73737373");
  expectInside(grip, strip);
}

test("tool panel grips are visible fixed-width native drag handles", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "macos" });
  await app.wait(1200);
  expectToolGrip(app, "favorites");
  expectToolGrip(app, "tabs");

  await app.keyboard.press("mod+t");
  await app.press("Show Downloads Panel");
  await app.waitFor("id:downloads-panel");
  for (const panel of ["history", "downloads", "extensions"]) expectToolGrip(app, panel);

  const before = app.layout(toolStrip("downloads"));
  await app.drag(toolStrip("downloads"), { x: 250, y: -350 });
  await app.wait(800);
  const after = app.layout(toolStrip("downloads"));
  expect(after?.width).toBe(60);
  expect(after && before ? after.y < before.y - 100 : false).toBe(true);
}, 30000);

test("browser panel grips are centered in their caps and start viewport drags", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "macos" });
  await app.wait(1200);
  const cap = app.layout("id:focus-ring-cap");
  const grip = app.layout(browserGrip);
  expect(grip?.width).toBe(28);
  expect(grip?.height).toBe(3);
  expectInside(grip, cap);
  if (!cap || !grip) throw new Error("missing browser grip");
  expect(Math.abs((cap.x + cap.width / 2) - (grip.x + grip.width / 2))).toBeLessThanOrEqual(0.51);

  await app.press("◫");
  await app.wait(600);
  expect(app.count(browserGrip)).toBe(2);
  const from = app.layout("focus-ring-cap >> nth=0");
  const to = app.layout("focus-ring-cap >> nth=1");
  if (!from || !to) throw new Error("missing split browser caps");
  const dx = (to.x + to.width / 2) - (from.x + from.width / 2);
  await app.drag(`${browserGrip} >> nth=0`, { x: dx, y: 400 });
  await app.wait(800);
  expect(app.count("focus-ring-cap")).toBe(1);
}, 30000);
