// The layout operations the store builds on. Each returns a changed copy and
// leaves the layout it was given alone.
import { test, expect } from "nsh/test";
import type { DockAreaLayout } from "nsh/base";
import { withPanelActivated, withPanelRemoved } from "./src/tree";
import { group, layoutWith } from "./test-fixtures";
import type { ReadLayout } from "./test-persistence-seed";

// each center group as its panels and the index of the one showing
const groupsOf = (l: DockAreaLayout) => (l as ReadLayout).center.children.map((g) => [g.panels, g.activeIndex]);

test("withPanelActivated points a group at a panel it holds, and changes nothing otherwise", () => {
  const before = layoutWith([group(2, ["tab:a", "tools"], 0), group(3, ["tab:b", "tab:c"], 0)]);
  const untouched = [[["tab:a", "tools"], 0], [["tab:b", "tab:c"], 0]];
  const cases: [number, string][] = [[2, "tools"], [3, "tab:c"], [3, "tab:a"], [9, "tab:a"]];
  expect(cases.map(([groupId, key]) => groupsOf(withPanelActivated(before, groupId, key)))).toEqual([
    [[["tab:a", "tools"], 1], [["tab:b", "tab:c"], 0]],
    [[["tab:a", "tools"], 0], [["tab:b", "tab:c"], 1]],
    untouched, // the panel sits in another group
    untouched, // there is no such group
  ]);
  expect(groupsOf(before)).toEqual(untouched);
});

test("withPanelRemoved takes a key out of the center and the docks, keeping each active index on a panel", () => {
  const before = layoutWith([group(2, ["tab:a", "tab:b"], 1), group(3, ["tab:b"], 0)]);
  before.left = { layout: group(5, ["tabs", "tab:b"], 1) };
  const after = withPanelRemoved(before, "tab:b");
  const leftOf = (l: DockAreaLayout) => [(l as ReadLayout).left.layout.panels, (l as ReadLayout).left.layout.activeIndex];
  expect([groupsOf(after), leftOf(after)]).toEqual([
    [[["tab:a"], 0], [[], 0]],
    [["tabs"], 0],
  ]);
  expect([groupsOf(before), leftOf(before)]).toEqual([
    [[["tab:a", "tab:b"], 1], [["tab:b"], 0]],
    [["tabs", "tab:b"], 1],
  ]);
});
