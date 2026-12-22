// download bookkeeping and records. Runtime `started` rows drive auto-sleep;
// terminal rows are a bounded user-facing log. Only terminal records from
// normal tabs are persisted: records produced by incognito tabs are kept for
// the session so the user can act on the file, then disappear on restart.
import { signal } from "nsh";
import { showHostNotification } from "./hostnotifications";
import type { WebViewDownload } from "nsh";
import { isIncognitoTab, tabs } from "./state";
import { debouncedStorageWriter, readStorageJson } from "./storagelogs";

export type PdfSavedEvent = {
  id: string;
  url?: string;
  title?: string;
  filename: string;
  path?: string;
  bytes?: number;
};

export type PdfSaveFailedEvent = {
  id: string;
  url?: string;
  title?: string;
  filename: string;
  message?: string;
};

export type DownloadRecordKind = "download" | "pdf";

export interface DownloadRecord {
  id: string;
  kind: DownloadRecordKind;
  url: string;
  filename: string;
  path: string;
  state: WebViewDownload["state"];
  bytes?: number;
  message?: string;
  startedAt: number;
  finishedAt?: number;
  // Runtime ownership for cancellation; never persisted because tab ids are
  // not stable across restarts.
  tabId: string;
  // Session-only privacy marker; persisted records are always non-incognito.
  incognito: boolean;
}

// download id -> owning tab id, for downloads still running
const running = new Map<string, string>();
export const downloadingTabs = signal<ReadonlySet<string>>(new Set());
export const downloadRecords = signal<DownloadRecord[]>([]);

const DOWNLOADS_KEY = "mybro-downloads-v1";
const DOWNLOAD_RECORD_CAP = 500;

const scheduleDownloadSave = debouncedStorageWriter(DOWNLOADS_KEY, () =>
  JSON.stringify(downloadRecordsForPersistence(downloadRecords()))
);

// The restart-safe projection of the record list. Active transfers cannot
// survive their owning webview, and incognito records are deliberately
// session-only even though the files themselves remain user-visible on disk.
export function downloadRecordsForPersistence(records: DownloadRecord[]): DownloadRecord[] {
  return records
    .filter((r) => r.state !== "started" && !r.incognito)
    .slice(0, DOWNLOAD_RECORD_CAP)
    .map((r) => ({ ...r, tabId: "", incognito: false }));
}

function syncDownloading() {
  const s = new Set<string>();
  for (const tabId of running.values()) s.add(tabId);
  downloadingTabs.set(s);
}

function timeOf(record: DownloadRecord): number {
  return record.finishedAt ?? record.startedAt;
}

function sortRecords(records: DownloadRecord[]): DownloadRecord[] {
  return [...records]
    .sort((a, b) => {
      const active = Number(b.state === "started") - Number(a.state === "started");
      if (active) return active;
      return timeOf(b) - timeOf(a);
    })
    .slice(0, DOWNLOAD_RECORD_CAP);
}

function setRecords(records: DownloadRecord[]) {
  downloadRecords.set(sortRecords(records));
  scheduleDownloadSave();
}

function upsertRecord(next: DownloadRecord) {
  const cur = downloadRecords();
  const index = cur.findIndex((r) => r.id === next.id);
  if (index === -1) setRecords([next, ...cur]);
  else setRecords(cur.map((r) => (r.id === next.id ? next : r)));
}

function terminalRecord(existing: DownloadRecord | undefined, tabId: string, e: WebViewDownload, now: number): DownloadRecord {
  const base: DownloadRecord = existing ?? {
    id: e.id,
    kind: "download",
    url: "",
    filename: "file",
    path: "",
    state: e.state,
    startedAt: now,
    finishedAt: now,
    tabId,
    incognito: isIncognitoTab(tabs()[tabId]),
  };
  return {
    ...base,
    url: e.url || base.url,
    filename: e.filename || base.filename,
    path: e.path || base.path,
    state: e.state,
    bytes: e.bytes ?? base.bytes,
    message: e.message,
    finishedAt: now,
  };
}

function startedRecord(tabId: string, e: WebViewDownload, now: number): DownloadRecord {
  return {
    id: e.id,
    kind: "download",
    url: e.url,
    filename: e.filename || "file",
    path: e.path,
    state: "started",
    bytes: e.bytes,
    startedAt: now,
    tabId,
    incognito: isIncognitoTab(tabs()[tabId]),
  };
}

function recordDownloadEvent(tabId: string, e: WebViewDownload, now: number = Date.now()) {
  const existing = downloadRecords().find((r) => r.id === e.id);
  upsertRecord(e.state === "started" ? startedRecord(tabId, e, now) : terminalRecord(existing, tabId, e, now));
}

// the panel's webview went away: native teardown cancels any transfer it had
// in flight. Reflect that cancellation in the session record without waiting
// for delegate events the teardown path intentionally suppresses.
function cancelRunningRecord(id: string, now: number) {
  const existing = downloadRecords().find((r) => r.id === id);
  if (existing?.state === "started") {
    upsertRecord({ ...existing, state: "cancelled", finishedAt: now });
  }
}

export function clearTabDownloads(tabId: string) {
  let changed = false;
  const now = Date.now();
  for (const [id, owner] of running) {
    if (owner !== tabId) continue;
    cancelRunningRecord(id, now);
    running.delete(id);
    changed = true;
  }
  if (changed) syncDownloading();
}

export function formatBytes(bytes?: number): string {
  if (typeof bytes !== "number" || !isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

function formatSize(bytes?: number): string {
  const size = formatBytes(bytes);
  return size ? ` (${size})` : "";
}

function notify(notificationId: string, title: string, body: string) {
  void showHostNotification(notificationId, title, body, true);
}

export function pdfSavedNotification(e: PdfSavedEvent) {
  return {
    title: "PDF saved",
    body: `${e.filename || "page.pdf"}${formatSize(e.bytes)}`,
  };
}

export function pdfSaveFailedNotification(e: PdfSaveFailedEvent) {
  const why = e.message ? ` — ${e.message}` : "";
  return {
    title: "PDF save failed",
    body: `${e.filename || "page.pdf"}${why}`,
  };
}

function notifyPdf(id: string, text: { title: string; body: string }) {
  notify(`pdf:${id}`, text.title, text.body);
}

function pdfBaseRecord(e: PdfSavedEvent | PdfSaveFailedEvent, state: "finished" | "failed", tabId?: string): DownloadRecord {
  const now = Date.now();
  const owner = tabId ?? "";
  return {
    id: e.id,
    kind: "pdf",
    url: e.url ?? "",
    filename: e.filename || "page.pdf",
    path: "",
    state,
    startedAt: now,
    finishedAt: now,
    tabId: owner,
    incognito: owner ? isIncognitoTab(tabs()[owner]) : false,
  };
}

function pdfSavedRecord(e: PdfSavedEvent, tabId?: string): DownloadRecord {
  return { ...pdfBaseRecord(e, "finished", tabId), path: e.path ?? "", bytes: e.bytes };
}

function pdfSaveFailedRecord(e: PdfSaveFailedEvent, tabId?: string): DownloadRecord {
  return { ...pdfBaseRecord(e, "failed", tabId), message: e.message };
}

// PDF capture is atomic rather than an in-progress download: report its terminal
// event without ever putting the tab in downloadingTabs.
export function handlePdfSaved(e: PdfSavedEvent, tabId?: string) {
  upsertRecord(pdfSavedRecord(e, tabId));
  notifyPdf(e.id, pdfSavedNotification(e));
}

export function handlePdfSaveFailed(e: PdfSaveFailedEvent, tabId?: string) {
  upsertRecord(pdfSaveFailedRecord(e, tabId));
  notifyPdf(e.id, pdfSaveFailedNotification(e));
}

// one onDownload event from a tab's webview: keeps the running set exact,
// updates the user-facing record, and raises the desktop notification when
// the download lands or fails
function updateRunningSet(tabId: string, e: WebViewDownload) {
  if (e.state === "started") {
    if (!running.has(e.id)) {
      running.set(e.id, tabId);
      syncDownloading();
    }
    return;
  }
  if (running.delete(e.id)) syncDownloading();
}

function notifyDownloadTerminal(e: WebViewDownload) {
  if (e.state === "finished") {
    notify(`download:${e.id}`, "Download complete", `${e.filename || "file"}${formatSize(e.bytes)}`);
  } else if (e.state === "failed") {
    const why = e.message ? ` — ${e.message}` : "";
    notify(`download:${e.id}`, "Download failed", `${e.filename || "file"}${why}`);
  }
}

export function handleTabDownload(tabId: string, e: WebViewDownload) {
  recordDownloadEvent(tabId, e);
  updateRunningSet(tabId, e);
  notifyDownloadTerminal(e);
}

// Record management never touches files on disk: these operations remove only
// mybro's metadata rows.
export function removeDownloadRecord(id: string) {
  const cur = downloadRecords();
  const record = cur.find((r) => r.id === id);
  if (!record || record.state === "started") return false;
  setRecords(cur.filter((r) => r.id !== id));
  return true;
}

export function clearFinishedDownloadRecords() {
  setRecords(downloadRecords().filter((r) => r.state === "started"));
}

function stringsOf(r: Record<string, unknown>, keys: string[]): string[] | null {
  const values: string[] = [];
  for (const key of keys) {
    const value = r[key];
    if (typeof value !== "string") return null;
    values.push(value);
  }
  return values;
}

function terminalStateOf(value: unknown): "finished" | "failed" | "cancelled" | null {
  return value === "finished" || value === "failed" || value === "cancelled" ? value : null;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && isFinite(value) ? value : undefined;
}

function validByteCount(value: unknown): number | undefined {
  const bytes = finiteNumber(value);
  return bytes !== undefined && bytes >= 0 ? bytes : undefined;
}

// The identity half of a persisted record: the four strings and the terminal
// state without which nothing else is meaningful. Incognito rows never
// belong in the persisted log at all.
function recordCoreOf(r: Record<string, unknown>): { id: string; url: string; filename: string; path: string; state: "finished" | "failed" | "cancelled" } | null {
  const strings = stringsOf(r, ["id", "url", "filename", "path"]);
  const state = terminalStateOf(r.state);
  if (!strings || !strings[0] || !state || r.incognito === true) return null;
  const [id, url, filename, path] = strings;
  return { id, url, filename, path, state };
}

function sanitizeRecord(raw: unknown): DownloadRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const core = recordCoreOf(r);
  if (!core) return null;
  return {
    id: core.id,
    kind: r.kind === "pdf" ? "pdf" : "download",
    url: core.url,
    filename: core.filename,
    path: core.path,
    state: core.state,
    bytes: validByteCount(r.bytes),
    message: typeof r.message === "string" ? r.message : undefined,
    startedAt: finiteNumber(r.startedAt) ?? 0,
    finishedAt: finiteNumber(r.finishedAt),
    tabId: "",
    incognito: false,
  };
}

export function sanitizeDownloadRecords(raw: unknown): DownloadRecord[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: DownloadRecord[] = [];
  for (const item of raw) {
    const record = sanitizeRecord(item);
    if (!record || seen.has(record.id)) continue;
    seen.add(record.id);
    out.push(record);
  }
  return sortRecords(out);
}

export async function loadDownloadRecords() {
  const stored = await readStorageJson(DOWNLOADS_KEY);
  if (stored) downloadRecords.set(sanitizeDownloadRecords(stored));
}
