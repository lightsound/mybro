// Round-2 chrome-route evidence harness: installs the shim-probe CRX through
// the production chrome route and harvests what the magic channel and the
// loopback beacons prove about shim injection in every extension context.
// Driven by mybro-webext-chrome.test.sh, which packs the CRX, runs the
// beacon server on 127.0.0.1:18082 and exports the fixture environment.
import { mount, signal, View } from "nsh";
import { Window } from "nsh/desktop";
import * as MyBroNative from "mybro-native";
import { MyBroWebView } from "./src/panels/mybro-webview";
import { ViewportPanel } from "./src/panels/viewport";
import {
  installPackageFromPathFlow,
  setExtensionConsentPresenter,
  type ConsentPlan,
} from "./src/extensions";
import { webRefs } from "./src/webrefs";
import {
  assert,
  captureNativeDebug,
  errorMessage,
  HarnessShell,
  oneLine,
  pollNativeStatus,
  pollUntil,
  readNativeStatus,
  seedHarnessWindow,
  sleep,
} from "./harness-kit";

type ExtensionRecordLike = {
  id: string;
  version: string;
  enabled: boolean;
  loadError?: string | null;
  route?: string;
  chromeId?: string | null;
};

type ChannelLogEntry = {
  kind?: string;
  extensionId?: string | null;
  namespace?: string;
  method?: string;
  role?: string | null;
  params?: string;
};

type NativeStatus = {
  phase?: string;
  detail?: string;
  loadedIds?: string[];
  channelLog?: ChannelLogEntry[];
  chromeProbeCrx?: string | null;
  chromeProbeBeaconLog?: string | null;
  probeBeacons?: string[] | null;
  [key: string]: unknown;
};

type ActionState = {
  label?: string;
  badgeText?: string;
  enabled?: boolean;
  presentsPopup?: boolean;
  popoverAvailable?: boolean;
  popoverShown?: boolean | null;
  popoverContentSize?: [number, number] | null;
  actionMissing?: boolean;
};

type ExtensionsModule = {
  testStatus(): Promise<string>;
  list(): Promise<ExtensionRecordLike[]>;
  actionStates(): Promise<string>;
  performAction(id: string, x: number, y: number, width: number, height: number): Promise<void>;
  testOrderWindowFront(): Promise<void>;
};

const Extensions = (MyBroNative as unknown as { Extensions?: ExtensionsModule }).Extensions;

const ORIGIN = "http://127.0.0.1:18082";
const TARGET_PATH = "/probe-target";
const TAB_ID = "chrome-probe-tab";

const status = signal("CHROMEWEBEXT booting");
const details = signal("");
const webviewsVisible = signal(false);
// Set once the install completes: the extension page webview mounts only
// then, because creation-time configuration selection requires the page URL
// to be the component's upfront src — a load command after creation would
// land in a webview built with the wrong configuration.
const extensionPageUrl = signal<string | null>(null);

function channelCalls(native: NativeStatus, kindFragment: string): ChannelLogEntry[] {
  return (native.channelLog || []).filter(
    (entry) => entry.kind === "call" && (entry.params || "").includes(kindFragment),
  );
}

// Beacons cross through native status: the capability-granted fs cannot
// read the /tmp beacon log inside the app, and the test runner's network
// layer refuses the harness's own fetches, so status_json mirrors the raw
// log lines (fixture-gated, exactly like the channel log). Each line is
// "<epoch> <json>"; the epoch is the server's receive time.
function parseBeaconBody(stamp: number | null, body: string): Record<string, unknown> {
  try {
    return { stamp, ...(JSON.parse(body) as Record<string, unknown>) };
  } catch {
    return { stamp, unparseable: body.slice(0, 200) };
  }
}

function parseBeaconLine(line: string): Record<string, unknown> {
  const space = line.indexOf(" ");
  if (space <= 0) return parseBeaconBody(null, line);
  return parseBeaconBody(Number(line.slice(0, space)), line.slice(space + 1));
}

async function readBeacons(): Promise<Array<Record<string, unknown>>> {
  try {
    const native = await readNativeStatus<NativeStatus>();
    return (native.probeBeacons || []).map(parseBeaconLine);
  } catch (error) {
    return [{ beaconFetchError: `${String(error)}` }];
  }
}

function parseChannelParams(entry: ChannelLogEntry): { facts?: Record<string, unknown> } | null {
  try {
    return JSON.parse(entry.params || "null") as { facts?: Record<string, unknown> } | null;
  } catch {
    return null;
  }
}

function factsOf(entry: ChannelLogEntry): Record<string, unknown> {
  const params = parseChannelParams(entry);
  if (!params || typeof params !== "object") return {};
  return params.facts || {};
}

function firstCallParams(native: NativeStatus, kindFragment: string): Record<string, unknown> | null {
  const entry = channelCalls(native, kindFragment)[0];
  if (!entry) return null;
  try {
    return JSON.parse(entry.params || "null") as Record<string, unknown> | null;
  } catch {
    return null;
  }
}

function assertContextFacts(facts: Record<string, unknown>, context: string, problems: string[]) {
  const expect = (key: string, predicate: (value: unknown) => boolean, describe: string) => {
    if (!predicate(facts[key])) {
      problems.push(`${context}.${key} expected ${describe}, got ${JSON.stringify(facts[key])}`);
    }
  };
  expect("shimPresent", (v) => v === true, "true");
  expect("symbolDispose", (v) => v === "symbol", "'symbol'");
  expect("symbolAsyncDispose", (v) => v === "symbol", "'symbol'");
  expect("ua", (v) => typeof v === "string" && v.includes(" Chrome/"), "a Chrome-shaped UA");
  expect("userAgentData", (v) => !!v && typeof v === "object", "present");
  if (context === "content") {
    // Chrome never exposes connectNative to content scripts; its absence is
    // the correct shape, and the channel echo is unreachable there by design.
    expect("connectNative", (v) => v === "undefined", "'undefined' (content scripts have none, as in Chrome)");
  } else {
    expect("connectNative", (v) => v === "function", "'function'");
  }
}

// Phase 1: fixture preflight, scripted consent, the install itself and the
// context load. The consent plan and the record are evidence of the
// chrome-route inspection.
async function installProbe(evidence: Record<string, unknown>): Promise<ExtensionRecordLike | null> {
  status.set("CHROMEWEBEXT waiting-fixture");
  const configured = await readNativeStatus<NativeStatus>();
  if (!("phase" in configured)) {
    status.set("CHROMEWEBEXT SKIP: fixture environment is not configured");
    return null;
  }
  const crxPath = configured.chromeProbeCrx as string | null;
  assert(crxPath, "MYBRO_CHROME_PROBE_CRX is not exported");
  assert(configured.chromeProbeBeaconLog, "MYBRO_CHROME_PROBE_BEACON_LOG is not exported");

  const consentPlans: ConsentPlan[] = [];
  setExtensionConsentPresenter(async (plan) => {
    consentPlans.push(plan);
    return true;
  });
  status.set("CHROMEWEBEXT installing");
  await installPackageFromPathFlow(crxPath);
  assert(consentPlans.length === 1, `expected exactly one consent plan: ${consentPlans.length}`);
  evidence.consent = {
    kind: consentPlans[0].kind,
    name: consentPlans[0].name,
    requiredPermissions: consentPlans[0].requiredPermissions,
  };

  const records = await Extensions!.list();
  assert(records.length === 1, `expected exactly one installed record: ${JSON.stringify(records)}`);
  const record = records[0];
  assert(!record.loadError, `the probe carries a load error: ${record.loadError}`);
  evidence.record = { id: record.id, route: record.route, chromeId: record.chromeId };

  status.set("CHROMEWEBEXT waiting-load");
  await pollNativeStatus<NativeStatus>("probe context load", (native) => (native.loadedIds || []).includes(record.id), 20_000);
  return record;
}

// Phase 2: the worker echo chain. Navigation comes FIRST because the content
// script's message poke is what may start the worker (MV3 on-demand startup);
// waiting for the worker before navigating could be a circular wait, and the
// order itself measures how WebKit starts workers.
async function measureWorker(evidence: Record<string, unknown>) {
  evidence.earlyBeacons = (await readBeacons()).map((beacon) => beacon.kind);
  evidence.harnessNowEpoch = Date.now() / 1000;

  status.set("CHROMEWEBEXT navigating-target-first");
  const firstWeb = webRefs.get(TAB_ID);
  assert(firstWeb, "the probe tab webview is missing");
  firstWeb.load({ src: `${ORIGIN}${TARGET_PATH}` });

  status.set("CHROMEWEBEXT waiting-worker-echo");
  const workerNative = await pollNativeStatus<NativeStatus>(
    "the worker echo chain",
    (native) => channelCalls(native, "worker-roundtrip").length > 0,
    30_000,
    200,
  ).catch((error) => captureWorkerTimeout(evidence, error));
  evidence.workerFacts = factsOf(channelCalls(workerNative, "worker-facts")[0] || {});
  evidence.workerRoundtrip = firstCallParams(workerNative, "worker-roundtrip");
}

// A worker-echo timeout is the failure this harness exists to diagnose, so
// the capture gathers the late channel log and beacons before rethrowing.
async function captureWorkerTimeout(evidence: Record<string, unknown>, error: unknown): Promise<never> {
  evidence.workerEchoError = errorMessage(error);
  evidence.beaconsAtWorkerTimeout = await readBeacons();
  await sleep(8000);
  const late = await readNativeStatus<NativeStatus>();
  evidence.lateChannelLog = late.channelLog;
  evidence.lateBeacons = await readBeacons();
  throw error;
}

// Phase 3: the content script. It has no channel (no connectNative, as in
// Chrome), so its measurement arrives over the loopback beacon instead.
async function measureContent(evidence: Record<string, unknown>) {
  status.set("CHROMEWEBEXT navigating-target");
  const web = webRefs.get(TAB_ID);
  assert(web, "the probe tab webview is missing");
  web.load({ src: `${ORIGIN}${TARGET_PATH}` });
  const beacons = await pollUntil(readBeacons, hasContentBeacon, 10_000, 200);
  const contentBeacon = [...beacons].reverse().find(isContentBeacon);
  evidence.contentFacts = contentFactsOf(contentBeacon);
  evidence.contentBeaconKinds = beacons.map((beacon) => beacon.kind);
}

function isContentBeacon(beacon: Record<string, unknown>): boolean {
  return beacon.kind === "content-beacon";
}

function hasContentBeacon(beacons: Array<Record<string, unknown>>): boolean {
  return beacons.some(isContentBeacon);
}

function contentFactsOf(beacon: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!beacon || typeof beacon !== "object") return {};
  return (beacon.facts || {}) as Record<string, unknown>;
}

// Phase 4: the extension page in a browser tab. The hosting contract is
// creation-time: WebKit cancels extension-URL navigations in any webview not
// built from the context's own configuration, and the configuration is
// immutable afterwards — so the measurement mounts a fresh webview whose
// upfront src is the page URL and asserts the echo chain end to end.
async function measureExtensionPage(evidence: Record<string, unknown>, record: ExtensionRecordLike) {
  status.set("CHROMEWEBEXT mounting-extension-page");
  extensionPageUrl.set(`chrome-extension://${record.id}/probe-page.html`);
  await pollNativeStatus<NativeStatus>(
    "the extension-page echo chain",
    (native) => channelCalls(native, "page-roundtrip").length > 0,
    15_000,
    200,
  ).catch((error) => {
    evidence.pageEchoError = errorMessage(error);
    return null;
  });
  const pageNative = await readNativeStatus<NativeStatus>();
  evidence.pageFacts = factsOf(channelCalls(pageNative, "page-facts")[0] || {});
  evidence.pageRoundtrip = firstCallParams(pageNative, "page-roundtrip");
  // getContexts is slower than the echo chain (a second round trip plus a
  // callback-convention timeout), so it gets its own bounded poll rather
  // than sharing the roundtrip's.
  await pollNativeStatus<NativeStatus>(
    "the extension-page getContexts report",
    (native) => channelCalls(native, "page-contexts").length > 0,
    8_000,
    200,
  ).catch((error) => {
    evidence.pageContextsError = errorMessage(error);
    return null;
  });
  evidence.pageContexts = firstCallParams(await readNativeStatus<NativeStatus>(), "page-contexts");
}

// Parses every channel report of one kind into objects; unparseable
// entries stay visible rather than disappearing, because a garbled report
// is itself measurement evidence.
function parseRounds(native: NativeStatus, kind: string): Array<Record<string, unknown>> {
  return channelCalls(native, kind).map((entry) => {
    try {
      return JSON.parse(entry.params || "{}") as Record<string, unknown>;
    } catch {
      return { unparseable: (entry.params || "").slice(0, 120) };
    }
  });
}

// Polls until some channel report of `kind` carries `marker` in its params,
// recording the bounded-wait failure rather than throwing — an absent
// report is evidence, not a harness crash.
async function pollForRound(evidence: Record<string, unknown>, errorKey: string, label: string, kind: string, marker: string) {
  await pollNativeStatus<NativeStatus>(
    label,
    (native) => channelCalls(native, kind).some((entry) => (entry.params || "").includes(marker)),
    8_000,
    200,
  ).catch((error) => {
    evidence[errorKey] = errorMessage(error);
    return null;
  });
}

async function measurePopupContexts(evidence: Record<string, unknown>) {
  // The popup preloads, so early survey rounds may honestly miss the POPUP
  // entry that only exists once the popover presents (the preload ordering
  // is itself recorded evidence). The assertion is Bitwarden's actual use:
  // some survey while the popover is on screen must see the popup's entry.
  await pollForRound(
    evidence,
    "popupContextsError",
    "a popup getContexts round seeing its own POPUP entry",
    "popup-contexts",
    '\"ownEntryType\":\"POPUP\"',
  );
  const rounds = parseRounds(await readNativeStatus<NativeStatus>(), "popup-contexts");
  evidence.popupContextsRounds = rounds.map((round) => ({
    seq: round.seq,
    types: round.types,
    ownEntryType: round.ownEntryType,
  }));
  evidence.popupContexts =
    rounds.find((round) => round.ownEntryType === "POPUP") || rounds[rounds.length - 1] || null;
}

async function measureWorkerContexts(evidence: Record<string, unknown>) {
  // The Bitwarden measurement proper: isPopupOpen() runs in the BACKGROUND,
  // so a worker-side round while the popover is on screen must report the
  // POPUP entry. Round arrival coverage is also the first worker-lifetime
  // evidence — rounds that stop arriving mark the idle suspension point.
  await pollForRound(
    evidence,
    "workerContextsError",
    "a worker getContexts round seeing the POPUP entry",
    "worker-contexts",
    '\"popupPresent\":true',
  );
  const rounds = parseRounds(await readNativeStatus<NativeStatus>(), "worker-contexts");
  evidence.workerContextsRounds = rounds.map((round) => ({
    seq: round.seq,
    types: round.types,
    popupPresent: round.popupPresent,
  }));
  evidence.workerContextsPopupSeen = rounds.some((round) => round.popupPresent === true);
}

// Phase 5: the action popup. WebKit builds the popup webview internally
// with the correct per-context configuration, so unlike the tab-hosted page
// this measurement does not wait on the configuration swap: performing the
// action is the real trigger, and the echo chain plus the loopback beacon
// measure the popup's shim, channel and auto-sizing end to end.
async function measurePopup(evidence: Record<string, unknown>, record: ExtensionRecordLike) {
  status.set("CHROMEWEBEXT surveying-action");
  const statesRaw = await Extensions!.actionStates();
  let states: Record<string, ActionState> = {};
  try {
    states = JSON.parse(statesRaw) as Record<string, ActionState>;
  } catch {
    evidence.actionStatesUnparseable = statesRaw.slice(0, 200);
  }
  evidence.actionStates = states;
  const actionState = states[record.id] || {};

  status.set("CHROMEWEBEXT performing-action");
  // NSPopover cannot present in an invisible window (measured: the harness
  // host never orders its windows in), while a browser window is always
  // visible when the user clicks the action — the fixture hook reproduces
  // the production condition.
  await Extensions!.testOrderWindowFront();
  // The anchor is the harness window's plausible toolbar rect; exact browser
  // chrome anchoring is M4's later TS-side work and irrelevant to the
  // channel measurement.
  await Extensions!.performAction(record.id, 700, 40, 32, 32);

  await pollNativeStatus<NativeStatus>(
    "the popup echo chain",
    (native) => channelCalls(native, "popup-roundtrip").length > 0,
    15_000,
    200,
  ).catch((error) => {
    evidence.popupEchoError = errorMessage(error);
    return null;
  });
  const popupNative = await readNativeStatus<NativeStatus>();
  evidence.popupFacts = factsOf(channelCalls(popupNative, "popup-facts")[0] || {});
  evidence.popupRoundtrip = firstCallParams(popupNative, "popup-roundtrip");
  evidence.popupActionState = actionState;
  // The popup preloads, so early survey rounds may honestly miss the POPUP
  // entry that only exists once the popover presents (the preload ordering
  // is itself recorded evidence). The assertion is Bitwarden's actual use:
  // some survey while the popover is on screen must see the popup's entry.
  await measurePopupContexts(evidence);
  await measureWorkerContexts(evidence);

  // Presentation is separate evidence from the channel: the popup webview
  // preloads and its JS runs even when the popover never presents, so only
  // a fresh post-perform survey saying the popover is shown proves the
  // visual path.
  const afterRaw = await Extensions!.actionStates();
  try {
    const after = JSON.parse(afterRaw) as Record<string, ActionState>;
    evidence.popupActionStateAfter = after[record.id] || {};
  } catch {
    evidence.actionStatesAfterUnparseable = afterRaw.slice(0, 200);
  }

  // Auto-sizing evidence is advisory: the delayed probe report measures
  // what the popover negotiated after presentation, and its absence itself
  // measures whether an unthrottled timer survives the popup lifecycle.
  await pollNativeStatus<NativeStatus>(
    "the popup size report",
    (native) => channelCalls(native, "popup-size").length > 0,
    4_000,
    200,
  ).catch(() => null);
  const sizedNative = await readNativeStatus<NativeStatus>();
  evidence.popupSizeReport = firstCallParams(sizedNative, "popup-size");
}

function actionStateProblems(actionState: ActionState): string[] {
  const problems: string[] = [];
  if (actionState.presentsPopup !== true) {
    problems.push(`action does not present a popup: ${JSON.stringify(actionState)}`);
  }
  if (actionState.popoverAvailable !== true) {
    problems.push(`WebKit built no popover for the action: ${JSON.stringify(actionState)}`);
  }
  if (typeof actionState.label !== "string" || actionState.label.length === 0) {
    problems.push(`action label missing: ${JSON.stringify(actionState)}`);
  }
  return problems;
}

function popupRoundtripProblems(roundtrip: Record<string, unknown> | null): string[] {
  if (!roundtrip) return ["popup roundtrip reply missing"];
  const problems: string[] = [];
  if (roundtrip.echoReturned !== true) {
    problems.push(`popup roundtrip echo never returned to JS: ${JSON.stringify(roundtrip)}`);
  }
  if (roundtrip.replyNative !== "mybro") {
    problems.push(`popup roundtrip was not mediated natively: ${JSON.stringify(roundtrip)}`);
  }
  return problems;
}

// The self-referential getContexts contract: an open popup must see itself
// as a POPUP context, an extension-page tab as a TAB context, both must see
// the declared BACKGROUND worker, and the Chrome filter plus callback
// conventions must behave. Bitwarden's isPopupOpen branches exactly on the
// POPUP-type membership these entries carry.
function contextsProblems(
  contexts: Record<string, unknown> | null,
  error: unknown,
  ownType: string,
  label: string,
): string[] {
  const problems: string[] = [];
  if (!contexts || Object.keys(contexts).length === 0) {
    problems.push(`${label} getContexts report never arrived: ${error || "no error captured"}`);
    return problems;
  }
  if (contexts.available !== "function") {
    problems.push(`${label} runtime.getContexts is ${contexts.available}, not a function`);
    return problems;
  }
  if (contexts.ownEntryType !== ownType) {
    problems.push(`${label} own context entry is ${contexts.ownEntryType}, expected ${ownType}: types=${JSON.stringify(contexts.types)}`);
  }
  if (contexts.backgroundPresent !== true) {
    problems.push(`${label} getContexts misses the BACKGROUND entry: types=${JSON.stringify(contexts.types)}`);
  }
  if (contexts.filterHonored !== true) {
    problems.push(`${label} contextTypes filter is not honored`);
  }
  if (contexts.callbackFired !== true) {
    problems.push(`${label} callback convention never fired`);
  }
  return problems;
}

function popupProblems(evidence: Record<string, unknown>): string[] {
  const problems = actionStateProblems((evidence.popupActionState || {}) as ActionState);
  const after = (evidence.popupActionStateAfter || {}) as ActionState;
  if (after.popoverShown !== true) {
    problems.push(`the popover never presented: ${JSON.stringify(after)}`);
  }
  const facts = (evidence.popupFacts || {}) as Record<string, unknown>;
  if (Object.keys(facts).length === 0) {
    problems.push("popup facts never arrived over the channel");
    return problems;
  }
  assertContextFacts(facts, "popup", problems);
  const entry = (facts.shimEntry || {}) as Record<string, unknown>;
  if (entry.page !== true) {
    problems.push(`popup shim entry is not the page entry: ${JSON.stringify(entry)}`);
  }
  const popupCtx = contextsProblems(
    evidence.popupContexts as Record<string, unknown> | null,
    evidence.popupContextsError,
    "POPUP",
    "popup",
  );
  return problems
    .concat(popupRoundtripProblems(evidence.popupRoundtrip as Record<string, unknown> | null))
    .concat(popupCtx)
    .concat(workerContextsProblems(evidence));
}

// The worker-side half of Bitwarden's isPopupOpen: while the popover is on
// screen the background's own survey must see it, or Bitwarden concludes
// its popup is closed and takes the wrong paths.
function workerContextsProblems(evidence: Record<string, unknown>): string[] {
  if (evidence.workerContextsPopupSeen === true) return [];
  return [
    `no worker getContexts round ever saw the POPUP entry: rounds=${JSON.stringify(evidence.workerContextsRounds)} error=${evidence.workerContextsError || "none"}`,
  ];
}

// Phase 6: messaging correctness (M5). The probes measure WebKit's
// runtime.sendMessage/runtime.connect behavior at eval time; this phase
// harvests the reports and the harness asserts Chrome semantics. Where the
// native behavior deviates, the failure is the measurement that drives the
// shim implementation — the same probe then re-measures the fixed behavior
// unchanged.
async function measureMessaging(evidence: Record<string, unknown>) {
  status.set("CHROMEWEBEXT measuring-messaging");
  await pollNativeStatus<NativeStatus>(
    "the page messaging port summary",
    (native) => channelCalls(native, "page-msg").some((entry) =>
      (entry.params || "").includes('\"phase\":\"port-summary\"')
    ),
    10_000,
    200,
  ).catch((error) => {
    evidence.messagingError = errorMessage(error);
    return null;
  });
  const native = await readNativeStatus<NativeStatus>();
  for (const label of ["page", "popup"]) {
    evidence[`${label}Messaging`] = harvestPhases(native, `${label}-msg`);
  }
  evidence.workerMessagingReports = harvestWorkerReports(native);
}

function harvestPhases(native: NativeStatus, prefix: string): Record<string, unknown> {
  const byPhase: Record<string, unknown> = {};
  for (const report of parseRounds(native, prefix)) {
    if (typeof report.phase === "string") byPhase[report.phase] = report;
  }
  return byPhase;
}

// worker-side truth: what the worker actually saw, per its own reports.
function harvestWorkerReports(native: NativeStatus): Record<string, unknown>[] {
  const kinds = ["worker-onconnect", "worker-port-message", "worker-port-disconnected", "worker-echo-served"];
  return kinds
    .flatMap((kind) => parseRounds(native, kind).map((round) => ({ ...round, reportKind: kind }) as Record<string, unknown>))
    .map((round) => ({
      reportKind: round.reportKind,
      portName: round.portName,
      n: round.n,
      times: round.times,
      workerStartedAt: round.workerStartedAt,
    }));
}

// Phase 7: worker lifetime (M5). The page probe re-connects on its own
// 45 s after eval; this phase harvests the lifetime reports and the native
// channel-death evidence. Three distinguishable shapes: same workerStartedAt
// (worker never idled out), newer workerStartedAt (death + successful wake —
// Chrome's shape), no reply at all (wake broken — failure).
async function measureWorkerLifetime(evidence: Record<string, unknown>) {
  status.set("CHROMEWEBEXT measuring-worker-lifetime");
  const nativeBefore = await readNativeStatus<NativeStatus>();
  evidence.lifetimeBaselineLogSize = (nativeBefore.channelLog || []).length;
  await pollNativeStatus<NativeStatus>(
    "the page lifetime reconnect reply",
    (native) => channelCalls(native, "page-msg").some((entry) =>
      (entry.params || "").includes('"phase":"lifetime-reply"')
    ),
    85_000,
    500,
  ).catch((error) => {
    evidence.lifetimeError = errorMessage(error);
    return null;
  });
  const native = await readNativeStatus<NativeStatus>();
  evidence.lifetimeReports = harvestLifetimeReports(native);
  printLifetimeSummary(evidence.lifetimeReports as Record<string, Record<string, unknown>>);
  evidence.workerChannelDeaths = (native.channelLog || [])
    .filter((entry) => entry && entry.kind === "disconnect" && entry.role === "worker")
    .map((entry) => ({ extensionId: entry.extensionId, role: entry.role }));
}

function printLifetimeSummary(reports: Record<string, Record<string, unknown>>) {
  const reply = reports["lifetime-reply"] || null;
  const msg = reports["lifetime-msg"] || null;
  console.log("CHROMEWEBEXT LIFETIME " + JSON.stringify({
    phases: Object.keys(reports).sort(),
    replyArrived: !!reply,
    replyWorkerStartedAt: reply ? reply.workerStartedAt : null,
    firstDisconnected: (reports["lifetime-probe-start"] || {}).firstDisconnected ?? null,
    msgOutcome: msg ? msg.outcome : null,
    msgLatencyMs: msg ? msg.latencyMs : null,
    msgWorkerStartedAt: msg ? msg.workerStartedAt : null,
  }));
}

function harvestLifetimeReports(native: NativeStatus): Record<string, unknown> {
  const lifetime: Record<string, unknown> = {};
  for (const report of parseRounds(native, "page-msg")) {
    if (typeof report.phase === "string" && report.phase.startsWith("lifetime-")) {
      lifetime[report.phase] = report;
    }
  }
  return lifetime;
}

// Phase 8: offscreen documents (M6). Passive harvest of the worker probe's
// echo-reported measurement sequence (presence → create → ping → clipboard →
// contexts → close) and the document's own beacons; the probe fires at +6 s
// after worker eval, long done by the time the harness reaches here. Every
// step's outcome is printed even when absent — silence is the measurement.
async function measureOffscreen(evidence: Record<string, unknown>) {
  status.set("CHROMEWEBEXT measuring-offscreen");
  const native = await readNativeStatus<NativeStatus>();
  const steps: Record<string, Record<string, unknown>> = {};
  for (const report of parseRounds(native, "worker-offscreen")) {
    if (typeof report.step === "string") steps[report.step] = report;
  }
  evidence.offscreenSteps = steps;
  const beacons = await readBeacons();
  evidence.offscreenBeacons = beacons
    .filter((beacon) => typeof beacon.kind === "string" && beacon.kind.startsWith("offscreen"))
    .map((beacon) => beacon);
  console.log("CHROMEWEBEXT OFFSCREEN " + JSON.stringify(offscreenSummary(steps, evidence.offscreenBeacons as unknown[])));
}

function offscreenSummary(steps: Record<string, Record<string, unknown>>, beacons: unknown[]): Record<string, unknown> {
  return {
    steps: Object.keys(steps).sort(),
    create: (steps.create || {}).outcome ?? null,
    ping: steps.ping || null,
    clipboard: steps.clipboard || null,
    contexts: steps.contexts || null,
    close: steps.close || null,
    beaconKinds: beacons.map((beacon) => (beacon as Record<string, unknown>).kind),
  };
}

// Gating shape (M6f), every step backed by the run-2 measurement: creation
// resolves at navigation completion (the shape a right-after message depends
// on), runtime.sendMessage reaches the hidden document and its response comes
// back (the worker-side pong is authoritative; the document's own beacons of
// those steps die with their in-flight fetches when the probe closes it),
// the clipboard write Bitwarden exists for resolves, getContexts names the
// document, and close resolves.
function offscreenProblems(evidence: Record<string, unknown>): string[] {
  const steps = (evidence.offscreenSteps || {}) as Record<string, Record<string, unknown>>;
  if (Object.keys(steps).length === 0) {
    return ["offscreen: the worker measurement sequence never reported — namespace absent or sequence broke"];
  }
  return [
    offscreenPresenceProblem(steps.presence || {}),
    offscreenResolutionProblem("createDocument", steps.create || {}),
    offscreenPingProblem(steps.ping || {}),
    offscreenClipboardProblem(steps.clipboard || {}),
    offscreenContextsProblem(steps.contexts || {}),
    offscreenResolutionProblem("closeDocument", steps.close || {}),
  ].filter((problem): problem is string => problem !== null);
}

function offscreenPresenceProblem(presence: Record<string, unknown>): string | null {
  if (presence.createType === "function") return null;
  return `offscreen: chrome.offscreen.createDocument is ${String(presence.createType)}, not a function`;
}

function offscreenResolutionProblem(label: string, step: Record<string, unknown>): string | null {
  if (step.outcome === "resolved") return null;
  return `offscreen: ${label} did not resolve: ${String(step.outcome ?? "never reported")}`;
}

function offscreenPingProblem(ping: Record<string, unknown>): string | null {
  if (ping.pong === true && ping.from === "offscreen") return null;
  return `offscreen: sendMessage roundtrip failed: ${JSON.stringify(ping)}`;
}

function offscreenClipboardProblem(clipboard: Record<string, unknown>): string | null {
  if (clipboard.outcome === "writeText-resolved") return null;
  return `offscreen: clipboard write did not resolve: ${String(clipboard.outcome ?? "never reported")}`;
}

function offscreenContextsProblem(contexts: Record<string, unknown>): string | null {
  const types = (contexts.types || []) as unknown[];
  if (types.includes("OFFSCREEN_DOCUMENT")) return null;
  return `offscreen: getContexts misses the document: ${JSON.stringify(contexts)}`;
}

async function measureBeacons(evidence: Record<string, unknown>) {
  const beacons = await readBeacons();
  evidence.beaconKinds = beacons.map((beacon) => beacon.kind);
  evidence.beaconCount = beacons.length;
  const fetchProblem = beacons.find((beacon) => typeof beacon.beaconFetchError === "string");
  if (fetchProblem) evidence.beaconFetchProblem = fetchProblem.beaconFetchError;
}

function roundtripProblems(roundtrip: Record<string, unknown> | null): string[] {
  if (!roundtrip) return [`worker roundtrip reply missing: ${JSON.stringify(roundtrip)}`];
  const problems: string[] = [];
  if (roundtrip.echoReturned !== true) {
    problems.push(`worker roundtrip echo never returned to JS: ${JSON.stringify(roundtrip)}`);
  }
  if (roundtrip.replyNative !== "mybro") {
    problems.push(`worker roundtrip was not mediated natively: ${JSON.stringify(roundtrip)}`);
  }
  return problems;
}

function contentProblems(facts: Record<string, unknown>): string[] {
  if (Object.keys(facts).length === 0) return ["content facts never arrived over the channel"];
  const problems: string[] = [];
  assertContextFacts(facts, "content", problems);
  return problems;
}

function pageProblems(evidence: Record<string, unknown>): string[] {
  const facts = (evidence.pageFacts || {}) as Record<string, unknown>;
  if (Object.keys(facts).length === 0) {
    return [`tab-hosted extension page never reported: ${JSON.stringify(evidence.pageEchoError || "no facts")}`];
  }
  const problems: string[] = [];
  assertContextFacts(facts, "page", problems);
  const entry = (facts.shimEntry || {}) as Record<string, unknown>;
  if (entry.page !== true) {
    problems.push(`page shim entry is not the page entry: ${JSON.stringify(entry)}`);
  }
  const roundtrip = evidence.pageRoundtrip as Record<string, unknown> | null;
  if (!roundtrip) {
    problems.push("page roundtrip reply missing");
  } else if (roundtrip.echoReturned !== true) {
    problems.push(`page roundtrip echo never returned to JS: ${JSON.stringify(roundtrip)}`);
  }
  return problems.concat(contextsProblems(
    evidence.pageContexts as Record<string, unknown> | null,
    evidence.pageContextsError,
    "TAB",
    "page",
  ));
}

// Chrome messaging semantics, asserted against the probe reports. Each
// failure names the Lilo-measured WebKit gap it corresponds to; the shim
// implementation inverts every one of these failures without the probe
// changing.
function sendMessageCallbackProblems(label: string, callback: Record<string, unknown> | undefined): string[] {
  if (!callback) return [`${label} sendMessage callback never fired`];
  if (callback.ok !== true) {
    return [`${label} sendMessage roundtrip failed: lastError=${callback.lastError}`];
  }
  return [];
}

function portDeliveryProblems(label: string, summary: Record<string, unknown>): string[] {
  const problems: string[] = [];
  if (summary.immediateReplies === 0) {
    problems.push(`${label} immediate port message was never answered (dropped — gap 18/60 shape)`);
  }
  if ((summary.immediateReplies as number) > 1 || (summary.immediateWorkerTimesMax as number) > 1) {
    problems.push(`${label} immediate port message delivered more than once: replies=${summary.immediateReplies} workerTimes=${summary.immediateWorkerTimesMax} (gap 43 duplication)`);
  }
  if (summary.laterReplies === 0) {
    problems.push(`${label} later port message unanswered — the port disconnected early (gap 60)`);
  }
  if (summary.disconnectedInWindow === true) {
    problems.push(`${label} port disconnected inside the measurement window (gap 60)`);
  }
  return problems;
}

function messagingProblemsFor(label: string, evidence: Record<string, unknown>): string[] {
  const reports = (evidence[`${label}Messaging`] || {}) as Record<string, Record<string, unknown>>;
  if (Object.keys(reports).length === 0) {
    return [`${label} messaging reports never arrived: ${evidence.messagingError || "no error captured"}`];
  }
  const problems = sendMessageCallbackProblems(label, reports["sendMessage-callback"]);
  const summary = reports["port-summary"];
  if (!summary) {
    problems.push(`${label} port summary never arrived`);
    return problems;
  }
  return problems.concat(portDeliveryProblems(label, summary));
}

function messagingProblems(evidence: Record<string, unknown>): string[] {
  // The tab-hosted page is the deterministic cross-process case; the popup
  // measurement is recorded as evidence but its process placement is
  // WebKit-internal, so its failures are informative rather than gating
  // until measured stable.
  return messagingProblemsFor("page", evidence);
}

function collectProblems(evidence: Record<string, unknown>): string[] {
  const workerFacts = (evidence.workerFacts || {}) as Record<string, unknown>;
  const problems: string[] = [];
  assertContextFacts(workerFacts, "worker", problems);
  const roundtrip = evidence.workerRoundtrip as Record<string, unknown> | null;
  return problems
    .concat(roundtripProblems(roundtrip))
    .concat(contentProblems((evidence.contentFacts || {}) as Record<string, unknown>))
    .concat(messagingProblems(evidence))
    .concat(lifetimeProblems(evidence))
    .concat(offscreenProblems(evidence))
    .concat(pageProblems(evidence))
    .concat(popupProblems(evidence));
}

// The worker idle-closes at 20 s of silence (shim-reported, broker-closed)
// and the +45 s reconnect must therefore wake a fresh worker that answers —
// Chrome's shape. The black-hole measurement this replaces is annex-recorded:
// without the close the channel outlived the worker and sends black-holed
// with neither errors nor listener fires.
function lifetimeProblems(evidence: Record<string, unknown>): string[] {
  const reports = (evidence.lifetimeReports || {}) as Record<string, Record<string, unknown>>;
  const problems: string[] = [];
  if (Object.keys(reports).length === 0) {
    return evidence.lifetimeError
      ? [] // the phase never ran — an earlier failure already gates
      : ["worker lifetime: no lifetime reports reached the channel log"];
  }
  if (!reports["lifetime-reply"]) {
    problems.push("worker lifetime: the +45 s reconnect never answered — the wake path is broken");
  }
  return problems.concat(messageWakeProblems(reports));
}

// Native sendMessage needs no broker wake: WebKit's own messaging knows
// the worker lifecycle, measured — a message to the dead worker answers
// from a fresh instance inside hundreds of ms. Silence or rejection here
// means the native path regressed, which no shim work can repair.
function messageWakeProblems(reports: Record<string, Record<string, unknown>>): string[] {
  const msg = reports["lifetime-msg"];
  if (!msg) {
    return ["worker lifetime: the sendMessage wake measurement never reported"];
  }
  if (msg.outcome !== "response") {
    return [`worker lifetime: sendMessage to the stopped worker — ${String(msg.outcome)} instead of a response`];
  }
  return [];
}

async function run() {
  const evidence: Record<string, unknown> = {};
  try {
    const record = await installProbe(evidence);
    if (!record) return;
    // The extension page measures first on purpose: its eval-time connect is
    // the first-run worker-wake measurement — no content script has poked
    // anything yet, so the broker can only satisfy it by waking a worker
    // that never ran (and never reported listeners). Every later phase then
    // runs against the already-awake worker.
    await measureExtensionPage(evidence, record);
    await measureWorker(evidence);
    await measureContent(evidence);
    await measurePopup(evidence, record);
  await measureMessaging(evidence);
    await measureWorkerLifetime(evidence);
    await measureOffscreen(evidence);
    await measureBeacons(evidence);

    const problems = collectProblems(evidence);
    evidence.problems = problems;
    const finalNative = await readNativeStatus<NativeStatus>();
    evidence.channelLogSize = (finalNative.channelLog || []).length;
    reportOutcome(evidence, problems);
  } catch (error) {
    await reportFailure(evidence, error);
  }
}

function reportOutcome(evidence: Record<string, unknown>, problems: string[]) {
  details.set(`CHROMEWEBEXT DETAILS ${JSON.stringify(evidence)}`);
  if (problems.length > 0) {
    status.set(`CHROMEWEBEXT FAIL ${oneLine(problems.join("; "))}`);
    return;
  }
  status.set("CHROMEWEBEXT PASS");
}

async function reportFailure(evidence: Record<string, unknown>, error: unknown) {
  const message = oneLine(errorMessage(error));
  const nativeDebug = await captureNativeDebug<NativeStatus>();
  evidence.error = message;
  evidence.nativeDebug = {
    phase: (nativeDebug as NativeStatus).phase,
    loadedIds: (nativeDebug as NativeStatus).loadedIds,
    channelLog: (nativeDebug as NativeStatus).channelLog,
  };
  details.set(`CHROMEWEBEXT ERROR ${JSON.stringify(evidence)}`);
  status.set(`CHROMEWEBEXT FAIL ${message}`);
}

const harnessWindow = seedHarnessWindow([TAB_ID]);
setTimeout(() => webviewsVisible.set(true), 250);

let started = false;
function maybeStart() {
  if (started) return;
  if (!webRefs.has(TAB_ID)) return;
  started = true;
  setTimeout(() => void run(), 100);
}

function Harness() {
  return (
    <HarnessShell status={status} details={details} visible={webviewsVisible}>
      <View style={{ flex: 1 }}>
        <ViewportPanel tabId={TAB_ID} window={harnessWindow} />
      </View>
      <If when={extensionPageUrl() !== null}>
        {/* the upfront src is the measurement: creation-time configuration
            selection only applies when the URL is present at mount */}
        <View style={{ height: 120 }}>
          <MyBroWebView src={extensionPageUrl() || "about:blank"} />
        </View>
      </If>
    </HarnessShell>
  );
}

setInterval(maybeStart, 200);

mount(() => (
  <Window id="main" title="mybro chrome-route round-2 harness" defaultSize={{ width: 720, height: 480 }}>
    <Harness />
  </Window>
));
