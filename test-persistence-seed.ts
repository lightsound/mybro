// shared mechanical one-window fixture conversion for integration tests. the
// compact input keeps v4's top-level activeSpaceId/layout shape, but arrangements
// are canonical per-window data. this is deliberately independent of the
// production migrator: behavior tests seed canonical one-window v5 storage rather
// than bootstrapping through the code persistence migration tests are meant to cover.
import { SAVE_KEY_V5 } from "./src/persist";
import { browserPanelKeysInLayout } from "./src/windows";
import type { DockAreaLayout } from "nsh/base";

// A dock node and a layout as a test reads them back once it knows their
// shape: every field of either kind of node, so the test can walk to what it
// asserts.
export type ReadNode = {
  type: string;
  id: number;
  axis: string;
  panels: string[];
  activeIndex: number;
  children: ReadNode[];
  sizes: (number | null)[];
};
export type ReadLayout = { center: ReadNode; left: { layout: ReadNode } };

// The compact one-window shape tests write. Its parts are as loose as what a
// test may seed: the app's own normalization is what reads them.
export type OneWindowSeed = {
  tabs?: Record<string, { sleeping?: unknown; incognito?: unknown }>;
  spaces?: { id: unknown; name: unknown; icon: unknown }[];
  activeSpaceId?: unknown;
  layout?: object | null;
  arrangementsBySpace?: unknown;
  searchEngine?: unknown;
  contentBlocking?: unknown;
};

function seedOwners(seed: OneWindowSeed): Record<string, string> {
  const tabOwners: Record<string, string> = {};
  for (const key of new Set(browserPanelKeysInLayout(seed.layout as DockAreaLayout))) {
    const tabId = key.slice(4);
    const entity = seed.tabs?.[tabId];
    if (entity && !entity.sleeping && !entity.incognito) tabOwners[tabId] = "main";
  }
  return tabOwners;
}

function v5SeedFromOneWindowShape(seed: OneWindowSeed) {
  const arrangementsBySpace = seed.arrangementsBySpace ?? {};
  const tabOwners = seedOwners(seed);
  return {
    tabs: seed.tabs ?? {},
    spaces: (seed.spaces ?? []).map((space) => ({ id: space.id, name: space.name, icon: space.icon })),
    windows: [{
      id: "main",
      activeSpaceId: seed.activeSpaceId,
      layout: seed.layout ?? null,
      arrangementsBySpace,
    }],
    tabOwners,
    ...(seed.searchEngine !== undefined ? { searchEngine: seed.searchEngine } : {}),
    ...(seed.contentBlocking !== undefined ? { contentBlocking: seed.contentBlocking } : {}),
  };
}

export function v5StorageOf(oneWindowSeed: OneWindowSeed) {
  return { [SAVE_KEY_V5]: JSON.stringify(v5SeedFromOneWindowShape(oneWindowSeed)) };
}
