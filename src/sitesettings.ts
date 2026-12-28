// per-site memory: full-origin zoom levels and permission decisions. this
// module owns canonicalization, the versioned storage schema, sanitizing and
// pruning; browser operations decide when a tab is allowed to read or write it.
import { Storage, batch, signal } from "nsh";
import { clampPageZoom } from "./zoom";

export const SITE_SETTINGS_KEY = "mybro-site-settings-v1";
const SITE_CAP = 200;

export type SitePermissionDecision = "allow" | "deny";
export type SitePermissionKind =
  | "geolocation"
  | "notification"
  | "media:camera"
  | "media:microphone"
  | "media:camera-microphone";

export interface SiteEntry {
  // absent means the site's default zoom; a manual reset to 1 deletes the
  // field rather than storing a distinguishable explicit 1
  zoom?: number;
  permissions?: Partial<Record<SitePermissionKind, SitePermissionDecision>>;
  updatedAt: number;
}

export interface SiteSettingsData {
  version: 1;
  sites: Record<string, SiteEntry>;
}

export type SitePermissionSnapshot = Record<string, Partial<Record<SitePermissionKind, SitePermissionDecision>>>;

function isPlainRecord(raw: unknown): raw is Record<string, unknown> {
  return !!raw && typeof raw === "object" && !Array.isArray(raw);
}

const emptySettings = (): SiteSettingsData => ({ version: 1, sites: {} });

export const siteSettings = signal<SiteSettingsData>(emptySettings());
export const sitePermissionSnapshot = signal<SitePermissionSnapshot>({});

let loaded = false;
let saveTimer: number | null = null;

// Full origins are the boundary: scheme, normalized host and non-default port.
// Subdomains never share merely because they have the same registrable domain.
// Only http(s) origins are persistable; file:, about:, blocked schemes and
// malformed input have no site-memory key at all.
export function canonicalSiteKey(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw || raw.length > 2048) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!url.hostname) return null;
    return url.origin;
  } catch {
    return null;
  }
}

const PERMISSION_KINDS: readonly string[] = [
  "geolocation",
  "notification",
  "media:camera",
  "media:microphone",
  "media:camera-microphone",
];

function permissionKind(value: unknown): SitePermissionKind | null {
  return typeof value === "string" && PERMISSION_KINDS.includes(value)
    ? value as SitePermissionKind
    : null;
}

function permissionDecision(value: unknown): SitePermissionDecision | null {
  return value === "allow" || value === "deny" ? value : null;
}

function sanitizePermissions(raw: unknown): SiteEntry["permissions"] {
  if (!isPlainRecord(raw)) return undefined;
  const out: Partial<Record<SitePermissionKind, SitePermissionDecision>> = {};
  for (const [rawKind, rawDecision] of Object.entries(raw)) {
    const kind = permissionKind(rawKind);
    const decision = permissionDecision(rawDecision);
    if (kind && decision) out[kind] = decision;
  }
  return Object.keys(out).length ? out : undefined;
}

function cappedSites(sites: Record<string, SiteEntry>): Record<string, SiteEntry> {
  const entries = Object.entries(sites);
  if (entries.length <= SITE_CAP) return sites;
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt || a[0].localeCompare(b[0]));
  const out: Record<string, SiteEntry> = {};
  for (const [key, entry] of entries.slice(0, SITE_CAP)) out[key] = entry;
  return out;
}

function sanitizeZoom(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  const zoom = clampPageZoom(raw);
  return zoom === 1 ? undefined : zoom;
}

function sanitizeUpdatedAt(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 0;
}

function sanitizeSiteEntry(rawEntry: unknown): SiteEntry | null {
  if (!isPlainRecord(rawEntry)) return null;
  const source = rawEntry as { zoom?: unknown; permissions?: unknown; updatedAt?: unknown };
  const entry: SiteEntry = { updatedAt: sanitizeUpdatedAt(source.updatedAt) };
  const zoom = sanitizeZoom(source.zoom);
  if (zoom !== undefined) entry.zoom = zoom;
  const permissions = sanitizePermissions(source.permissions);
  if (permissions) entry.permissions = permissions;
  return entry.zoom !== undefined || entry.permissions ? entry : null;
}

function versionedSitesRecordOf(raw: unknown): Record<string, unknown> | null {
  if (!isPlainRecord(raw) || raw.version !== 1) return null;
  return isPlainRecord(raw.sites) ? raw.sites : null;
}

// Corrupt payloads and unknown versions load as an empty v1 schema. There is
// no older site-settings schema to migrate; the explicit version makes any
// future migration a deliberate branch rather than implicit shape guessing.
export function sanitizeSiteSettings(raw: unknown): SiteSettingsData {
  const record = versionedSitesRecordOf(raw);
  if (!record) return emptySettings();
  const sites: Record<string, SiteEntry> = {};
  for (const [rawKey, rawEntry] of Object.entries(record)) {
    const key = canonicalSiteKey(rawKey);
    const entry = sanitizeSiteEntry(rawEntry);
    if (key && entry) sites[key] = entry;
  }
  return { version: 1, sites: cappedSites(sites) };
}

function snapshotOf(data: SiteSettingsData): SitePermissionSnapshot {
  const out: SitePermissionSnapshot = {};
  for (const [key, entry] of Object.entries(data.sites)) {
    if (entry.permissions && Object.keys(entry.permissions).length) out[key] = { ...entry.permissions };
  }
  return out;
}

function replaceMemory(data: SiteSettingsData) {
  batch(() => {
    siteSettings.set(data);
    sitePermissionSnapshot.set(snapshotOf(data));
  });
}

function scheduleSiteSettingsSave() {
  if (!loaded) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    Storage.setItem(SITE_SETTINGS_KEY, JSON.stringify(siteSettings()));
  }, 400);
}

function commitSites(sites: Record<string, SiteEntry>) {
  replaceMemory({ version: 1, sites: cappedSites(sites) });
  scheduleSiteSettingsSave();
}

export async function loadSiteSettings() {
  let next = emptySettings();
  try {
    const raw = await Storage.getItem(SITE_SETTINGS_KEY);
    if (raw) next = sanitizeSiteSettings(JSON.parse(raw));
  } catch {
    next = emptySettings();
  }
  replaceMemory(next);
  loaded = true;
}

export function resetSiteSettingsForTests() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  loaded = false;
  replaceMemory(emptySettings());
}

export function siteZoomForUrl(url: unknown, incognito = false): number | undefined {
  if (incognito) return undefined;
  const key = canonicalSiteKey(url);
  return key ? siteSettings().sites[key]?.zoom : undefined;
}

export function siteZoomAtBirth(url: unknown, incognito = false): number {
  return siteZoomForUrl(url, incognito) ?? 1;
}

function zoomWriteUnchanged(old: SiteEntry | undefined, zoom: number): boolean {
  return zoom === 1 ? old?.zoom === undefined : old?.zoom === zoom;
}

function zoomEntryAfterWrite(old: SiteEntry | undefined, zoom: number): SiteEntry | null {
  const entry: SiteEntry = {
    ...old,
    permissions: old?.permissions ? { ...old.permissions } : undefined,
    updatedAt: Date.now(),
  };
  if (zoom === 1) delete entry.zoom;
  else entry.zoom = zoom;
  return entry.zoom === undefined && !entry.permissions ? null : entry;
}

// Zoom writes are made only for an explicit user zoom change, never for the
// act of applying an inherited level. Resetting to 1 forgets the zoom override.
export function rememberSiteZoom(url: unknown, zoomValue: unknown, incognito = false): boolean {
  if (incognito) return false;
  const key = canonicalSiteKey(url);
  if (!key) return false;
  if (typeof zoomValue !== "number" || !Number.isFinite(zoomValue)) return false;
  const zoom = clampPageZoom(zoomValue);
  const sites = { ...siteSettings().sites };
  const old = sites[key];
  if (zoomWriteUnchanged(old, zoom)) return true;
  const entry = zoomEntryAfterWrite(old, zoom);
  if (entry) sites[key] = entry;
  else delete sites[key];
  commitSites(sites);
  return true;
}

function permissionEntryAfterWrite(
  old: SiteEntry | undefined,
  kind: SitePermissionKind,
  decision: SitePermissionDecision,
): SiteEntry {
  const entry: SiteEntry = {
    ...old,
    zoom: old?.zoom,
    permissions: { ...(old?.permissions ?? {}), [kind]: decision },
    updatedAt: Date.now(),
  };
  if (entry.zoom === undefined) delete entry.zoom;
  return entry;
}

export function rememberSitePermission(
  origin: unknown,
  kindValue: unknown,
  decisionValue: unknown,
  incognito = false,
): boolean {
  if (incognito) return false;
  const key = canonicalSiteKey(origin);
  const kind = permissionKind(kindValue);
  const decision = permissionDecision(decisionValue);
  if (!key || !kind || !decision) return false;
  const sites = { ...siteSettings().sites };
  const old = sites[key];
  if (old?.permissions?.[kind] === decision) return true;
  sites[key] = permissionEntryAfterWrite(old, kind, decision);
  commitSites(sites);
  return true;
}

// Native permission events are host-generated, but their payload still crosses
// a JSON boundary: validate the exact action, canonicalize the origin here and
// never trust a page-supplied storage key.
export function handleSitePermissionEvent(event: unknown, incognito: boolean): boolean {
  if (incognito || !event || typeof event !== "object") return false;
  const e = event as { action?: unknown; origin?: unknown; kind?: unknown; decision?: unknown };
  if (e.action !== "decision") return false;
  return rememberSitePermission(e.origin, e.kind, e.decision, false);
}

// Forgetting a site removes both its zoom override and all stored permission
// decisions. The caller separately clears live native session memory; already
// active media streams or location watches are not revoked retroactively.
export function forgetSiteSettings(urlOrOrigin: unknown, incognito = false): boolean {
  if (incognito) return false;
  const key = canonicalSiteKey(urlOrOrigin);
  if (!key || !siteSettings().sites[key]) return false;
  const sites = { ...siteSettings().sites };
  delete sites[key];
  commitSites(sites);
  return true;
}
