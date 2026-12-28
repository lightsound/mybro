// Compact row formatting shared by the management panels.

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

// Compact relative time for dense rows: minutes/hours/days while recent,
// then a short absolute date. Invalid or missing times render as nothing
// rather than a misleading epoch.
export function compactTimestamp(at: number | undefined): string {
  if (typeof at !== "number" || !isFinite(at) || at <= 0) return "";
  const delta = Math.max(0, Date.now() - at);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (delta < minute) return "now";
  if (delta < hour) return `${Math.floor(delta / minute)}m`;
  if (delta < day) return `${Math.floor(delta / hour)}h`;
  if (delta < 7 * day) return `${Math.floor(delta / day)}d`;
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
