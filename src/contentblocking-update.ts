// Downloadable content-blocking ruleset: fetching, conversion, caching and
// activation. Everything here is user-triggered; nothing in this module runs
// on a timer or at first launch.
//
// Filesystem reality on macOS: NSH's capability sandbox grants the app no
// `fs` write root at all, so every byte of the cache is written by the
// native module (which is part of the app and unconstrained), in the cache
// layout `<dataDir>/content-blocking/`:
//
//   sources/<sha256>.txt   content-addressed downloaded filter-list sources
//   rules/<fp>.json        converted WebKit rules, fp = cv<ver>.<sha256>
//   active.json            metadata commit point, written atomically last
//
// Crash-safety follows from ordering: sources and rules are content-named
// and written write-then-rename before `active.json` ever points at them,
// so an interrupted update leaves orphans nothing references; orphans are
// collected after the next successful update. A failed or partial update
// never touches the previously working ruleset.
import { signal } from "nsh";
import { ContentBlocking } from "mybro-native";
import process from "process";

// EasyPrivacy is the tracker-blocking half of the EasyList project, licensed
// GPL-3.0/CC-BY-SA-3.0 dual (the project states either may be used). MyBro
// does not bundle or distribute it: the list is fetched over the network
// only when the user explicitly asks, onto their own machine, which the
// licenses permit unambiguously. The download carries no attribution
// requirement for private use; mybro still records and surfaces the source
// because honesty about what blocks what is the point of the feature.
// The converter version the cache accepts. Must stay in sync with
// CONVERTER_VERSION in ext/mybro-native/src/webview/filter_convert.rs — the
// two languages validate each other's fingerprints, and a conversion
// semantics change must invalidate previously converted rulesets, which this
// versioned fingerprint is the only guarantee of.
const CONVERTER_VERSION_TS = "cv2";

export const FILTER_SOURCE = {
  url: "https://easylist.to/easylist/easyprivacy.txt",
  name: "EasyPrivacy",
  license: "GPL-3.0-or-later OR CC-BY-SA-3.0 (EasyList license; fetched at runtime, never bundled)",
  attribution: "EasyPrivacy by the EasyList project (easylist.to)",
} as const;

export interface RulesetMetadata {
  format: 1;
  sourceUrl: string;
  sourceSha256: string;
  fingerprint: string;
  rulesSha256: string;
  rulesBytes: number;
  fetchedAt: string;
  checkedAt: string;
  etag?: string;
  lastModified?: string;
  inputLines: number;
  networkLines: number;
  blockSourceRules: number;
  exceptionSourceRules: number;
  outputRules: number;
  skipped: Record<string, number>;
  license: string;
  attribution: string;
}

export type UpdateOutcome =
  | { state: "updated"; metadata: RulesetMetadata }
  | { state: "unchanged"; metadata: RulesetMetadata }
  | { state: "failed"; error: string };

export interface RulesetStatus {
  phase: "none" | "updating" | "active" | "update-failed" | "cache-failed";
  outputRules?: number;
  fetchedAt?: string;
  error?: string;
}

// Palette and UI read this signal; it is process-global because the
// compiled ruleset is too.
export const rulesetStatus = signal<RulesetStatus>({ phase: "none" });

// The cache operations the pipeline needs. In production every one is the
// native module; tests substitute an in-memory implementation so the whole
// pipeline runs without touching the network, the filesystem or WebKit.
export interface CacheBridge {
  writeSource(cacheDir: string, text: string): Promise<string>;
  convertFile(cacheDir: string, sourceSha256: string): Promise<string>;
  activate(cacheDir: string, fingerprint: string, rulesSha256: string): Promise<boolean>;
  readMetadata(cacheDir: string): Promise<string | null>;
  writeMetadata(cacheDir: string, json: string): Promise<void>;
  cleanup(cacheDir: string, keepSource: string, keepRules: string): Promise<void>;
}

export interface UpdateDeps {
  fetchImpl?: typeof fetch;
  bridge?: CacheBridge;
  baseDir?: string;
  sourceUrl?: string;
  now?: () => string;
}

const productionBridge: CacheBridge = {
  writeSource: (dir, text) => ContentBlocking.writeSource(dir, text),
  convertFile: (dir, sha) => ContentBlocking.convertFile(dir, sha),
  activate: (dir, fp, sha) => ContentBlocking.activate(dir, fp, sha),
  readMetadata: (dir) => ContentBlocking.readMetadata(dir),
  writeMetadata: (dir, json) => ContentBlocking.writeMetadata(dir, json),
  cleanup: (dir, source, rules) => ContentBlocking.cleanup(dir, source, rules),
};

function cacheDir(baseDir?: string): string | null {
  const root = baseDir ?? process.dataDir;
  return root ? `${root}/content-blocking` : null;
}

function validFingerprint(value: string): boolean {
  return new RegExp(`^${CONVERTER_VERSION_TS}\\.[0-9a-f]{64}$`).test(value);
}

function isHex64(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function isSkippedCounts(value: unknown): value is Record<string, number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value).every((count) => typeof count === "number" && count >= 0);
}

const METADATA_STRING_FIELDS = ["fetchedAt", "checkedAt", "license", "attribution"] as const;
const METADATA_NUMBER_FIELDS = ["outputRules", "networkLines", "inputLines", "blockSourceRules", "exceptionSourceRules"] as const;

const MAX_RULES_BYTES = 48 * 1024 * 1024;

type ShapeCheck = (m: Record<string, unknown>) => boolean;

// The shape contract as data: every predicate is one honest requirement of
// the persisted ruleset metadata, and validation is their conjunction.
const METADATA_CHECKS: readonly ShapeCheck[] = [
  (m) => m.format === 1,
  (m) => typeof m.sourceUrl === "string" && /^https?:\/\//.test(m.sourceUrl),
  (m) => isHex64(m.sourceSha256),
  (m) => isHex64(m.rulesSha256),
  (m) => typeof m.fingerprint === "string" && validFingerprint(m.fingerprint),
  (m) => typeof m.rulesBytes === "number" && m.rulesBytes > 0 && m.rulesBytes <= MAX_RULES_BYTES,
  (m) => METADATA_STRING_FIELDS.every((field) => typeof m[field] === "string"),
  (m) => METADATA_NUMBER_FIELDS.every((field) => typeof m[field] === "number"),
  (m) => isSkippedCounts(m.skipped),
];

function validateMetadata(raw: unknown): RulesetMetadata | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  return METADATA_CHECKS.every((check) => check(m)) ? (m as unknown as RulesetMetadata) : null;
}

async function readActiveMetadata(bridge: CacheBridge, dir: string): Promise<RulesetMetadata | null> {
  try {
    const text = await bridge.readMetadata(dir);
    if (text == null) return null;
    return validateMetadata(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * Activates the cached downloaded ruleset for this process. Called once at
 * startup: never a network operation, and the answer is independent of the
 * bundled layer, which is always in effect. Malformed metadata, a corrupted
 * or missing cache file and a WebKit rejection all resolve to `false` and
 * leave bundled protection as the only layer, exactly the same state as
 * never having updated.
 */
export async function activateCachedContentBlockingRules(deps: UpdateDeps = {}): Promise<boolean> {
  const dir = cacheDir(deps.baseDir);
  if (!dir) return false;
  const bridge = deps.bridge ?? productionBridge;
  const metadata = await readActiveMetadata(bridge, dir);
  if (!metadata) return false;
  try {
    const ok = await bridge.activate(dir, metadata.fingerprint, metadata.rulesSha256);
    if (!ok) throw new Error("WebKit rejected the cached ruleset");
    rulesetStatus.set({
      phase: "active",
      outputRules: metadata.outputRules,
      fetchedAt: metadata.fetchedAt,
    });
    return true;
  } catch (error) {
    rulesetStatus.set({
      phase: "cache-failed",
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

let updateInFlight: Promise<UpdateOutcome> | null = null;

/** User-triggered update. Concurrent callers share the in-flight operation. */
export function updateContentBlockingRules(deps: UpdateDeps = {}): Promise<UpdateOutcome> {
  if (!updateInFlight) {
    updateInFlight = performUpdate(deps).finally(() => {
      updateInFlight = null;
    });
  }
  return updateInFlight;
}

const MAX_DOWNLOAD_BYTES = 4 * 1024 * 1024;

// Whether the downloaded layer is live in this process decides if a
// conditional request is honest. A 304 answer would report the ruleset
// unchanged and active without re-validating anything, so when activation
// previously failed (corrupt or missing cache files) conditionals must not
// be sent: the unconditional response then re-downloads, reconverts and
// reactivates, which is the only repair path a corrupt cache has.
function conditionalHeaders(previous: RulesetMetadata | null, layerActive: boolean): Record<string, string> {
  const headers: Record<string, string> = {};
  if (layerActive) {
    if (previous?.etag) headers["if-none-match"] = previous.etag;
    if (previous?.lastModified) headers["if-modified-since"] = previous.lastModified;
  }
  return headers;
}

async function reportUnchanged(bridge: CacheBridge, dir: string, previous: RulesetMetadata, now: () => string): Promise<UpdateOutcome> {
  const refreshed: RulesetMetadata = { ...previous, checkedAt: now() };
  await bridge.writeMetadata(dir, JSON.stringify(refreshed, null, 2));
  rulesetStatus.set({
    phase: "active",
    outputRules: previous.outputRules,
    fetchedAt: previous.fetchedAt,
  });
  return { state: "unchanged", metadata: refreshed };
}

// Anything under text/ is list-shaped enough to inspect; octet-stream is
// how some servers answer a plain-text file.
const ACCEPTED_CONTENT_PREFIXES = ["text/", "application/octet-stream"];

// The downloaded body or a thrown honesty error: transport status, content
// type, size cap and the Adblock Plus list header all gate the pipeline.
async function downloadedFilterText(response: Response): Promise<string> {
  if (!response.ok) {
    throw new Error(`download failed: HTTP ${response.status}`);
  }
  const type = response.headers.get("content-type") ?? "";
  if (type && !ACCEPTED_CONTENT_PREFIXES.some((prefix) => type.startsWith(prefix))) {
    throw new Error(`unexpected content type: ${type}`);
  }
  const text = await response.text();
  if (text.length > MAX_DOWNLOAD_BYTES) {
    throw new Error(`download too large: ${text.length} bytes`);
  }
  if (!text.startsWith("[Adblock Plus")) {
    throw new Error("download is not an Adblock Plus filter list");
  }
  return text;
}

function metadataFromStats(stats: ConversionStats, sourceUrl: string, sourceSha256: string, response: Response, now: () => string): RulesetMetadata {
  return {
    format: 1,
    sourceUrl,
    sourceSha256,
    fingerprint: stats.fingerprint,
    rulesSha256: stats.rulesSha256,
    rulesBytes: stats.rulesBytes,
    fetchedAt: now(),
    checkedAt: now(),
    ...(response.headers.get("etag") ? { etag: response.headers.get("etag")! } : {}),
    ...(response.headers.get("last-modified")
      ? { lastModified: response.headers.get("last-modified")! }
      : {}),
    inputLines: stats.inputLines,
    networkLines: stats.networkLines,
    blockSourceRules: stats.blockSourceRules,
    exceptionSourceRules: stats.exceptionSourceRules,
    outputRules: stats.outputRules,
    skipped: stats.skipped,
    license: FILTER_SOURCE.license,
    attribution: FILTER_SOURCE.attribution,
  };
}

// Convert, activate and commit a downloaded list. The metadata write is the
// commit point: everything it names already exists in the cache, so a crash
// before it leaves the previous ruleset active and one after it activates
// the new one. There is no torn state.
async function commitUpdate(bridge: CacheBridge, dir: string, sourceUrl: string, text: string, response: Response, now: () => string): Promise<UpdateOutcome> {
  const sourceSha256 = await bridge.writeSource(dir, text);
  const statsJson = await bridge.convertFile(dir, sourceSha256);
  const stats = validateStats(JSON.parse(statsJson));
  if (!stats) {
    throw new Error("conversion produced malformed statistics");
  }
  if (!(await bridge.activate(dir, stats.fingerprint, stats.rulesSha256))) {
    throw new Error("WebKit rejected the converted ruleset");
  }

  const metadata = metadataFromStats(stats, sourceUrl, sourceSha256, response, now);
  await bridge.writeMetadata(dir, JSON.stringify(metadata, null, 2));
  rulesetStatus.set({ phase: "active", outputRules: metadata.outputRules, fetchedAt: metadata.fetchedAt });
  void bridge
    .cleanup(dir, `${sourceSha256}.txt`, `${stats.fingerprint}.json`)
    .catch(() => {});
  return { state: "updated", metadata };
}

function resolveUpdateDeps(deps: UpdateDeps) {
  return {
    bridge: deps.bridge ?? productionBridge,
    fetchImpl: deps.fetchImpl ?? fetch,
    sourceUrl: deps.sourceUrl ?? FILTER_SOURCE.url,
    now: deps.now ?? (() => new Date().toISOString()),
  };
}

async function performUpdate(deps: UpdateDeps): Promise<UpdateOutcome> {
  const dir = cacheDir(deps.baseDir);
  if (!dir) {
    const error = "no app data directory available for the ruleset cache";
    rulesetStatus.set({ phase: "update-failed", error });
    return { state: "failed", error };
  }
  const { bridge, fetchImpl, sourceUrl, now } = resolveUpdateDeps(deps);
  const layerActive = rulesetStatus().phase === "active";
  rulesetStatus.set({ phase: "updating" });
  try {
    const previous = await readActiveMetadata(bridge, dir);
    const response = await fetchImpl(sourceUrl, { headers: conditionalHeaders(previous, layerActive) });

    if (response.status === 304 && previous && layerActive) {
      return await reportUnchanged(bridge, dir, previous, now);
    }
    const text = await downloadedFilterText(response);
    return await commitUpdate(bridge, dir, sourceUrl, text, response, now);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    rulesetStatus.set({ phase: "update-failed", error: message });
    return { state: "failed", error: message };
  }
}

interface ConversionStats {
  fingerprint: string;
  rulesBytes: number;
  rulesSha256: string;
  inputLines: number;
  networkLines: number;
  blockSourceRules: number;
  exceptionSourceRules: number;
  outputRules: number;
  skipped: Record<string, number>;
}

const STATS_COUNT_FIELDS = ["inputLines", "networkLines", "outputRules", "blockSourceRules", "exceptionSourceRules"] as const;

function isCountValue(value: unknown): boolean {
  return typeof value === "number" && value >= 0 && Number.isFinite(value);
}

const STATS_CHECKS: readonly ShapeCheck[] = [
  (s) => typeof s.fingerprint === "string" && validFingerprint(s.fingerprint),
  (s) => isHex64(s.rulesSha256),
  (s) => isCountValue(s.rulesBytes) && (s.rulesBytes as number) <= MAX_RULES_BYTES,
  (s) => STATS_COUNT_FIELDS.every((field) => isCountValue(s[field])),
  (s) => !!s.skipped && typeof s.skipped === "object" && !Array.isArray(s.skipped)
    && Object.values(s.skipped as Record<string, unknown>).every(isCountValue),
];

function validateStats(raw: unknown): ConversionStats | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Record<string, unknown>;
  return STATS_CHECKS.every((check) => check(s)) ? (s as unknown as ConversionStats) : null;
}
