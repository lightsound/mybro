import type { TabEntity } from "./state";

// the one shared favicon computation: a stored favicon URL wins, otherwise
// the origin's conventional /favicon.ico guess. Rendering differs per
// surface (tile vs row vs drag ghost) and stays in the components; the
// host-initial fallbacks likewise diverge deliberately per surface.
export function faviconSrcFor(tab: Pick<TabEntity, "favicon" | "url"> | null | undefined): string {
  const x = tab;
  if (!x) return "";
  if (x.favicon) return x.favicon;
  try { return new URL(x.url).origin + "/favicon.ico"; } catch { return ""; }
}
