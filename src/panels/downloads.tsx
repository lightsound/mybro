// The persistent Downloads tool panel: active transfers first, then the
// bounded terminal record. Record removal is metadata-only and never deletes
// the downloaded file.
import { signal, View, Text, List, Clipboard, type ContextMenuEvent } from "nsh";
import { Button } from "nsh/base";
import { Menu, openPath, revealPath, type MenuItem } from "nsh/desktop";
import {
  clearFinishedDownloadRecords,
  downloadRecords,
  formatBytes,
  removeDownloadRecord,
  type DownloadRecord,
} from "../downloads";
import { webRefs } from "./viewport";
import { compactTimestamp, hostOf } from "./rowformat";
import { confirmDestructiveAction, EmptyManagementList, filterManagementRows, ManagementSearchHeader } from "./management";
import type { BrowserWindowModel } from "../windows";

function stateLabel(record: DownloadRecord): string {
  if (record.state === "started") return "Downloading (progress unknown)";
  if (record.state === "finished") return "Finished";
  if (record.state === "failed") return "Failed";
  return "Cancelled";
}

function recordMeta(record: DownloadRecord): string {
  return [
    record.kind === "pdf" ? "PDF" : "",
    stateLabel(record),
    formatBytes(record.bytes),
    hostOf(record.url),
    compactTimestamp(record.finishedAt ?? record.startedAt),
    record.incognito ? "Private session only" : "",
  ].filter(Boolean).join(" · ");
}

async function confirmClearFinished() {
  await confirmDestructiveAction({
    title: "Clear Finished Records?",
    description: "This removes finished, failed and cancelled download records from mybro. Files on disk are not deleted.",
    confirmLabel: "Clear Records",
  }, clearFinishedDownloadRecords);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function DownloadRow(props: { record: DownloadRecord; reportError: (message: string) => void; clearError: () => void }) {
  const record = () => props.record;
  const active = () => record().state === "started";
  const hasFile = () => !!record().path && !active() && record().state === "finished";
  const runFileAction = async (action: "open" | "reveal") => {
    const current = record();
    try {
      props.clearError();
      if (action === "open") await openPath(current.path);
      else await revealPath(current.path);
    } catch (error) {
      props.reportError(errorText(error));
    }
  };
  const cancel = () => {
    props.clearError();
    const current = record();
    const web = webRefs.get(current.tabId);
    if (!web) {
      props.reportError("This download is no longer attached to a running tab.");
      return;
    }
    web.cancelDownload(current.id);
  };
  const openMenu = (e: ContextMenuEvent) => {
    const current = record();
    const isActive = active();
    const file = hasFile();
    const items: MenuItem[] = isActive
      ? [{ label: "Cancel Download", destructive: true, onSelect: cancel }]
      : [
          { label: "Open", disabled: !file, onSelect: () => void runFileAction("open") },
          { label: "Reveal in Finder", disabled: !current.path, onSelect: () => void runFileAction("reveal") },
        ];
    items.push(
      { label: "Copy URL", disabled: !current.url, onSelect: () => void Clipboard.writeText(current.url) },
      { label: "Copy Path", disabled: !current.path, onSelect: () => void Clipboard.writeText(current.path) },
    );
    if (!isActive) {
      items.push(
        { type: "separator" },
        {
          label: "Remove Record",
          destructive: true,
          onSelect: () => {
            if (!removeDownloadRecord(current.id)) props.reportError("Only inactive download records can be removed.");
          },
        },
        { label: "Clear Finished Records…", destructive: true, onSelect: () => void confirmClearFinished() },
      );
    }
    Menu.popup(items, e?.pagePosition);
  };
  return (
    <View onContextMenu={openMenu} testID={`download-row-${record().id}`}>
      <Button
        class="w-full flex-col items-start gap-0.5 px-2 py-1.5 rounded hover:bg-muted disabled:opacity-70"
        disabled={!hasFile()}
        onPress={() => void runFileAction("open")}
        accessibilityLabel={hasFile() ? `Open ${record().filename}` : record().filename}
      >
        <Text class="w-full text-sm text-foreground" style={{ numberOfLines: 1 }}>{record().filename || "file"}</Text>
        <Text class="w-full text-xs text-muted-foreground" style={{ numberOfLines: 1, fontVariant: ["tabular-nums"] }}>{recordMeta(record())}</Text>
        {!!record().path && (
          <Text class="w-full text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>{record().path}</Text>
        )}
        {!!record().message && (
          <Text class="w-full text-xs text-destructive" style={{ numberOfLines: 1 }}>{record().message}</Text>
        )}
      </Button>
    </View>
  );
}


export function DownloadsPanel(props: { window: BrowserWindowModel }) {
  const query = signal("");
  const fileActionError = signal("");
  const filtered = () => filterManagementRows(downloadRecords(), query(), (record) => [record.filename, record.url, hostOf(record.url), record.path]);
  return (
    <View class="flex-1 flex-col bg-background" testID="downloads-panel">
      <ManagementSearchHeader
        placeholder="Search downloads"
        query={query()}
        setQuery={(value) => query.set(value)}
        clearLabel="Clear Finished"
        clearDisabled={!downloadRecords().some((record) => record.state !== "started")}
        onClear={() => void confirmClearFinished()}
        error={fileActionError()}
      />
      <List
        class="flex-1"
        each={filtered()}
        keyExtractor={(record) => record.id}
        estimatedItemSize={68}
        contentClass="gap-0.5 px-1 py-1"
        empty={<EmptyManagementList window={props.window} query={query().trim()} emptyMessage="No downloads yet" noMatchMessage="No matching downloads" onClearQuery={() => query.set("")} />}
      >
        {(record) => (
          <DownloadRow record={record()} reportError={(message) => fileActionError.set(message)} clearError={() => fileActionError.set("")} />
        )}
      </List>
    </View>
  );
}
