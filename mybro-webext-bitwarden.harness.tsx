// M9 evidence harness: installs the real store Bitwarden through the
// production chrome route and measures what actually happens. Round 1 is
// pure census — install evidence, worker startup, the channel-traffic
// census of what its code really touches, context errors, content
// injection at a login form, popup behavior. The verdict states the
// measurement completed; gaps are evidence lines, not failures yet.
import { signal } from "nsh";
import * as MyBroNative from "mybro-native";
import {
  installPackageFromPathFlow,
  type ConsentPlan,
} from "./src/extensions";
import { webRefs } from "./src/webrefs";
import {
  assert,
  captureNativeDebug,
  errorMessage,
  mountTabHarness,
  pollNativeStatus,
  readNativeStatus,
  scriptedConsent,
  sleep,
  type ChannelLogEntry,
  type ExtensionRecordLike,
  type ExtensionsModule,
  type NativeChannelStatus,
} from "./harness-kit";



type NativeStatus = NativeChannelStatus;


const Extensions = (MyBroNative as unknown as { Extensions?: ExtensionsModule }).Extensions;

const TEST_PAGE = "http://127.0.0.1:18083/login-probe";
const TAB_ID = "bitwarden-probe-tab";

const status = signal("BITWARDEN booting");
const details = signal("");
const webviewsVisible = signal(false);

// Counts channel-log entries grouped by a key derived from each entry —
// the census shape every phase reports. One parameterized counter rather
// than a function per grouping.
function countChannelEntries(
  entries: ChannelLogEntry[] | undefined,
  keyOf: (entry: ChannelLogEntry) => string | null,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const entry of entries || []) {
    const key = keyOf(entry);
    if (key === null) continue;
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

function censusChannel(native: NativeStatus): Record<string, number> {
  return countChannelEntries(native.channelLog, (entry) =>
    entry.kind === "call" ? `${entry.role || "?"}:${entry.namespace || "?"}.${entry.method || "?"}` : null,
  );
}

function channelKinds(native: NativeStatus): Record<string, number> {
  return countChannelEntries(native.channelLog, (entry) => `${entry.role || "?"}:${entry.kind || "?"}`);
}

// Phase 1: install through the production chrome route, scripted consent.
// The consent plan itself is prime evidence — exactly what the real
// extension asks the user for.
async function installBitwarden(evidence: Record<string, unknown>): Promise<ExtensionRecordLike | null> {
  status.set("BITWARDEN waiting-fixture");
  const configured = await readNativeStatus<NativeStatus>();
  if (!("phase" in configured)) {
    status.set("BITWARDEN SKIP: fixture environment is not configured");
    return null;
  }
  const crxPath = configured.chromeProbeCrx as string | null;
  assert(crxPath, "MYBRO_CHROME_PROBE_CRX is not exported");

  const consentPlans: ConsentPlan[] = [];
  scriptedConsent(consentPlans);
  status.set("BITWARDEN installing");
  try {
    await installPackageFromPathFlow(crxPath);
  } catch (error) {
    evidence.installError = errorMessage(error);
    status.set("BITWARDEN FAIL: install threw — see evidence");
    return null;
  }
  evidence.consent = consentPlans.map((plan) => ({
    kind: plan.kind,
    name: plan.name,
    requiredPermissions: plan.requiredPermissions,
    optionalPermissions: (plan as { optionalPermissions?: unknown }).optionalPermissions,
  }));

  const records = await Extensions!.list();
  evidence.recordCount = records.length;
  const record = records.find((entry) => (entry.version || "").startsWith("2026")) || records[0];
  if (!record) {
    evidence.installError = "no bitwarden record after install";
    return null;
  }
  evidence.record = {
    id: record.id,
    route: record.route,
    chromeId: record.chromeId,
    version: record.version,
    loadError: record.loadError || null,
  };
  status.set("BITWARDEN waiting-load");
  const loaded = await pollNativeStatus<NativeStatus>(
    "the bitwarden context load",
    (native) => (native.loadedIds || []).includes(record.id),
    20_000,
  ).then(() => true).catch(() => false);
  evidence.contextLoaded = loaded;
  return record;
}

// Phase 2: worker startup census. The worker proving itself means a
// handshake in the channel log; everything it then says across the shim
// channel is the real-usage census. Thirty seconds of observation because
// Bitwarden's startup is heavy: storage migrations, crypto init, alarm
// re-registration.
async function measureWorkerStartup(evidence: Record<string, unknown>, record: ExtensionRecordLike) {
  status.set("BITWARDEN observing-worker");
  const start = Date.now();
  const sawHandshake = await pollNativeStatus<NativeStatus>(
    "the bitwarden worker channel handshake",
    (native) => (native.channelLog || []).some(
      (entry) => entry.kind === "handshake" && entry.role === "worker" && entry.extensionId === record.id,
    ),
    30_000,
    300,
  ).then(() => true).catch(() => false);
  evidence.workerHandshake = sawHandshake;
  evidence.workerHandshakeLatencyMs = sawHandshake ? Date.now() - start : null;

  // Keep watching for the remainder of the observation window whatever the
  // handshake did: late traffic is census data either way.
  status.set("BITWARDEN census-window");
  const remainder = Math.max(0, 30_000 - (Date.now() - start));
  await sleep(remainder);

  const native = await readNativeStatus<NativeStatus>();
  evidence.census = censusChannel(native);
  evidence.channelKinds = channelKinds(native);
  evidence.contextErrors = (native.contextErrorCensus || {})[record.id] || null;
  evidence.totalChannelEntries = (native.channelLog || []).length;
}

// Phase 3: content injection at the login form. Bitwarden's content scripts
// drive the autofill UI; whether they inject and what they then do is the
// visible-payoff measurement. Evidence is channel traffic the injection
// produces plus whatever census entries name content-script roles.
async function measureContentInjection(evidence: Record<string, unknown>, record: ExtensionRecordLike) {
  status.set("BITWARDEN navigating-login");
  const web = webRefs.get(TAB_ID);
  if (!web) {
    evidence.contentError = "the probe tab webview is missing";
    return;
  }
  const before = (await readNativeStatus<NativeStatus>()).channelLog?.length || 0;
  web.load({ src: TEST_PAGE });
  await sleep(8_000);
  const native = await readNativeStatus<NativeStatus>();
  const after = (native.channelLog || []).slice(before);
  evidence.contentTraffic = censusChannel({ channelLog: after });
  evidence.contentHandshake = after.some(
    (entry) => entry.kind === "handshake" && (entry.role === "page" || entry.role === "content"),
  );
  evidence.contentErrors = (native.contextErrorCensus || {})[record.id] || null;
}

// Phase 4: the action popup — Bitwarden's primary surface. Opens it through
// the production action path and measures everything the opening produces:
// presentation state, the popup's own channel traffic (the popup is where
// crypto WASM and worker round-trips first become real), new context
// errors.
async function measurePopup(evidence: Record<string, unknown>, record: ExtensionRecordLike) {
  status.set("BITWARDEN measuring-popup");
  try {
    const states = JSON.parse(await Extensions!.actionStates()) as Record<string, {
      label?: string;
      presentsPopup?: boolean;
      popoverAvailable?: boolean;
    }>;
    evidence.actionState = states[record.id] || null;
  } catch (error) {
    evidence.actionError = errorMessage(error);
    return;
  }

  const before = (await readNativeStatus<NativeStatus>()).channelLog?.length || 0;
  status.set("BITWARDEN opening-popup");
  try {
    await Extensions!.performAction(record.id, 700, 40, 32, 32);
  } catch (error) {
    evidence.popupOpenError = errorMessage(error);
    return;
  }
  // The popup's bootstrap is heavy — Angular, crypto WASM, a worker
  // round-trip for vault state. Ten seconds is the measured-shape guess;
  // the evidence line says how far it got.
  await sleep(10_000);

  const native = await readNativeStatus<NativeStatus>();
  const after = (native.channelLog || []).slice(before);
  evidence.popupTraffic = censusChannel({ channelLog: after });
  evidence.popupHandshake = after.some(
    (entry) => entry.kind === "handshake" && entry.role === "page" && entry.extensionId === record.id,
  );

  await measurePopupRecovery(evidence, record, before, after, native);
  evidence.finalErrorFacts = errorFacts(evidence.popupErrors);
  try {
    const statesAfter = JSON.parse(await Extensions!.actionStates()) as Record<string, {
      popoverShown?: boolean | null;
      popoverContentSize?: [number, number] | null;
    }>;
    evidence.actionStateAfter = statesAfter[record.id] || null;
  } catch (error) {
    evidence.actionAfterError = errorMessage(error);
  }
}

// M9 round-5 lifecycle measurement: the popup is the first demand after the
// worker census has held the extension silent across WebKit's 30 s unload
// window, so the zombie ladder is expected on this timeline. Recovery gets
// its own bounded continuation, distinguishing a slow restart from a hung
// one; the hard gate remains the native connect-registry error's absence.
async function measurePopupRecovery(
  evidence: Record<string, unknown>,
  record: ExtensionRecordLike,
  before: number,
  after: ChannelLogEntry[],
  native: NativeStatus,
) {
  const recovery = after.find((entry) => entry.kind === "worker-recovery" && entry.extensionId === record.id) || null;
  evidence.popupRecovery = recovery;
  if (!recovery) {
    evidence.popupErrors = (native.contextErrorCensus || {})[record.id] || null;
    return;
  }
  const recoveryPollStarted = Date.now();
  evidence.popupRecoveryRestart = {
    handshake: await pollNativeStatus<NativeStatus>(
      "the post-recovery bitwarden worker handshake",
      (status) => (status.channelLog || []).slice(before).some(
        (entry) => entry.kind === "handshake" && entry.role === "worker" && entry.extensionId === record.id,
      ),
      15_000,
      300,
    ).then(() => true).catch(() => false),
    elapsedMs: 0,
  };
  (evidence.popupRecoveryRestart as Record<string, unknown>).elapsedMs = Date.now() - recoveryPollStarted;
  const finalNative = await readNativeStatus<NativeStatus>();
  const finalAfter = (finalNative.channelLog || []).slice(before);
  evidence.popupFinalTraffic = censusChannel({ channelLog: finalAfter });
  evidence.popupFinalKinds = channelKinds({ channelLog: finalAfter });
  evidence.popupErrors = (finalNative.contextErrorCensus || {})[record.id] || null;
}

function errorFacts(errors: unknown): Record<string, unknown> {
  const entry = (errors || {}) as { count?: number; descriptions?: string };
  const descriptions = typeof entry.descriptions === "string" ? entry.descriptions : "";
  return {
    count: typeof entry.count === "number" ? entry.count : 0,
    connectListenerError: descriptions.includes("No runtime.onConnect listeners found"),
    tabsCreateUnimplemented: descriptions.includes("tabs.create") && descriptions.includes("not implemented"),
  };
}

function errorFactProblems(finalErrors: Record<string, unknown>): string[] {
  const problems: string[] = [];
  if (finalErrors.connectListenerError === true) {
    problems.push("runtime.connect still hits the empty native listener registry");
  }
  if (finalErrors.tabsCreateUnimplemented === true) {
    problems.push("tabs.create still reports as not implemented");
  }
  return problems;
}

function openNewTabProblems(openNewTab: string[]): string[] {
  const problems: string[] = [];
  if (openNewTab.includes("timeout")) {
    problems.push("a tabs.create request timed out without its tab registering");
  }
  if (openNewTab.includes("parked") && !openNewTab.includes("completed")) {
    problems.push("a tabs.create request parked but never completed");
  }
  return problems;
}

function collectProblems(evidence: Record<string, unknown>): string[] {
  const problems: string[] = [];
  // Round 1 gates only the measurement's own integrity: the install path
  // must complete so the census means anything. Behavioral gaps are
  // evidence lines this round, not failures.
  if (evidence.installError) problems.push(`install: ${evidence.installError}`);
  if (evidence.contextLoaded !== true) problems.push("the bitwarden context never loaded");
  problems.push(...errorFactProblems((evidence.finalErrorFacts || {}) as Record<string, unknown>));
  problems.push(...openNewTabProblems((evidence.openNewTab || []) as string[]));
  return problems;
}


function popupEvidence(evidence: Record<string, unknown>): Record<string, unknown> {
  const v = (key: string) => evidence[key] ?? null;
  return {
    actionState: v("actionState"),
    error: v("actionError"),
    openError: v("popupOpenError"),
    handshake: v("popupHandshake"),
    traffic: v("popupTraffic"),
    recovery: v("popupRecovery"),
    recoveryRestart: v("popupRecoveryRestart"),
    finalTraffic: v("popupFinalTraffic"),
    finalKinds: v("popupFinalKinds"),
    errors: v("popupErrors"),
    errorFacts: v("finalErrorFacts"),
    actionStateAfter: v("actionStateAfter"),
  };
}

// Extension-driven tab creation evidence covers the whole run rather than
// any measurement slice: Bitwarden's onboarding tabs.create fires at install
// time, long before the popup measurement window starts. Best-effort: the
// absence of evidence shows in the report rather than failing the read.
async function harvestOpenNewTabPhases(): Promise<string[]> {
  try {
    const harvest = await readNativeStatus<NativeStatus>();
    return (harvest.channelLog || [])
      .filter((entry) => entry.kind === "open-new-tab")
      .map((entry) => entry.phase || "?");
  } catch {
    return [];
  }
}

// The census report is pure data: one helper reads evidence keys, one loop
// prints — branches never concentrate in a single function.
function reportEvidence(evidence: Record<string, unknown>) {
  const v = (key: string) => evidence[key] ?? null;
  const lines: Array<[string, unknown]> = [
    ["INSTALL", {
      consent: v("consent"),
      record: v("record"),
      contextLoaded: v("contextLoaded"),
    }],
    ["WORKER", {
      handshake: v("workerHandshake"),
      latencyMs: v("workerHandshakeLatencyMs"),
      contextErrors: v("contextErrors"),
      totalChannelEntries: v("totalChannelEntries"),
    }],
    ["CENSUS", evidence.census ?? {}],
    ["KINDS", evidence.channelKinds ?? {}],
    ["OPENNEWTAB", v("openNewTab")],
    ["CONTENT", {
      handshake: v("contentHandshake"),
      traffic: v("contentTraffic"),
      errors: v("contentErrors"),
    }],
    ["POPUP", popupEvidence(evidence)],
  ];
  if (evidence.harnessError) {
    lines.push(["HARNESSERROR", { error: v("harnessError"), debug: v("nativeDebug") }]);
  }
  for (const [name, body] of lines) {
    console.log(`BITWARDEN ${name} ${JSON.stringify(body)}`);
  }
}

async function run() {
  const evidence: Record<string, unknown> = {};
  try {
    const record = await installBitwarden(evidence);
    if (record) {
      await measureWorkerStartup(evidence, record);
      await measureContentInjection(evidence, record);
      await measurePopup(evidence, record);
    }
  } catch (error) {
    evidence.harnessError = errorMessage(error);
    try {
      evidence.nativeDebug = await captureNativeDebug();
    } catch { /* capture is best-effort */ }
  }

  evidence.openNewTab = await harvestOpenNewTabPhases();

  reportEvidence(evidence);
  const problems = collectProblems(evidence);
  if (problems.length === 0) {
    status.set("BITWARDEN PASS");
    details.set("measurement complete");
  } else {
    status.set(`BITWARDEN FAIL: ${problems[0]}`);
    details.set(problems.join("\n"));
  }
}

mountTabHarness({
  tabId: TAB_ID,
  title: "mybro bitwarden M9 harness",
  status: () => status(),
  details: () => details(),
  visible: () => webviewsVisible(),
  setVisible: (value) => webviewsVisible.set(value),
  run,
});
