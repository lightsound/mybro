// mybro core state: the entity types, the root signals everything reads,
// and the id allocators. this module is a leaf — it imports nothing from the
// app — so operations and persistence can both depend on it without cycles.
import { signal } from "nsh";
import { Tree } from "./tree";
import type { DockAreaLayout } from "nsh/base";

export type TabKind = "normal" | "pinned" | "favorite";

export function isIncognitoTab(tab: Pick<TabEntity, "incognito"> | null | undefined): boolean {
  return tab?.incognito === true;
}

export interface TabEntity {
  id: string;
  url: string; // "" = fresh, never navigated
  title: string;
  kind: TabKind;
  spaceId: string;
  sleeping: boolean;
  scrollY: number;
  lastActiveAt: number;
  // stable position in the vertical list: never changes on activation, only on explicit reorder
  order: number;
  // the page's icon URL, reported by the injected script; "" when unknown
  favicon: string;
  // page-local css zoom, absent on pre-zoom saves; 1 is the default
  zoom?: number;
  // private browsing is birth-only and never changes for a tab; absent on pre-incognito saves
  incognito?: boolean;
}

export interface Space {
  id: string;
  name: string;
  icon: string;
}

// session-only main-frame load failure replacing a tab's content with the
// generated error page; deliberately outside TabEntity so persistence never
// resurrects it as normal page state. The nonce is a single-use capability
// embedded only in that generated page; it is never part of persisted state.
export interface TabLoadError {
  url: string;
  message: string;
  domain: string;
  nsError: number;
  provisional: boolean;
  nonce: string | null;
}

// 128 bits of randomness, lowercase hex. The nonce is a bearer capability for
// exactly one error-page action, so predictable ids or Math.random are not
// acceptable here.
export function newTabLoadErrorNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

export const tabs = signal<Record<string, TabEntity>>({});
export const tabOwners = signal<Record<string, string>>({});
export const tabLoadErrors = signal<Record<string, TabLoadError>>({});
export const spaces = signal<Space[]>([]);
export const booted = signal(false);

export const panelKey = (tabId: string) => `tab:${tabId}`;
export const tabIdOf = (key: string) => (key.startsWith("tab:") ? key.slice(4) : null);

export function sleepingTabIdsOf(entities: Readonly<Record<string, Pick<TabEntity, "id" | "sleeping">>>): Set<string> {
  return new Set(Object.values(entities).filter((tab) => tab.sleeping).map((tab) => tab.id));
}

let seq = 1;
export const newId = () => `${Date.now().toString(36)}-${seq++}`;

let orderSeq = 1;
export const newOrder = () => orderSeq++;
export function seedOrderSeq() {
  for (const t of Object.values(tabs())) if ((t.order ?? 0) >= orderSeq) orderSeq = t.order + 1;
}

// dock node ids: the area keeps ids it is given and only assigns missing ones internally,
// but those assignments never reach the controlled layout the app holds — so ids are allocated here.
let nodeSeq = 1;
export const newNodeId = () => nodeSeq++;

// give every node without an id a fresh one, and move the allocator past the tree's maximum.
export function ensureNodeIds(l: DockAreaLayout) {
  let max = 0;
  const scan = (node: Tree | null | undefined) => {
    if (!node) return;
    if (typeof node.id === "number") max = Math.max(max, node.id);
    if (node.type === "split") for (const c of node.children ?? []) scan(c);
  };
  scan(l.center);
  for (const edge of ["left", "right", "bottom"] as const) scan(l[edge]?.layout);
  if (max >= nodeSeq) nodeSeq = max + 1;
  const fill = (node: Tree | null | undefined) => {
    if (!node) return;
    if (typeof node.id !== "number") node.id = newNodeId();
    if (node.type === "split") for (const c of node.children ?? []) fill(c);
  };
  fill(l.center);
  for (const edge of ["left", "right", "bottom"] as const) fill(l[edge]?.layout);
}

export const TOOL_PANELS = new Set(["tabs", "favorites", "extensions", "history", "downloads"]);

// a browser tab is visible in a space if it belongs to that space or is a favorite (and awake)
export function panelVisibleInSpace(key: string, spaceId: string): boolean {
  const tid = tabIdOf(key);
  if (!tid) return true; // tool panels always visible
  const t = tabs()[tid];
  if (!t) return false;
  if (t.sleeping) return false;
  if (t.kind === "favorite") return true;
  return t.spaceId === spaceId;
}

function panelsOptionsWithVisibility(visible: (key: string) => boolean) {
  const out: { id: string; closable: boolean; zoomable: boolean; visible: boolean }[] = [];
  for (const t of Object.values(tabs())) {
    const key = panelKey(t.id);
    out.push({
      id: key,
      // browser panels are never user-closable at the raw dock level: every
      // close must flow through the closeflow arbitration in closeflow.ts.
      // the dock's onPanelRemove path stays as a programmatic-removal safety net.
      closable: false,
      zoomable: true,
      visible: visible(key),
    });
  }
  return out;
}

export function panelsOptionsForSpace(spaceId: string) {
  return panelsOptionsWithVisibility((key) => panelVisibleInSpace(key, spaceId));
}

// awake browser keys of a space (incl. favorites logic handled by caller)
export function awakeKeysOfSpace(spaceId: string): Set<string> {
  const s = new Set<string>();
  for (const t of Object.values(tabs())) {
    if (t.sleeping) continue;
    if (t.kind === "favorite" || t.spaceId === spaceId) s.add(panelKey(t.id));
  }
  return s;
}

// recently closed tabs, newest last; persisted under its own storage key,
// capped at 25 by the operations that push to it
export interface ClosedTab {
  url: string;
  title: string;
  favicon: string;
  order: number;
  spaceId: string;
  // session-only native registry correlation id, never persisted: the state
  // itself stays in Rust memory and is not represented here
  interactionStateKey?: string;
}
export const CLOSED_TAB_CAP = 25;
export const closedStack = signal<ClosedTab[]>([]);

// tab activation order across the app, most recent first. closeTab focuses
// the newest entry still usable in the active space, not the layout neighbour
export const tabMru = signal<string[]>([]);
const MRU_CAP = 100;

export function touchTabMru(tabId: string) {
  tabMru.set([tabId, ...tabMru().filter((x) => x !== tabId)].slice(0, MRU_CAP));
}

export function forgetTabMru(tabId: string) {
  const cur = tabMru();
  if (cur.includes(tabId)) tabMru.set(cur.filter((x) => x !== tabId));
}

// the most recently activated tab that can take focus in `spaceId`: it must
// still exist and belong to the space — favorites are global, everything else
// is per-space. sleeping tabs qualify; activateTab wakes them.
export function mruFocusCandidate(spaceId: string, excludeId?: string, eligible?: (id: string) => boolean): string | null {
  for (const id of tabMru()) {
    if (id === excludeId) continue;
    const t = tabs()[id];
    if (!t) continue;
    if (t.kind !== "favorite" && t.spaceId !== spaceId) continue;
    if (eligible && !eligible(id)) continue;
    return id;
  }
  return null;
}
