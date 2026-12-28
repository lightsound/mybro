import { test, expect } from "nsh/test";
import type { DockAreaLayout } from "nsh/base";
import { ensureNodeIds, spaces, tabMru, tabs } from "./src/state";
import { moveTabToSplit } from "./src/store";
import { walkNodes, type Tree } from "./src/tree";
import { ensureMainBrowserWindow, resetWindowRegistryForTests } from "./src/windows";
import type { ReadNode } from "./test-persistence-seed";
import { group, tabEntity } from "./test-fixtures";

const ent = (id: string, order: number) => tabEntity(id, { order });

// the centers these tests seed are objects and no more to the compiler: some
// are deliberately off the DockNode shape (sizes missing, or not an array)
const split = (id: number, axis: "horizontal" | "vertical", children: object[], sizes: (number | null)[] | undefined) => ({
  type: "split", id, axis, children, sizes,
});

function reset() {
  tabs.set({});
  spaces.set([{ id: "s1", name: "Main", icon: "🏠" }]);
  tabMru.set([]);
  resetWindowRegistryForTests();
}

function seedTabs(ids: string[]) {
  tabs.set(Object.fromEntries(ids.map((id, index) => [id, ent(id, index + 1)])));
}

function seedLayout(center: object) {
  const layout = { center } as DockAreaLayout;
  ensureNodeIds(layout);
  const win = ensureMainBrowserWindow();
  win.activeSpaceId.set("s1");
  win.layout.set(layout);
  return { win, layout };
}

function prepare(center: object, ids: string[] = ["stay", "mover"]) {
  reset();
  seedTabs(ids);
  const seeded = seedLayout(center);
  return {
    ...seeded,
    beforeIds: nodeIds(center),
    beforeJson: JSON.stringify(seeded.layout),
  };
}

function nodeIds(root: object): number[] {
  const ids: number[] = [];
  walkNodes(root as Tree, (node) => {
    if (typeof node.id === "number") ids.push(node.id);
  });
  return ids;
}

function expectUniqueNodeIds(root: object) {
  const ids = nodeIds(root);
  expect(new Set(ids).size).toBe(ids.length);
}

function expectFreshGroup(node: ReadNode | undefined, key: string, priorIds: number[]) {
  const id = node?.id;
  expect(typeof id).toBe("number");
  expect(priorIds).not.toContain(id);
  expect(node).toEqual({ type: "tabs", id, panels: [key], activeIndex: 0 });
}

function expectFreshSplit(node: ReadNode | undefined, axis: "horizontal" | "vertical", priorIds: number[]) {
  const id = node?.id;
  expect(node?.type).toBe("split");
  expect(typeof id).toBe("number");
  expect(priorIds).not.toContain(id);
  expect(node?.axis).toBe(axis);
  expect(node?.sizes).toEqual([null, null]);
  expect(Array.isArray(node?.children)).toBe(true);
}

function prepareRootGroup() {
  return prepare(group(10, ["tab:stay", "tab:mover"], 0));
}

function prepareSameAxisParent() {
  return prepare(split(1, "horizontal", [
    group(2, [], 0),
    group(3, ["tab:stay", "tab:mover"], 0),
    group(4, [], 0),
  ], [0.2, 0.3, 0.5]));
}

test("splitting right of a root center group wraps the target before the fresh group", () => {
  const { win, layout, beforeIds, beforeJson } = prepareRootGroup();

  moveTabToSplit("mover", "main", 10, "right");

  const center = win.layout()?.center as ReadNode;
  expectFreshSplit(center, "horizontal", beforeIds);
  expect(center.children.length).toBe(2);
  expect(center.children[0]).toEqual({ type: "tabs", id: 10, panels: ["tab:stay"], activeIndex: 0 });
  expectFreshGroup(center.children[1], "tab:mover", beforeIds);
  expect(center.children[0].id).not.toBe(center.children[1].id);
  expectUniqueNodeIds(center);
  expect(JSON.stringify(layout)).toBe(beforeJson);
});

test("splitting left of a root center group wraps the target after the fresh group", () => {
  const { win, beforeIds } = prepareRootGroup();

  moveTabToSplit("mover", "main", 10, "left");

  const center = win.layout()?.center as ReadNode;
  expectFreshSplit(center, "horizontal", beforeIds);
  expect(center.children.length).toBe(2);
  expectFreshGroup(center.children[0], "tab:mover", beforeIds);
  expect(center.children[1]).toEqual({ type: "tabs", id: 10, panels: ["tab:stay"], activeIndex: 0 });
  expect(center.children[0].id).not.toBe(center.children[1].id);
  expectUniqueNodeIds(center);
});

test("splitting right inside a same-axis parent splices child and null size after the target index", () => {
  const { win, beforeIds } = prepareSameAxisParent();

  moveTabToSplit("mover", "main", 3, "right");

  const center = win.layout()?.center as ReadNode;
  expect(center.id).toBe(1);
  expect(center.axis).toBe("horizontal");
  expect(center.children.length).toBe(4);
  expect(center.children[0].id).toBe(2);
  expect(center.children[1]).toEqual({ type: "tabs", id: 3, panels: ["tab:stay"], activeIndex: 0 });
  expectFreshGroup(center.children[2], "tab:mover", beforeIds);
  expect(center.children[3].id).toBe(4);
  expect(center.sizes).toEqual([0.2, 0.3, null, 0.5]);
  expectUniqueNodeIds(center);
});

test("splitting left inside a same-axis parent splices child and null size at the target index", () => {
  const { win, beforeIds } = prepareSameAxisParent();

  moveTabToSplit("mover", "main", 3, "left");

  const center = win.layout()?.center as ReadNode;
  expect(center.children.length).toBe(4);
  expect(center.children[0].id).toBe(2);
  expectFreshGroup(center.children[1], "tab:mover", beforeIds);
  expect(center.children[2]).toEqual({ type: "tabs", id: 3, panels: ["tab:stay"], activeIndex: 0 });
  expect(center.children[3].id).toBe(4);
  expect(center.sizes).toEqual([0.2, null, 0.3, 0.5]);
  expectUniqueNodeIds(center);
});

test("splitting inside a same-axis parent without sizes leaves sizes absent", () => {
  const centerWithoutSizes = {
    type: "split", id: 1, axis: "horizontal",
    children: [group(2, ["tab:stay", "tab:mover"], 0), group(3, [], 0)],
  };
  const { win, beforeIds } = prepare(centerWithoutSizes);

  moveTabToSplit("mover", "main", 2, "right");

  const center = win.layout()?.center as ReadNode;
  expect(center.children.map((node) => node.type)).toEqual(["tabs", "tabs", "tabs"]);
  expect(center.children[0].id).toBe(2);
  expectFreshGroup(center.children[1], "tab:mover", beforeIds);
  expect(center.children[2].id).toBe(3);
  expect(Object.prototype.hasOwnProperty.call(center, "sizes")).toBe(false);
  expect(center.sizes).toBeUndefined();
  expectUniqueNodeIds(center);
});

test("splitting inside a same-axis parent with non-array sizes leaves those sizes untouched", () => {
  const centerWithLegacySizes = {
    type: "split", id: 1, axis: "horizontal", sizes: "legacy",
    children: [group(2, ["tab:stay", "tab:mover"], 0), group(3, [], 0)],
  };
  const { win, beforeIds } = prepare(centerWithLegacySizes);

  moveTabToSplit("mover", "main", 2, "right");

  const center = win.layout()?.center as ReadNode;
  expect(center.children.length).toBe(3);
  expect(center.children[0].id).toBe(2);
  expectFreshGroup(center.children[1], "tab:mover", beforeIds);
  expect(center.children[2].id).toBe(3);
  expect(center.sizes).toBe("legacy");
  expectUniqueNodeIds(center);
});

test("splitting beside a child of a wrong-axis parent replaces that child with an axis-correct wrapper", () => {
  const { win, beforeIds } = prepare(split(1, "vertical", [
    group(2, ["tab:stay", "tab:mover"], 0),
    group(3, [], 0),
  ], [0.25, 0.75]));

  moveTabToSplit("mover", "main", 2, "right");

  const center = win.layout()?.center as ReadNode;
  expect(center.id).toBe(1);
  expect(center.axis).toBe("vertical");
  expect(center.children.length).toBe(2);
  expect(center.sizes).toEqual([0.25, 0.75]);
  const wrapper = center.children[0];
  expectFreshSplit(wrapper, "horizontal", beforeIds);
  expect(wrapper.children.length).toBe(2);
  expect(wrapper.children[0]).toEqual({ type: "tabs", id: 2, panels: ["tab:stay"], activeIndex: 0 });
  expectFreshGroup(wrapper.children[1], "tab:mover", beforeIds);
  expect(center.children[1].id).toBe(3);
  expectUniqueNodeIds(center);
});

test("splitting below a deeply nested target inserts into its same-axis nested parent", () => {
  const nested = split(3, "vertical", [
    group(4, [], 0),
    group(5, ["tab:stay", "tab:mover"], 0),
    group(6, [], 0),
  ], [0.2, 0.3, 0.5]);
  const { win, beforeIds } = prepare(split(1, "horizontal", [group(2, [], 0), nested], [null, null]));

  moveTabToSplit("mover", "main", 5, "bottom");

  const center = win.layout()?.center as ReadNode;
  expect(center.id).toBe(1);
  expect(center.children.length).toBe(2);
  expect(center.children[0].id).toBe(2);
  const parent = center.children[1];
  expect(parent.id).toBe(3);
  expect(parent.axis).toBe("vertical");
  expect(parent.children.length).toBe(4);
  expect(parent.children[0].id).toBe(4);
  expect(parent.children[1]).toEqual({ type: "tabs", id: 5, panels: ["tab:stay"], activeIndex: 0 });
  expectFreshGroup(parent.children[2], "tab:mover", beforeIds);
  expect(parent.children[3].id).toBe(6);
  expect(parent.sizes).toEqual([0.2, 0.3, null, 0.5]);
  expectUniqueNodeIds(center);
});

test("a missing target group leaves the original layout object and contents unchanged", () => {
  const { win, layout, beforeJson } = prepare(split(1, "horizontal", [
    group(2, ["tab:stay", "tab:mover"], 0),
  ], [null]));

  moveTabToSplit("mover", "main", 999, "right");

  expect(win.layout()).toBe(layout);
  expect(JSON.stringify(layout)).toBe(beforeJson);
  expect((layout.center as ReadNode).children[0].panels).toEqual(["tab:stay", "tab:mover"]);
});
