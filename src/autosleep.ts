// pure auto-sleep selection: store.ts collects the live sets and this module
// decides which rows are due, so the exclusion rules are testable without NSH.
export interface AutoSleepRow {
  id: string;
  kind: string;
  sleeping: boolean;
  lastActiveAt: number;
  incognito?: boolean;
}

export function autoSleepExempt(
  id: string,
  activeIds: ReadonlySet<string>,
  downloadingIds: ReadonlySet<string>,
  mediaPlayingIds: ReadonlySet<string>,
  mediaCaptureIds: ReadonlySet<string>,
): boolean {
  return [activeIds, downloadingIds, mediaPlayingIds, mediaCaptureIds].some((ids) => ids.has(id));
}

function sleepableRow(t: AutoSleepRow): boolean {
  return !t.sleeping && t.kind === "normal" && !t.incognito;
}

export function autoSleepDueIds(
  rows: Iterable<AutoSleepRow>,
  activeIds: ReadonlySet<string>,
  downloadingIds: ReadonlySet<string>,
  mediaPlayingIds: ReadonlySet<string>,
  mediaCaptureIds: ReadonlySet<string>,
  now: number,
  thresholdMs: number,
): string[] {
  // a row that was never active has no idle time to measure
  const idleTooLong = (t: AutoSleepRow) => !!t.lastActiveAt && now - t.lastActiveAt > thresholdMs;
  return [...rows]
    .filter((t) => sleepableRow(t) && idleTooLong(t))
    .filter((t) => !autoSleepExempt(t.id, activeIds, downloadingIds, mediaPlayingIds, mediaCaptureIds))
    .map((t) => t.id);
}
