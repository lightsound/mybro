import { test, open, type ViewLayout } from "nsh/test";

// the spaces row reorders by drag: 🏠 starts in the first cell and, after
// being dragged onto the third cell, sits about two column pitches to the
// right. the tiles themselves never move with the pointer — the grid renders
// in its would-be order — so the drop only confirms what the preview showed
test("space tiles reorder by drag within the spaces grid", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800, platform: "macos" });
  await app.wait(1200);
  // one seeded space (🏠) — add two more so a reorder is meaningful
  await app.press("id:new-space");
  await app.wait(300);
  await app.press("id:new-space");
  await app.wait(600);
  const count = app.count("id:space-tile");
  if (count !== 3) throw new Error(`expected 3 space tiles, got ${count}`);
  const boxes = [0, 1, 2].map((i) => app.layout(`id:space-tile >> nth=${i}`));
  if (boxes.some((b) => !b)) throw new Error("missing space tile layouts");
  // grid, not flex-wrap: every tile is the same full-cell width and height
  // (widths may round one px either way as the fraction distributes)
  const widths = boxes.map((b) => b!.width);
  const heights = boxes.map((b) => b!.height);
  if (!widths.every((w) => Math.abs(w - widths[0]) <= 1.5) || !heights.every((h) => Math.abs(h - 44) <= 0.76)) {
    throw new Error(`space tiles are not uniform grid cells: widths=${widths.join(",")} heights=${heights.join(",")}`);
  }
  const house = app.layout("🏠");
  if (!house) throw new Error("missing 🏠 text before drag");
  const center = (b: ViewLayout | null) => ({ x: b!.x + b!.width / 2, y: b!.y + b!.height / 2 });
  const c0 = center(boxes[0]);
  const c2 = center(boxes[2]);
  await app.dragAndHold("id:space-tile >> nth=0", { x: c2.x - c0.x, y: c2.y - c0.y });
  await app.wait(500);
  await app.drop();
  await app.wait(500);
  const after = app.layout("🏠");
  if (!after) throw new Error("missing 🏠 text after drop");
  const pitch = boxes[0]!.width + 8;
  const moved = after.x - house.x;
  console.log("SPACES reorder moved 🏠 by", moved, "pitch", pitch);
  if (moved < pitch * 1.5) {
    throw new Error(`🏠 did not move two cells right: before=${house.x} after=${after.x} pitch=${pitch}`);
  }
}, 25000);
