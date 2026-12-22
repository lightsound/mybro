// Extension action/state module: the user-consented local-package lifecycle.
// The native side owns validation, staging, persistence and WebKit loading;
// this module owns the visible flow — picking, honest consent presentation,
// serialized operations and inline error state. Consent is never bypassable:
// the only path to `Extensions.install`/`update` leads through the presenter,
// and the production presenter is the browser-owned AlertDialog behind a
// click-timing guard (Tarn's BYPASS_DELAY semantics: an answer that arrives
// within 700 ms of the dialog first appearing cannot install).
import { signal } from "nsh";
import { AlertDialog } from "nsh/base";
import { Extensions, type ExtensionRecord, type InspectedExtension } from "mybro-native";
import { createExtensionRequestedTab } from "./store";

export const extensionRecords = signal<ExtensionRecord[]>([]);
export const extensionsError = signal("");
export const extensionsBusy = signal(false);
export const extensionsLoaded = signal(false);

// A click/answer this fast after the consent dialog first appears cannot
// consent: it may have been timed onto the action. The dialog is re-presented
// and a deliberate second answer past the guard window is accepted, matching
// Tarn's prompts::BYPASS_DELAY semantics ("requiring a second click is
// acceptable").
const CONSENT_GUARD_MS = 700;

// Consent copy caps: extension-controlled strings never reach the dialog
// unbounded or with control/bidi tricks that could disguise what is granted.
const MAX_NAME_CHARS = 80;
const MAX_HOST_LIST = 4;

// control, bidi and invisible formatting code points a package could use to
// disguise its name or a host pattern in browser-owned UI
const DISGUISE_CODEPOINT_RANGES: readonly (readonly [number, number])[] = [
  [0x00, 0x1f], // C0 controls
  [0x7f, 0xa0], // DEL and C1 controls
  [0x202a, 0x202e], // bidi embeddings and overrides
  [0x2066, 0x2069], // bidi isolates
];
const DISGUISE_CODEPOINTS = new Set([0x200b, 0x200e, 0x200f, 0xfeff]);

function isDisguiseCodePoint(code: number): boolean {
  return DISGUISE_CODEPOINT_RANGES.some(([low, high]) => code >= low && code <= high) || DISGUISE_CODEPOINTS.has(code);
}

function cleanDisplayText(value: string, cap: number): string {
  const cleaned = Array.from(value)
    .filter((ch) => !isDisguiseCodePoint(ch.codePointAt(0) ?? 0))
    .join("")
    .trim();
  const chars = Array.from(cleaned);
  if (chars.length <= cap) return cleaned;
  return chars.slice(0, cap).join("") + "…";
}

export function displayName(value: string): string {
  const cleaned = cleanDisplayText(value, MAX_NAME_CHARS);
  return cleaned || "Unnamed extension";
}

// One compact, extension-controlled-string-safe list of declared surfaces
// mybro does not present. Empty entries cannot survive validation, but the
// filter keeps legacy/foreign record shapes from rendering stray separators.
export function unsupportedFeaturesCopy(features: string[]): string {
  return features
    .map((feature) => cleanDisplayText(feature, 40))
    .filter(Boolean)
    .join(", ");
}

// The v1 API allowlist's honest copy. Unknown entries are impossible here —
// native validation rejects them before consent — but the fallback stays
// honest rather than silent.
const API_PERMISSION_COPY: Record<string, string> = {
  storage: "Store data in the browser",
  tabs: "See your open tabs and their addresses",
  alarms: "Run scheduled tasks while the browser is open",
  activeTab: "See the tab you are using when you invoke it",
  clipboardRead: "Read what you copied to the clipboard",
  clipboardWrite: "Copy things to your clipboard",
  contextMenus: "Add items to the right-click menu",
  idle: "Tell when you have stopped using the computer",
  offscreen: "Run hidden browser pages in the background",
  scripting: "Run its own scripts inside web pages",
  sidePanel: "Show content in a browser side panel",
  unlimitedStorage: "Store data in the browser without a size limit",
  webNavigation: "Watch how pages and frames load as you browse",
  webRequest: "Observe the network requests pages make",
  webRequestAuthProvider: "Answer websites that ask for HTTP login credentials",
  notifications: "Show system notifications",
  nativeMessaging: "Exchange messages with a companion app on this computer",
  privacy: "Read and change browser privacy settings",
};

export function apiPermissionCopy(permission: string): string {
  return API_PERMISSION_COPY[permission] ?? "Use the “" + cleanDisplayText(permission, 40) + "” extension API";
}

function patternHost(pattern: string): string | null {
  if (pattern === "<all_urls>") return null;
  const rest = pattern.includes("://") ? pattern.slice(pattern.indexOf("://") + 3) : pattern;
  const host = rest.split("/")[0] ?? "";
  return host || null;
}

// True when one pattern reaches every website: `<all_urls>` or a pattern whose
// host is the bare wildcard (scheme does not narrow the copy — `*://*/*` is
// every http/https website, which for the user is every website they visit).
export function patternReachesEveryWebsite(pattern: string): boolean {
  if (pattern === "<all_urls>") return true;
  return patternHost(pattern) === "*";
}

function hostListCopy(patterns: string[]): string {
  const hosts: string[] = [];
  for (const pattern of patterns) {
    const host = patternHost(pattern);
    if (!host) continue;
    const shown = host.startsWith("*.") ? host.slice(2) + " and its subdomains" : host;
    if (!hosts.includes(shown)) hosts.push(shown);
  }
  if (hosts.length === 0) return "";
  const shown = hosts.slice(0, MAX_HOST_LIST).map((host) => cleanDisplayText(host, 60));
  const extra = hosts.length - shown.length;
  return "Read and change what’s on " + shown.join(", ") + (extra > 0 ? " and " + extra + " more" : "");
}

// The host-access sentence for a pattern set, treating declarative
// content-script matches as host access (they already arrive merged in
// `requiredHostPatterns` from WebKit's allRequestedMatchPatterns).
export function hostAccessCopy(patterns: string[]): string {
  if (patterns.length === 0) return "No access to website content";
  if (patterns.some(patternReachesEveryWebsite)) {
    return "Read and change everything on every website you visit";
  }
  return hostListCopy(patterns) || "No access to website content";
}

export interface ConsentPlan {
  kind: "install" | "update";
  name: string;
  version: string;
  previousVersion?: string;
  sourceKind: string;
  requiredPermissions: string[];
  requiredHostPatterns: string[];
  optionalPermissions: string[];
  optionalHostPatterns: string[];
  warnings: string[];
  unsupportedFeatures: string[];
  fileCount: number;
  byteSize: number;
  chrome?: {
    chromeId: string;
    zipSha256: string;
    disclosures: string[];
    exclusions: { path: string; bytes: number }[];
    warSummary: string[];
  };
}

export function consentPlanFromInspection(kind: "install" | "update", inspected: InspectedExtension, previousVersion?: string): ConsentPlan {
  return {
    kind,
    name: displayName(inspected.name),
    version: cleanDisplayText(inspected.version, 40),
    previousVersion,
    sourceKind: inspected.sourceKind,
    requiredPermissions: [...inspected.requiredPermissions],
    requiredHostPatterns: [...inspected.requiredHostPatterns],
    optionalPermissions: [...inspected.optionalPermissions],
    optionalHostPatterns: [...inspected.optionalHostPatterns],
    warnings: [...inspected.warnings],
    unsupportedFeatures: [...inspected.unsupportedFeatures],
    fileCount: inspected.fileCount,
    byteSize: inspected.byteSize,
    chrome: inspected.chrome
      ? {
          chromeId: inspected.chrome.chromeId,
          zipSha256: inspected.chrome.zipSha256,
          disclosures: [...inspected.chrome.disclosures],
          exclusions: inspected.chrome.exclusions.map((entry) => ({ ...entry })),
          warSummary: [...inspected.chrome.warSummary],
        }
      : undefined,
  };
}

function optionalRequestCopy(plan: ConsentPlan): string[] {
  const lines: string[] = [];
  if (plan.optionalPermissions.length === 0 && plan.optionalHostPatterns.length === 0) return lines;
  lines.push("");
  lines.push(
    plan.chrome
      ? "Also requested as optional — MyBro asks you again if the extension wants one of these:"
      : "Also requested, never granted in this version of MyBro:",
  );
  for (const permission of plan.optionalPermissions) lines.push("• " + apiPermissionCopy(permission) + " (optional)");
  if (plan.optionalHostPatterns.length > 0) lines.push("• " + hostAccessCopy(plan.optionalHostPatterns) + " (optional)");
  return lines;
}

function chromePackageCopy(chrome: NonNullable<ConsentPlan["chrome"]>): string[] {
  const lines: string[] = [];
  lines.push("");
  lines.push("Verified Chrome Web Store package, extension id " + chrome.chromeId + ":");
  for (const disclosure of chrome.disclosures) lines.push("• " + cleanDisplayText(disclosure, 200));
  if (chrome.exclusions.length > 0) {
    const megaBytes = (chrome.exclusions.reduce((sum, entry) => sum + entry.bytes, 0) / 1e6).toFixed(1);
    lines.push("• " + chrome.exclusions.length + " developer sourcemap files (" + megaBytes + " MB) are left out after inspection; they are never run");
  }
  for (const summary of chrome.warSummary) {
    lines.push("• Exposes extension files to websites: " + cleanDisplayText(summary, 300));
  }
  return lines;
}

// The exact plain-text consent copy, one sentence per line, browser-owned.
// Kept separate from presentation so tests can capture it verbatim.
export function consentCopy(plan: ConsentPlan): { title: string; description: string; confirmLabel: string } {
  const title =
    plan.kind === "install"
      ? "Install “" + plan.name + "”?"
      : "Update “" + plan.name + "”" + (plan.previousVersion ? " from " + cleanDisplayText(plan.previousVersion, 40) : "") + " to " + plan.version + "?";
  const lines: string[] = [];
  lines.push("Version " + plan.version + " · " + plan.fileCount + " files");
  lines.push("");
  lines.push("It can:");
  for (const permission of plan.requiredPermissions) lines.push("• " + apiPermissionCopy(permission));
  lines.push("• " + hostAccessCopy(plan.requiredHostPatterns));
  lines.push(...optionalRequestCopy(plan));
  if (plan.chrome) {
    lines.push(...chromePackageCopy(plan.chrome));
  }
  if (plan.unsupportedFeatures.length > 0) {
    lines.push("");
    lines.push("Not supported, inert: " + plan.unsupportedFeatures.map((f) => cleanDisplayText(f, 40)).join(", "));
  }
  for (const warning of plan.warnings) {
    lines.push("");
    lines.push("Warning: " + cleanDisplayText(warning, 200));
  }
  lines.push("");
  lines.push("Extensions can abuse what they access. Install only software you trust.");
  return {
    title,
    description: lines.join("\n"),
    confirmLabel: plan.kind === "install" ? "Install Extension" : "Update Extension",
  };
}

export type ConsentPresenter = (plan: ConsentPlan) => Promise<boolean>;

// The production presenter: browser-owned AlertDialog text, Cancel + a
// non-destructive confirm (installing is not destructive), Escape cancels.
// The guard window starts at the first presentation; answers inside it are
// not consent, so the dialog is presented again and only a deliberate answer
// after the window counts.
async function alertDialogConsentPresenter(plan: ConsentPlan): Promise<boolean> {
  const copy = consentCopy(plan);
  const firstShownAt = Date.now();
  for (;;) {
    const result = await AlertDialog.show({
      title: copy.title,
      description: copy.description,
      actions: [
        { label: "Cancel", id: "cancel", role: "cancel" },
        { label: copy.confirmLabel, id: "confirm", role: "default" },
      ],
      closeOnEscape: true,
    });
    if (result.action !== "confirm") return false;
    if (Date.now() - firstShownAt >= CONSENT_GUARD_MS) return true;
    // too fast to be a deliberate answer: present it again
  }
}

let consentPresenter: ConsentPresenter = alertDialogConsentPresenter;

// The test seam: the same production flow runs end to end, but the decision
// (and the exact plan shown) is scripted. Passing null restores the real
// AlertDialog presenter.
export function setExtensionConsentPresenter(custom: ConsentPresenter | null): void {
  consentPresenter = custom ?? alertDialogConsentPresenter;
}

export type UninstallConfirmer = (name: string) => Promise<boolean>;

async function alertDialogUninstallConfirmer(name: string): Promise<boolean> {
  const result = await AlertDialog.show({
    title: "Uninstall “" + name + "”?",
    description: "This removes the extension and all of its stored data from MyBro. This cannot be undone.",
    actions: [
      { label: "Cancel", id: "cancel", role: "cancel" },
      { label: "Uninstall", id: "confirm", role: "destructive" },
    ],
    closeOnEscape: true,
  });
  return result.action === "confirm";
}

let uninstallConfirmer: UninstallConfirmer = alertDialogUninstallConfirmer;

// The uninstall analogue of the consent seam: the destructive confirmation
// stays inside the production flow, but tests and the real harness (which
// cannot automate a cross-process native modal) script the answer.
export function setExtensionUninstallConfirmer(custom: UninstallConfirmer | null): void {
  uninstallConfirmer = custom ?? alertDialogUninstallConfirmer;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function refreshExtensions(): Promise<void> {
  try {
    const records = await Extensions.list();
    extensionRecords.set(records);
    extensionsLoaded.set(true);
  } catch (error) {
    extensionsError.set(errorText(error));
  }
}

// Serialize every visible lifecycle operation. This is UX, not the security
// boundary — the native side serializes mutations behind its own lock.
async function serialized(operation: () => Promise<void>): Promise<void> {
  if (extensionsBusy()) return;
  extensionsBusy.set(true);
  extensionsError.set("");
  try {
    await operation();
  } catch (error) {
    extensionsError.set(errorText(error));
  } finally {
    extensionsBusy.set(false);
  }
}

async function discardQuietly(token: string): Promise<void> {
  try {
    await Extensions.discardInspection(token);
  } catch {
    // a discard failure never masks the user's cancel; the startup sweep
    // reclaims orphaned staging either way
  }
}

async function consentedInstall(kind: "install" | "update", inspected: InspectedExtension, id?: string, previousVersion?: string): Promise<void> {
  let accepted = false;
  try {
    accepted = await consentPresenter(consentPlanFromInspection(kind, inspected, previousVersion));
  } catch {
    accepted = false;
  }
  if (!accepted) {
    await discardQuietly(inspected.token);
    return;
  }
  const records = kind === "install" ? await Extensions.install(inspected.token) : await Extensions.update(id ?? "", inspected.token);
  extensionRecords.set(records);
  extensionsLoaded.set(true);
}

// The install core without the picker edge: validation/staging → visible
// consent → only then install. Cancel discards the staged copy through the
// same token. The real harness drives this directly because the native open
// panel cannot be automated cross-process; every step after the user's
// path choice is the production path either way.
// One inspection for both package kinds: a `.crx` file takes the
// Chrome-compat route (signature verification → extraction → normalization →
// validation), anything else the scoped route.
async function inspectAnyPackage(path: string): Promise<InspectedExtension> {
  if (path.toLowerCase().endsWith(".crx")) {
    return Extensions.inspectCrx(path);
  }
  return Extensions.inspect(path);
}

async function consentedInstallFromPath(path: string) {
  const inspected = await inspectAnyPackage(path);
  await consentedInstall("install", inspected);
}

export function installPackageFromPathFlow(path: string): Promise<void> {
  return serialized(() => consentedInstallFromPath(path));
}

// NOTE: the update routes inspect through Extensions.inspect directly while
// the install routes use inspectAnyPackage's Chrome-compat dispatch. This
// asymmetry is pre-existing and intentionally preserved here; .crx updates
// not taking the compat route is a behavioral question, not a refactor.
async function consentedUpdateFromPath(id: string, path: string) {
  const current = extensionRecords().find((record) => record.id === id);
  const inspected = await Extensions.inspect(path);
  await consentedInstall("update", inspected, id, current?.version);
}

export function updatePackageFromPathFlow(id: string, path: string): Promise<void> {
  return serialized(() => consentedUpdateFromPath(id, path));
}

// The install flow: official picker → validation/staging → visible consent →
// only then install. Cancel discards the staged copy through the same token.
export function installExtensionFlow(): Promise<void> {
  return serialized(async () => {
    const path = await Extensions.pickPackage();
    if (!path) return;
    await consentedInstallFromPath(path);
  });
}

export function updateExtensionFlow(id: string): Promise<void> {
  return serialized(async () => {
    const path = await Extensions.pickPackage();
    if (!path) return;
    await consentedUpdateFromPath(id, path);
  });
}

export function setExtensionEnabled(id: string, enabled: boolean): Promise<void> {
  return serialized(async () => {
    const records = await Extensions.setEnabled(id, enabled);
    extensionRecords.set(records);
  });
}

// Uninstall is destructive and irreversible: WebKit extension data (storage)
// is deleted with the package. The production confirmation is a browser-owned
// destructive AlertDialog, same pattern as the downloads/history panels.
export function uninstallExtensionFlow(id: string): Promise<void> {
  return serialized(async () => {
    const record = extensionRecords().find((entry) => entry.id === id);
    const name = record ? displayName(record.name) : "this extension";
    let confirmed = false;
    try {
      confirmed = await uninstallConfirmer(name);
    } catch {
      confirmed = false;
    }
    if (!confirmed) return;
    const records = await Extensions.uninstall(id);
    extensionRecords.set(records);
  });
}

// Wires the browser shell into extension-driven tab creation once per app
// run. The native delegate parks WebKit's completion with a one-time token;
// this listener is the only way a request becomes a real tab. Registered at
// startup rather than panel mount: extension traffic never waits for the
// user to open the extensions panel.
export function initExtensionTabCreation(): void {
  Extensions.onOpenNewTabRequest((request) => {
    createExtensionRequestedTab(request.url ?? "", request.active, request.token);
  });
}
