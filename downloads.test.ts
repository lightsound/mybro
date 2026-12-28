import { test, expect, open } from "nsh/test";
import type { WebViewDownload } from "nsh";
import {
  handleTabDownload,
  clearTabDownloads,
  downloadingTabs,
  handlePdfSaved,
  handlePdfSaveFailed,
  pdfSavedNotification,
  pdfSaveFailedNotification,
  downloadRecords,
  downloadRecordsForPersistence,
  sanitizeDownloadRecords,
  removeDownloadRecord,
  clearFinishedDownloadRecords,
} from "./src/downloads";
import { tabs, type TabEntity } from "./src/state";

const dl = (id: string, state: WebViewDownload["state"], extra: Partial<WebViewDownload> = {}): WebViewDownload => ({
  state, id, url: "https://example.com/f.bin", filename: "f.bin", path: "/x/f.bin",
  source: "transfer", ...extra,
});

function resetDownloadState() {
  downloadingTabs.set(new Set());
  downloadRecords.set([]);
  tabs.set({});
}

test("in-flight downloads mark their tab until every one ends", () => {
  resetDownloadState();
  handleTabDownload("t1", dl("d1", "started"));
  handleTabDownload("t1", dl("d2", "started"));
  handleTabDownload("t2", dl("d3", "started"));
  expect([...downloadingTabs()].sort()).toEqual(["t1", "t2"]);
  handleTabDownload("t1", dl("d1", "finished", { bytes: 10 }));
  expect(downloadingTabs().has("t1")).toBe(true); // d2 still runs
  handleTabDownload("t1", dl("d2", "cancelled"));
  expect(downloadingTabs().has("t1")).toBe(false);
  expect(downloadingTabs().has("t2")).toBe(true);
  handleTabDownload("t2", dl("d3", "failed", { message: "boom" }));
  expect(downloadingTabs().size).toBe(0);
});

test("clearTabDownloads drops a gone panel's downloads", () => {
  resetDownloadState();
  handleTabDownload("t1", dl("d1", "started"));
  handleTabDownload("t2", dl("d2", "started"));
  clearTabDownloads("t1");
  expect([...downloadingTabs()]).toEqual(["t2"]);
  // a late terminal event for the cleared download changes nothing
  handleTabDownload("t1", dl("d1", "finished"));
  expect([...downloadingTabs()]).toEqual(["t2"]);
  handleTabDownload("t2", dl("d2", "finished"));
  expect(downloadingTabs().size).toBe(0);
});

test("a terminal event without a started does not mark a tab", () => {
  resetDownloadState();
  handleTabDownload("t9", dl("d9", "finished"));
  expect(downloadingTabs().size).toBe(0);
});

test("PDF save notifications are terminal events, not in-flight downloads", () => {
  downloadingTabs.set(new Set());
  expect(pdfSavedNotification({ id: "p1", filename: "Example.pdf", bytes: 2048 })).toEqual({
    title: "PDF saved",
    body: "Example.pdf (2.0 KB)",
  });
  expect(pdfSaveFailedNotification({ id: "p2", filename: "Example.pdf", message: "no data" })).toEqual({
    title: "PDF save failed",
    body: "Example.pdf — no data",
  });
  handlePdfSaved({ id: "p1", filename: "Example.pdf", bytes: 2048 });
  handlePdfSaveFailed({ id: "p2", filename: "Example.pdf", message: "no data" });
  expect(downloadingTabs().size).toBe(0);
});

test("download events become one active-then-terminal record", () => {
  resetDownloadState();
  handleTabDownload("t1", dl("d1", "started"));
  expect(downloadRecords().length).toBe(1);
  expect(downloadRecords()[0]).toMatchObject({
    id: "d1",
    kind: "download",
    state: "started",
    filename: "f.bin",
    path: "/x/f.bin",
    tabId: "t1",
    incognito: false,
  });
  handleTabDownload("t1", dl("d1", "finished", { bytes: 24 }));
  expect(downloadRecords().length).toBe(1);
  expect(downloadRecords()[0].state).toBe("finished");
  expect(downloadRecords()[0].bytes).toBe(24);
  expect(typeof downloadRecords()[0].finishedAt).toBe("number");
});

test("active records sort before terminal records and the log is capped", () => {
  resetDownloadState();
  handleTabDownload("t1", dl("old", "finished"));
  handleTabDownload("t1", dl("active", "started"));
  expect(downloadRecords()[0].id).toBe("active");
  handleTabDownload("t1", dl("active", "cancelled"));
  for (let i = 0; i < 505; i++) handleTabDownload("t9", dl("cap" + i, "finished"));
  expect(downloadRecords().length).toBe(500);
  expect(downloadRecords()[0].id).toBe("cap504");
});

test("persistence keeps only terminal non-incognito records without runtime owner ids", () => {
  resetDownloadState();
  tabs.set({
    pub: { id: "pub" } as TabEntity,
    priv: { id: "priv", incognito: true } as TabEntity,
  });
  handleTabDownload("pub", dl("pub-d", "started"));
  handleTabDownload("pub", dl("pub-d", "finished"));
  handleTabDownload("priv", dl("priv-d", "started"));
  handleTabDownload("priv", dl("priv-d", "finished"));
  expect(downloadRecords().find((r) => r.id === "priv-d")?.incognito).toBe(true);
  const persisted = downloadRecordsForPersistence(downloadRecords());
  expect(persisted.map((r) => r.id).sort()).toEqual(["pub-d"]);
  expect(persisted[0].tabId).toBe("");
  expect(persisted[0].incognito).toBe(false);
});

test("sanitizeDownloadRecords drops malformed, active, incognito and duplicate rows", () => {
  resetDownloadState();
  const valid = {
    id: "d1", kind: "download", url: "https://example.com/f.bin", filename: "f.bin", path: "/x/f.bin",
    state: "finished", bytes: 10, startedAt: 10, finishedAt: 20, tabId: "stale", incognito: false,
  };
  const rows = sanitizeDownloadRecords([
    valid,
    { ...valid, id: "d1" },
    { ...valid, id: "d2", incognito: true },
    { ...valid, id: "d3", state: "started" },
    { ...valid, id: "d4", path: 3 },
    null,
  ]);
  expect(rows.length).toBe(1);
  expect(rows[0]).toMatchObject({ id: "d1", state: "finished", tabId: "", incognito: false });
});

test("record removal never touches active rows and clear keeps only active rows", () => {
  resetDownloadState();
  handleTabDownload("t1", dl("done", "finished"));
  handleTabDownload("t1", dl("active", "started"));
  expect(removeDownloadRecord("active")).toBe(false);
  expect(removeDownloadRecord("done")).toBe(true);
  expect(downloadRecords().map((r) => r.id)).toEqual(["active"]);
  handleTabDownload("t1", dl("failed", "failed"));
  clearFinishedDownloadRecords();
  expect(downloadRecords().map((r) => r.id)).toEqual(["active"]);
  handleTabDownload("t1", dl("active", "cancelled"));
});

test("PDF saves are terminal records with their own kind", () => {
  resetDownloadState();
  handlePdfSaved({ id: "pdf1", url: "https://example.com/page", filename: "Page.pdf", path: "/x/Page.pdf", bytes: 100 }, "t1");
  handlePdfSaveFailed({ id: "pdf2", url: "https://example.com/bad", filename: "Bad.pdf", message: "no data" }, "t1");
  const saved = downloadRecords().find((r) => r.id === "pdf1");
  const failed = downloadRecords().find((r) => r.id === "pdf2");
  expect(saved).toMatchObject({ kind: "pdf", state: "finished", path: "/x/Page.pdf", bytes: 100 });
  expect(failed).toMatchObject({ kind: "pdf", state: "failed", path: "", message: "no data" });
});

function requiredProbeRow(rows: Record<string, unknown>[], label: string): Record<string, unknown> {
  const row = rows.find((entry) => entry.label === label);
  if (!row) throw new Error(`missing file-action probe row ${label}`);
  return row;
}

function expectFileActionRejections(rows: Record<string, unknown>[], action: "open" | "reveal", outsidePath: string) {
  const relative = requiredProbeRow(rows, `${action}-relative`);
  expect(relative).toMatchObject({ outcome: "rejected", name: "TypeError", code: null, permission: null, resource: null });
  expect(relative.message).toContain("not an absolute path");

  const outside = requiredProbeRow(rows, `${action}-outside`);
  expect(outside).toMatchObject({
    outcome: "rejected",
    name: "Error",
    code: "ERR_ACCESS_DENIED",
    permission: "fs",
    resource: outsidePath,
  });
  expect(outside.message).toContain("capabilities.fs.read");
}

test("desktop file actions reject relative and out-of-grant paths", async () => {
  const outsidePath = "/definitely/outside/mybro-downloads-capability/file.txt";
  const app = await open("./downloads-file-actions.harness.tsx", { platform: "macos" });
  await app.waitUntil(() => app.texts().join("\n").split("\n").filter(Boolean).length === 5);
  const rows = app.texts().join("\n").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);

  expectFileActionRejections(rows, "open", outsidePath);
  expectFileActionRejections(rows, "reveal", outsidePath);
});

test("download rows surface open and reveal failures from the platform file actions", async () => {
  const calls: string[] = [];
  const app = await open("./downloads-panel-file-actions.harness.tsx", {
    platform: "macos",
    modules: {
      "nsh/desktop": {
        openPath: (path: string) => {
          calls.push(`open:${path}`);
          throw new Error("probe open failure");
        },
        revealPath: (path: string) => {
          calls.push(`reveal:${path}`);
          throw new Error("probe reveal failure");
        },
      },
    },
  });
  await app.waitFor("id:downloads-panel");

  await app.press("label:Open file-one.txt");
  await app.waitUntil(() => app.shows("text:probe open failure"));
  expect(app.texts()).toContain("probe open failure");
  expect(app.shows("text:file-one.txt")).toBe(true);

  await app.rightClick("id:download-row-d1");
  await app.chooseMenuItem("Reveal in Finder");
  await app.waitUntil(() => app.shows("text:probe reveal failure"));
  expect(app.texts()).toContain("probe reveal failure");
  expect(app.shows("text:probe open failure")).toBe(false);
  expect(calls).toEqual([
    "open:/probe-downloads/file-one.txt",
    "reveal:/probe-downloads/file-one.txt",
  ]);
});
