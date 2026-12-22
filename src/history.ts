// browsing history: one entry per committed navigation, kept under its own
// storage key so the v4 session blob stays untouched. entries are newest
// first, capped, and never leave the device.
import { signal } from "nsh";
import { isIncognitoTab, newId, tabs } from "./state";
import { debouncedStorageWriter, readStorageJson } from "./storagelogs";
import { clearInteractionStates } from "./interactionstates";

export interface HistoryEntry {
  id: string;
  url: string;
  title: string;
  visitedAt: number;
  spaceId: string;
  // the tab that produced the visit; ids are not stable across restarts,
  // it only serves the same-tab dedupe below
  tabId: string;
}

export const history = signal<HistoryEntry[]>([]);

const HISTORY_KEY = "mybro-history-v1";
const HISTORY_CAP = 2000;

const scheduleHistorySave = debouncedStorageWriter(HISTORY_KEY, () => JSON.stringify(history()));

function recordable(url: string): boolean {
  return !!url && !url.startsWith("about:");
}

function recordableForTab(tabId: string, url: string): boolean {
  return recordable(url) && !isIncognitoTab(tabs()[tabId]);
}

function titleRecordableForTab(tabId: string, title: string): boolean {
  return !!title && !isIncognitoTab(tabs()[tabId]);
}

// a committed navigation (or a tab created straight onto a url). the same tab
// reporting its current url again — title settle, reload, a redirect back —
// refreshes the entry's title instead of stacking duplicates
export function recordVisit(tabId: string, url: string, title: string, spaceId: string, visitedAt: number = Date.now()) {
  if (!recordableForTab(tabId, url)) return;
  const cur = history();
  const last = cur.find((e) => e.tabId === tabId);
  if (last && last.url === url) {
    if (spaceId !== last.spaceId || (title && title !== last.title)) {
      history.set(cur.map((e) => (e.id === last.id ? { ...e, title: title || e.title, spaceId } : e)));
      scheduleHistorySave();
    }
    return;
  }
  history.set([{ id: newId(), url, title, visitedAt, spaceId, tabId }, ...cur].slice(0, HISTORY_CAP));
  scheduleHistorySave();
}

// a late title report for the tab's current page fills in the matching entry
export function updateVisitTitle(tabId: string, url: string, title: string) {
  if (!titleRecordableForTab(tabId, title)) return;
  const cur = history();
  const e = cur.find((x) => x.tabId === tabId);
  if (!e || e.url !== url || e.title === title) return;
  history.set(cur.map((x) => (x.id === e.id ? { ...x, title } : x)));
  scheduleHistorySave();
}

// Deleting rows affects only the visit log, never the tabs themselves.
export function deleteHistoryEntry(id: string) {
  const cur = history();
  if (!cur.some((e) => e.id === id)) return false;
  history.set(cur.filter((e) => e.id !== id));
  scheduleHistorySave();
  return true;
}

export function clearHistory() {
  // Retained wake/reopen interaction states are browsing-history-derived
  // state too, so the action clears them even when the visible visit log is
  // already empty. Live webviews' own WebKit back-forward lists are not
  // affected.
  clearInteractionStates();
  if (!history().length) return;
  history.set([]);
  scheduleHistorySave();
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" ? value : fallback;
}

function sanitizeEntry(item: unknown): HistoryEntry | null {
  const e = item as Partial<HistoryEntry> | null;
  if (!e || typeof e.url !== "string" || !recordable(e.url)) return null;
  return {
    id: typeof e.id === "string" && e.id ? e.id : newId(),
    url: e.url,
    title: stringOr(e.title, ""),
    visitedAt: numberOr(e.visitedAt, 0),
    spaceId: stringOr(e.spaceId, ""),
    tabId: stringOr(e.tabId, ""),
  };
}

function sanitizeList(raw: unknown): HistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: HistoryEntry[] = [];
  for (const item of raw) {
    if (out.length >= HISTORY_CAP) break;
    const entry = sanitizeEntry(item);
    if (entry) out.push(entry);
  }
  return out;
}

export async function loadHistory() {
  const stored = await readStorageJson(HISTORY_KEY);
  if (stored) history.set(sanitizeList(stored));
}
