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
  type ChannelLogEntry,
  type ExtensionRecordLike,
  type NativeChannelStatus,
} from "./harness-kit";

// The fixture status carries the machine's real idle clock; the harness
// compares queryState against it rather than assuming input history.
type NativeIdleStatus = {
  idleSeconds?: number;
  screenLocked?: boolean;
};

type NativeStatus = NativeChannelStatus & {
  chromeProbeBeaconLog?: string | null;
  probeBeacons?: string[] | null;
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
  testNotificationPress(centerId: string): Promise<boolean>;
  testDeliveredNotifications(): Promise<string>;
  testIdleEmit(extensionId: string, state: string): Promise<boolean>;
  testWedgeWorker(extensionId: string): Promise<boolean>;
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
  // WebKit hands the same namespace root to browser and chrome, while real
  // extensions feature-detect browser first. The root must never be wrapped:
  // WebKit discovers a context's event listeners by walking the global
  // browser — else chrome — and skips the context for all native event
  // delivery when neither is its own namespace object (Lilo's WEBKIT-GAPS 2;
  // probe-confirmed on this WebKit in the chrome-fixed6 control run, where a
  // verifiably registered native onConnect listener never fired while both
  // globals were proxied). The correct shape is therefore: browser stays the
  // native object, and the shim interposes on the shared prototype — so
  // browser.runtime.connect IS the shim implementation while browser.runtime
  // is NOT the chrome shim view.
  expect("browserType", (v) => v === "object", "'object'");
  expect("browserInstall", (v) => v === "browser-native-shimmed", "'browser-native-shimmed'");
  expect("browserConnectIsShim", (v) => v === true, "true");
  expect("browserOnConnectInterposed", (v) => v === true, "true");
  expect("browserRuntimeSameAsChrome", (v) => v === false, "false (browser stays native; chrome is the shim view)");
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
  const portBeacons = await pollUntil(
    readBeacons,
    (entries) => entries.some((beacon) => beacon.kind === "content-port-summary"),
    36_000,
    200,
  ).catch((error) => {
    evidence.contentPortError = errorMessage(error);
    return readBeacons();
  });
  evidence.contentPortSummary = [...portBeacons].reverse().find((beacon) => beacon.kind === "content-port-summary") || null;
  evidence.workerContentSender = [...portBeacons].reverse().find((beacon) => beacon.kind === "worker-content-sender") || null;
  evidence.contentPoke = [...portBeacons].reverse().find((beacon) => beacon.kind === "content-poke-returned") || null;
  evidence.contentPortBeaconKinds = portBeacons
    .filter((beacon) => String(beacon.kind || "").includes("port"))
    .map((beacon) => beacon.kind);

  // webNavigation measurement: the first target load happens before the
  // worker exists, and every later same-url load reports only the loading
  // bit — a distinct-url navigation with the worker provably alive is the
  // only shape that can tell "events never fire" apart from "same-url
  // transitions generate nothing". No assertions: the worker's webnav
  // reports are harvested with the channel log at the end.
  web.load({ src: `${ORIGIN}${TARGET_PATH}?nav=second` });
  await sleep(2500);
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
// The per-kind harvest every measurement phase shares: latest report per
// step wins, and one step name can be excluded (the press-wake leg owns
// state-changed, so the query phases skip it).
function harvestSteps(
  native: NativeStatus,
  kind: string,
  excludeStep?: string,
): Record<string, Record<string, unknown>> {
  const steps: Record<string, Record<string, unknown>> = {};
  for (const report of parseRounds(native, kind)) {
    if (typeof report.step === "string" && report.step !== excludeStep) steps[report.step] = report;
  }
  return steps;
}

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

// Reads the live action state for one extension, and if the popover is no
// longer shown re-presents it once before surveying again. The echo chain
// can span a zombie recovery, and the fixed4 run measured what that does to
// a single late survey: the recovery kill reloads the popup webview, the
// first popover closes underneath a healthy measurement, and a survey taken
// seconds later no longer says anything about whether presentation works.
// The user-facing operation — clicking the action — is repeatable, so a
// closed popover is re-presented and surveyed promptly; the oracle still
// demands a live isShown read, never a remembered one.
async function surveyPopoverShown(
  extensionId: string,
  evidence: Record<string, unknown>,
): Promise<{ state: ActionState; unparseable: string | null }> {
  const readOnce = async () => {
    const raw = await Extensions!.actionStates();
    try {
      const parsed = JSON.parse(raw) as Record<string, ActionState>;
      return { state: parsed[extensionId] || {}, unparseable: null as string | null };
    } catch {
      return { state: {} as ActionState, unparseable: raw.slice(0, 200) };
    }
  };
  let result = await readOnce();
  if (result.state.popoverShown === true) return result;
  evidence.popoverReclosedBeforeSurvey = true;
  await Extensions!.performAction(extensionId, 700, 40, 32, 32);
  // Presentation completes asynchronously in the delegate, so the survey
  // polls the live action state briefly rather than reading once inside
  // the presentation race.
  const deadline = Date.now() + 4_000;
  while (result.state.popoverShown !== true && Date.now() < deadline) {
    await sleep(200);
    result = await readOnce();
  }
  return result;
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
  const after = await surveyPopoverShown(record.id, evidence);
  evidence.popupActionStateAfter = after.state;
  if (after.unparseable) evidence.actionStatesAfterUnparseable = after.unparseable;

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
  evidence.lifetimeWorkerReplyObserved = lifetimeWorkerReplyObserved(native);
  evidence.lifetimeKillRecoveryObserved = (native.channelLog || []).some(
    (entry) => entry.kind === "worker-recovery" && (entry as Record<string, unknown>).kill === true,
  );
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

// Worker-side proof for the lifetime port. The end-to-end opener report is
// still the primary oracle; this narrower evidence exists because the zombie
// recovery kill measurably destroys web content processes shared by other
// extension pages, so the opener can be collateral damage even while the worker
// wake, queue, flush and worker-side answer all succeeded. The exact port id
// comes from the opener's connect call, and only a reply-shaped message counts
// — the opener's own `{n:1}` post is deliberately not evidence.
function parseLogParams(entry: ChannelLogEntry): Record<string, unknown> | null {
  try {
    return JSON.parse(entry.params || "null") as Record<string, unknown> | null;
  } catch {
    return null;
  }
}

function runtimeCall(entry: ChannelLogEntry, method: string): Record<string, unknown> | null {
  if (entry.kind !== "call" || entry.namespace !== "runtime" || entry.method !== method) return null;
  return parseLogParams(entry);
}

function lifetimeWorkerReplyObserved(native: NativeStatus): boolean {
  const log = native.channelLog || [];
  const connect = log.find((entry) =>
    runtimeCall(entry, "connect")?.name === "probe-port-page-lifetime"
  );
  const portId = connect ? runtimeCall(connect, "connect")?.portId : null;
  if (typeof portId !== "string") return false;
  return log.some((entry) => {
    const params = runtimeCall(entry, "portMessage");
    const message = params?.message as Record<string, unknown> | undefined;
    return params?.portId === portId && message?.replyTo === 1;
  });
}

// Phase 8: offscreen documents (M6). Passive harvest of the worker probe's
// echo-reported measurement sequence (presence → create → ping → clipboard →
// contexts → close) and the document's own beacons; the probe fires at +6 s
// after worker eval, long done by the time the harness reaches here. Every
// step's outcome is printed even when absent — silence is the measurement.
async function measureOffscreen(evidence: Record<string, unknown>) {
  status.set("CHROMEWEBEXT measuring-offscreen");
  // Transport-scale diagnostics for the echo-loss investigation: the echoes
  // provably reach the native log (dispatch tracing), so whether they reach
  // THIS read is decided by what the status string carries. Byte count,
  // entry count, and the offscreen-echo count inside this exact payload
  // isolate serialization and transport from the filter logic.
  let native: NativeStatus;
  try {
    const { raw, parsed } = await readStatusAwaitingEchoes("worker-offscreen", 12_000);
    evidence.offscreenStatusBytes = raw.length;
    const log = parsed.channelLog || [];
    evidence.offscreenLogEntries = log.length;
    evidence.offscreenEchoesInPayload = log.filter(
      (entry) => entry.kind === "call" && (entry.params || "").includes("worker-offscreen"),
    ).length;
    evidence.offscreenStatusThread = (parsed as Record<string, unknown>).statusThread;
    evidence.offscreenChannelLogLen = (parsed as Record<string, unknown>).channelLogLen;
    console.log(
      `CHROMEWEBEXT HARVEST-DIAG bytes=${raw.length} entries=${log.length} offscreenEchoes=${evidence.offscreenEchoesInPayload}`,
    );
    native = parsed;
  } catch (error) {
    evidence.offscreenStatusError = error instanceof Error ? error.message : String(error);
    console.log(`CHROMEWEBEXT HARVEST-DIAG error=${evidence.offscreenStatusError}`);
    throw error;
  }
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

// Notifications measurement (M7), in three legs because each answers a
// different question honestly: the worker-driven sequence (create, getAll,
// clear) evidences the API surface; the center's own delivered list is the
// system-level ground truth that the post landed; and the press is injected
// only after the worker provably died, so the clicked report arriving from
// a NEWER worker is the end-to-end proof of the wake path Bitwarden's
// lockflow depends on.
// The worker measurement echoes of one generation land at fixed offsets
// from its eval (+6s offscreen, +8s notifications, +10s idle), and the
// phases run in the same order — so each phase's one-shot read systematically
// raced the writes it looked for (run17 measured the notifications echo
// landing 1-2 s after its phase's read). Poll for the kind's arrival so
// absence evidence means "no generation ever reported", not "the read raced
// the writes".
async function pollForWorkerEchoes(kind: string, timeoutMs: number) {
  await pollNativeStatus<NativeStatus>(
    `any ${kind} echo in the channel log`,
    (native) => channelCalls(native, kind).length > 0,
    timeoutMs,
    400,
  ).catch(() => null);
}

// The measurement echoes land when a worker generation survives its fixed
// eval-offset timer (+6/+8/+10 s), which does not race-align with the phase
// order in every run — a one-shot read can honestly precede the first
// surviving generation's writes. Poll briefly so absence evidence means "no
// generation ever reported", not "the read raced the writes". Measured in
// the run9-run17 investigation where exactly that race masqueraded as worker
// silence. Returns the final raw status string and its parse together, so
// transport-scale diagnostics (byte counts) stay available to the caller.
async function readStatusAwaitingEchoes(kind: string, timeoutMs: number) {
  if (!Extensions) throw new Error("fixture diagnostics module is not registered");
  const readOnce = async () => {
    const raw = await Extensions!.testStatus();
    return { raw, parsed: JSON.parse(raw) as NativeStatus };
  };
  let result = await readOnce();
  const deadline = Date.now() + timeoutMs;
  while (channelCalls(result.parsed, kind).length === 0 && Date.now() < deadline) {
    await sleep(500);
    result = await readOnce();
  }
  return result;
}

async function measureNotifications(evidence: Record<string, unknown>, extensionId: string) {
  status.set("CHROMEWEBEXT measuring-notifications");
  await pollForWorkerEchoes("worker-notifications", 20_000);
  const native = await readNativeStatus<NativeStatus>();
  const steps = harvestSteps(native, "worker-notifications");
  evidence.notificationSteps = steps;
  await readDeliveredDiagnostics(evidence);
  console.log("CHROMEWEBEXT NOTIFS " + JSON.stringify(notificationsSummary(steps, evidence)));
  await measurePressWake(evidence, extensionId, steps);
}

// The center-side read, evidence-only by design: the dev host carries no
// bundle identifier, so the center itself can be absent — the exact
// boundary of what this harness can evidence, and the flag that tells the
// two failure shapes apart.
async function readDeliveredDiagnostics(evidence: Record<string, unknown>) {
  try {
    const delivered = JSON.parse(await Extensions!.testDeliveredNotifications()) as { ids?: string[]; center?: boolean };
    evidence.deliveredNotificationIds = delivered.ids || [];
    evidence.notificationCenterPresent = delivered.center ?? null;
  } catch (error) {
    evidence.deliveredNotificationIds = [`error: ${errorMessage(error)}`];
  }
}

function notificationsSummary(steps: Record<string, Record<string, unknown>>, evidence: Record<string, unknown>): Record<string, unknown> {
  return {
    steps: Object.keys(steps).sort(),
    create: orNull(steps.create),
    getAll: orNull(steps.getAll),
    clear: orNull(steps.clear),
    pressTargetPosted: steps["press-target-posted"] != null,
    deliveredIds: orNull(evidence.deliveredNotificationIds),
    centerPresent: orNull(evidence.notificationCenterPresent),
  };
}

// One synthetic injection, whatever its native shape: the call answers
// whether the broker accepted it, and a throw is evidence rather than a
// crash — the gate reads the acceptance flags either way.
async function injectNative(
  call: () => Promise<boolean>,
  errorKey: string,
  evidence: Record<string, unknown>,
): Promise<boolean> {
  try {
    return await call();
  } catch (error) {
    evidence[errorKey] = errorMessage(error);
    return false;
  }
}

// The woken worker's reports arrive within seconds of the wake; the poll
// window matches the lifetime measurement's observed wake latency with
// generous margin, and the harvest tolerates absence — the gate, not the
// harvest, owns the verdict.
async function harvestPressWakeReports(
  evidence: Record<string, unknown>,
  clickedCountAtStart: number,
  stateChangedCountAtStart: number,
) {
  await pollNativeStatus<NativeStatus>(
    "the pressed notification's clicked report",
    (native) => parseRounds(native, "worker-notifications").filter((report) => report.step === "clicked").length > clickedCountAtStart,
    20_000,
    400,
  ).catch(() => null);
  await pollNativeStatus<NativeStatus>(
    "the idle transition's state-changed report",
    (native) => parseRounds(native, "worker-idle").filter((report) => report.step === "state-changed").length > stateChangedCountAtStart,
    10_000,
    400,
  ).catch(() => null);
  const after = await readNativeStatus<NativeStatus>();
  // The newest matching report is the post-injection one once the count
  // moved; without the move there is none, and the stale baseline reports
  // must not stand in for it.
  const clicked = parseRounds(after, "worker-notifications").filter((report) => report.step === "clicked");
  const stateChanged = parseRounds(after, "worker-idle").filter((report) => report.step === "state-changed");
  evidence.clickedReport = clicked.length > clickedCountAtStart ? clicked[clicked.length - 1] : null;
  evidence.stateChangedReport = stateChanged.length > stateChangedCountAtStart ? stateChanged[stateChanged.length - 1] : null;
}

// The press-wake measurement creates the zombie premise deterministically
// after all content/offscreen measurements have finished: a fixture-only
// control wedges the worker event loop while its channel stays open, the
// press becomes demand traffic after the freshness window, and the reports
// must arrive from the replacement generation. This measures the recovery
// ladder itself rather than depending on WebKit reproducing its race on cue.
function countWorkerLifecycleEntries(native: NativeStatus, kind: string): number {
  return (native.channelLog || []).filter(
    (entry) => entry.kind === kind && entry.role === "worker",
  ).length;
}

// The wedge must never straddle WebKit's lawful 30 s background-content
// unload. A generation wedged near +30 s of its life has its view torn
// down by the platform before the ladder's own kill — kill=false then
// leaves the busy-loop process surviving untorn, and every replacement
// boot silently fails in the surviving-client shape (round 6's recorded
// flake, reconstructed from the cumulative trace: passing executions
// pressed at generation age ~2.5 s, failing ones at ~30 s). Three shapes
// cover the same ladder without the race: a young generation is wedged
// directly and killed well before the cliff, a post-cliff corpse takes
// the wedge through probe/queue into the replacement the ladder boots,
// and a mid-life generation needs only its death waited out. The 30 s
// death is the measured platform behavior — extension API traffic never
// re-arms the one-shot unload timer — so the wait is exact rather than
// probabilistic, and a replacement generation appearing mid-wait
// re-evaluates as young through its own ticks.
function latestGenerationBirthMs(beacons: Array<Record<string, unknown>>): number | null {
  const tick = [...beacons].reverse().find((beacon) => beacon.kind === "worker-round-tick");
  return typeof tick?.workerStartedAt === "number" ? (tick.workerStartedAt as number) : null;
}

// Wedgable means the ladder's kill decision (~7 s after the wedge) cannot
// straddle the generation's +30 s unload: young generations are killed far
// before it, post-cliff corpses are already past it, and no observable
// generation leaves the wedge to its own path.
function generationIsWedgable(birthMs: number | null): boolean {
  if (birthMs == null) return true;
  const ageMs = Date.now() - birthMs;
  return ageMs < 18_000 || ageMs >= 33_000;
}

async function waitOutMidlifeGeneration() {
  const deadline = Date.now() + 20_000; // bounded: never stall the leg
  while (Date.now() < deadline) {
    if (generationIsWedgable(latestGenerationBirthMs(await readBeacons()))) return;
    await sleep(1_000);
  }
}

async function measurePressWake(evidence: Record<string, unknown>, extensionId: string, steps: Record<string, Record<string, unknown>>) {
  const centerId = `ext/${extensionId}/mybro-probe-press`;
  const statusAtStart = await readNativeStatus<NativeStatus>();
  const handshakeCountAtStart = countWorkerLifecycleEntries(statusAtStart, "handshake");
  const wedgeCountAtStart = channelCalls(statusAtStart, "worker-wedge-started").length;
  // The dead worker's stamp, for the restart comparison: any echo report
  // from before the press carries it.
  const priorStartedAt = (steps.create || {}).workerStartedAt ?? null;
  evidence.pressWorkerStartedAtBefore = priorStartedAt;

  await waitOutMidlifeGeneration();

  // Create the measured zombie shape deterministically: the fixture-only
  // control event wedges the worker event loop while its channel remains
  // open. Waiting past the broker's two-second freshness window then makes
  // the notification press a true demand probe. This replaces the previous
  // ninety-second wait for an incidental idle close, which could never
  // distinguish recovery evidence from timing luck — and became impossible
  // to interpret once the deferred-launch correction let healthy workers
  // stay alive.
  evidence.workerWedgeAccepted = await injectNative(
    () => Extensions!.testWedgeWorker!(extensionId),
    "wedgeError",
    evidence,
  );
  // The echo window covers both delivery shapes: direct into a live young
  // worker answers inside milliseconds, while the post-cliff shape crosses
  // the whole probe/zombie/replacement chain — ping silence, supervise,
  // boot, flush — measured at 6–9 s before the echo can post.
  evidence.workerWedgeStarted = await pollNativeStatus<NativeStatus>(
    "the probe worker's wedge-start echo",
    (native) => channelCalls(native, "worker-wedge-started").length > wedgeCountAtStart,
    15_000,
    200,
  ).then(() => true).catch(() => false);
  // WORKER_FRESHNESS is two seconds. The wedge echo is itself inbound worker
  // activity, so pressing only after this silence forces the notification
  // event down the demand-ping/zombie ladder rather than the fresh-channel
  // fast path.
  await sleep(2_400);

  const deathCountAtStart = countWorkerLifecycleEntries(statusAtStart, "disconnect");
  const deathSeen = countWorkerLifecycleEntries(await readNativeStatus<NativeStatus>(), "disconnect") > deathCountAtStart;
  evidence.workerDeathBeforePress = deathSeen;
  // Baseline counts, not contents: the run's earlier phases emit their own
  // state-changed reports (the boot-time ambient "active" most of all), and
  // a whole-log search then harvests a stale report stamped by a dead
  // generation — the false-failure shape where the replacement's correct
  // report existed but the stale one was read first.
  const reportBaseline = await readNativeStatus<NativeStatus>();
  const clickedCountAtStart = parseRounds(reportBaseline, "worker-notifications").filter((report) => report.step === "clicked").length;
  const stateChangedCountAtStart = parseRounds(reportBaseline, "worker-idle").filter((report) => report.step === "state-changed").length;
  evidence.pressAccepted = await injectNative(() => Extensions!.testNotificationPress(centerId), "pressError", evidence);
  evidence.idleEmitAccepted = await injectNative(() => Extensions!.testIdleEmit(extensionId, "idle"), "idleEmitError", evidence);
  await harvestPressWakeReports(evidence, clickedCountAtStart, stateChangedCountAtStart);
  const handshakeCountAfter = countWorkerLifecycleEntries(
    await readNativeStatus<NativeStatus>(),
    "handshake",
  );
  evidence.workerHandshakesBeforePress = handshakeCountAtStart;
  evidence.workerHandshakesAfterPress = handshakeCountAfter;
  evidence.workerRecoveryObserved = handshakeCountAfter > handshakeCountAtStart;
  console.log("CHROMEWEBEXT PRESSWAKE " + JSON.stringify(pressWakeSummary(evidence, deathSeen, priorStartedAt)));
}

function pressWakeSummary(
  evidence: Record<string, unknown>,
  deathSeen: boolean,
  priorStartedAt: unknown,
): Record<string, unknown> {
  return {
    deathSeen,
    wedgeAccepted: evidence.workerWedgeAccepted === true,
    wedgeStarted: evidence.workerWedgeStarted === true,
    pressed: evidence.pressAccepted === true,
    idleEmitted: evidence.idleEmitAccepted === true,
    workerRecoveryObserved: evidence.workerRecoveryObserved === true,
    handshakes: [evidence.workerHandshakesBeforePress ?? null, evidence.workerHandshakesAfterPress ?? null],
    clicked: orNull(evidence.clickedReport),
    stateChanged: orNull(evidence.stateChangedReport),
    workerStartedAtBefore: orNull(priorStartedAt),
  };
}

// Idle measurement (M7): the query answers evidence the machine-driven
// comparison (the huge interval modulating to "active" is the deterministic
// proof the idle clock really drives it — no harness machine is eleven days
// idle), and the watch's own registration surfaces in the press-wake leg.
async function measureIdle(evidence: Record<string, unknown>) {
  status.set("CHROMEWEBEXT measuring-idle");
  await pollForWorkerEchoes("worker-idle", 20_000);
  const native = await readNativeStatus<NativeStatus>();
  const steps = harvestSteps(native, "worker-idle", "state-changed");
  evidence.idleSteps = steps;
  evidence.idleQueryMeasurements = (native.channelLog || [])
    .filter((entry) => entry.kind === "idle-query")
    .map((entry) => ({
      interval: entry.interval,
      state: entry.state,
      idleSeconds: entry.idleSeconds,
      screenLocked: entry.screenLocked,
      atMs: entry.atMs,
    }));
  evidence.machineIdleSeconds = orNull(native.idleSeconds);
  evidence.machineScreenLocked = orNull(native.screenLocked);
  console.log("CHROMEWEBEXT IDLE " + JSON.stringify(idleSummary(steps, evidence)));
}

function idleSummary(steps: Record<string, Record<string, unknown>>, evidence: Record<string, unknown>) {
  return {
    steps: Object.keys(steps).sort(),
    presence: orNull(steps.presence),
    query: orNull(steps.query),
    queryHuge: orNull(steps["query-huge"]),
    machineIdleSeconds: orNull(evidence.machineIdleSeconds),
    machineScreenLocked: orNull(evidence.machineScreenLocked),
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

function contentPortReplyProblems(replies: Array<Record<string, unknown>>): string[] {
  const problems: string[] = [];
  check(problems, replies.length === 2, `content port: expected exactly two replies, got ${replies.length}: ${JSON.stringify(replies)}`);
  if (replies.length === 0) return problems;
  check(problems, replies[0]?.replyTo === 1 && replies[0]?.times === 1, `content port: first reply is not exactly-once n=1: ${JSON.stringify(replies[0])}`);
  if (replies.length < 2) return problems;
  check(problems, replies[1]?.replyTo === 2 && replies[1]?.times === 1, `content port: second reply is not exactly-once n=2: ${JSON.stringify(replies[1])}`);
  return problems;
}

function contentSenderProblems(senderBeacon: Record<string, unknown> | null): string[] {
  const problems: string[] = [];
  if (!senderBeacon) {
    return ["content port: the worker-side sender-shape report never arrived"];
  }
  const sender = (senderBeacon.sender || {}) as Record<string, unknown>;
  check(problems, sender.present === true, `content port: worker port sender missing: ${JSON.stringify(sender)}`);
  check(problems, typeof sender.tabId === "number", `content port: sender.tab.id missing or nonnumeric: ${JSON.stringify(sender)}`);
  check(problems, typeof sender.frameId === "number", `content port: sender.frameId missing or nonnumeric: ${JSON.stringify(sender)}`);
  check(problems, typeof sender.id === "string" && sender.id.length > 0, `content port: sender.id missing: ${JSON.stringify(sender)}`);
  return problems;
}

function contentPokeProblems(poke: Record<string, unknown> | null): string[] {
  if (!poke) return ["content sendMessage: the worker poke never returned"];
  const problems: string[] = [];
  check(problems, poke.pong === true, `content sendMessage: worker poke did not answer pong: ${JSON.stringify(poke)}`);
  return problems;
}

function contentPortProblems(evidence: Record<string, unknown>): string[] {
  const summary = evidence.contentPortSummary as Record<string, unknown> | null;
  const problems = !summary
    ? [`content port: summary never arrived: ${String(evidence.contentPortError || "no error captured")}`]
    : (() => {
        const replies = Array.isArray(summary.replies) ? summary.replies as Array<Record<string, unknown>> : [];
        const portProblems = contentPortReplyProblems(replies)
          .concat(contentSenderProblems((evidence.workerContentSender || null) as Record<string, unknown> | null));
        const kinds = (evidence.contentPortBeaconKinds || []) as unknown[];
        check(portProblems, !kinds.includes("content-port-connect-threw"), "content port: connect threw in the content script");
        check(portProblems, !kinds.includes("content-port-disconnect"), "content port: disconnected inside the measurement window");
        return portProblems;
      })();
  return problems.concat(contentPokeProblems((evidence.contentPoke || null) as Record<string, unknown> | null));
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

// Idle gating (M7), machine-relative by construction: the honest predicate
// is consistency between the native HID clock reading and the worker's two
// query answers, not any fixed state — the harness machine may be active or
// minutes-deep idle when the probe runs. The deterministic leg is the
// interval modulation: whenever the machine's idle seconds sit inside the
// 15–999999 window, the two queries MUST disagree, proving the comparison
// is real; outside it they must agree in the direction the clock dictates.
// Branchless assertion-collecting: the helpers below stay linear sequences
// of these calls, so the harness's validation logic carries no cyclomatic
// weight of its own — each check is one fact, stated once.
function check(problems: string[], condition: boolean, message: string) {
  if (!condition) problems.push(message);
}

// The one place null-defaulting branches: evidence lines keep explicit
// nulls for absent values while every summary call site stays branchless.
function orNull<T>(value: T): T | null {
  return value ?? null;
}

function idlePresenceProblem(presence: Record<string, unknown>): string[] {
  const problems: string[] = [];
  check(problems, presence.type === "object", `idle: namespace absent: ${JSON.stringify(presence)}`);
  check(problems, presence.queryType === "function", `idle: queryState is ${String(presence.queryType)}, not a function`);
  check(problems, presence.onStateType === "function", `idle: onStateChanged is ${String(presence.onStateType)}, not a function`);
  return problems;
}

function idleAnswerProblem(interval: number, step: Record<string, unknown>): string[] {
  const problems: string[] = [];
  check(problems, step.lastError == null, `idle: query(${interval}) errored: ${JSON.stringify(step)}`);
  check(problems, typeof step.state === "string", `idle: query(${interval}) never answered: ${JSON.stringify(step)}`);
  return problems;
}

// Finds the browser-owned measurement emitted inside the exact native query
// whose public answer the worker reported. The worker report is harvested
// minutes later, so a harvest-time machine clock cannot validate it; the
// same-moment native measurement can. Two seconds is only clock-correlation
// tolerance across the channel, not semantic slack in the idle threshold.
function idleMeasurementFor(
  measurements: Array<Record<string, unknown>>,
  step: Record<string, unknown>,
  interval: number,
): Record<string, unknown> | null {
  let best: Record<string, unknown> | null = null;
  let bestDelta = Number.POSITIVE_INFINITY;
  for (const measurement of measurements) {
    if (measurement.interval !== interval || typeof measurement.atMs !== "number" || typeof step.at !== "number") continue;
    const delta = Math.abs(measurement.atMs - step.at);
    if (delta < bestDelta) {
      best = measurement;
      bestDelta = delta;
    }
  }
  return bestDelta <= 2_000 ? best : null;
}

// One interval's answer held against the machine inputs read inside that
// same query — the machine-relative heart of the gate, so the comparison is
// provably real whichever state the harness machine happens to be in.
function idleClockProblem(
  interval: number,
  step: Record<string, unknown>,
  measurement: Record<string, unknown> | null,
): string[] {
  const problems: string[] = [];
  check(problems, measurement != null, `idle: query(${interval}) has no same-moment native measurement — consistency unverifiable`);
  if (!measurement) return problems;
  const idle = measurement.idleSeconds;
  const locked = measurement.screenLocked === true;
  const expected = locked ? "locked" : (typeof idle === "number" && idle >= interval ? "idle" : "active");
  check(problems, measurement.state === expected, `idle: query(${interval}) native answer ${String(measurement.state)} but the same-moment clock read ${String(idle)}s locked=${locked} — expected ${expected}`);
  check(problems, step.state === measurement.state, `idle: query(${interval}) worker saw ${String(step.state)} while native answered ${String(measurement.state)}`);
  return problems;
}

function idleProblems(evidence: Record<string, unknown>): string[] {
  const steps = (evidence.idleSteps || {}) as Record<string, Record<string, unknown>>;
  if (Object.keys(steps).length === 0) {
    return evidence.idleError ? [] : ["idle: the worker measurement sequence never reported"];
  }
  const query = steps.query || {};
  const queryHuge = steps["query-huge"] || {};
  const measurements = (evidence.idleQueryMeasurements || []) as Array<Record<string, unknown>>;
  const machine = evidence.machineIdleSeconds as number | null;
  const problems = idlePresenceProblem(steps.presence || {})
    .concat(idleAnswerProblem(15, query))
    .concat(idleAnswerProblem(999999, queryHuge));
  check(problems, machine != null, "idle: the native machine idle-seconds diagnostic never reported");
  return problems
    .concat(idleClockProblem(15, query, idleMeasurementFor(measurements, query, 15)))
    .concat(idleClockProblem(999999, queryHuge, idleMeasurementFor(measurements, queryHuge, 999999)));
}

function notificationCreateProblem(create: Record<string, unknown>): string[] {
  const problems: string[] = [];
  check(problems, create.idType === "string", `notifications: create id typed ${String(create.idType)}: ${JSON.stringify(create)}`);
  check(problems, create.idNonempty === true, `notifications: create id empty: ${JSON.stringify(create)}`);
  check(problems, create.lastError == null, `notifications: create errored: ${JSON.stringify(create)}`);
  return problems;
}

function notificationGetAllProblem(getAll: Record<string, unknown>): string[] {
  const problems: string[] = [];
  check(problems, getAll.hasMine === true, `notifications: getAll lacks the created id: ${JSON.stringify(getAll)}`);
  check(problems, getAll.title === "probe", `notifications: getAll title wrong: ${JSON.stringify(getAll)}`);
  return problems;
}

function notificationClearProblem(clear: Record<string, unknown>): string[] {
  const problems: string[] = [];
  check(problems, clear.wasCleared === true, `notifications: clear did not report true for an existing id: ${JSON.stringify(clear)}`);
  return problems;
}

function notificationProblems(evidence: Record<string, unknown>): string[] {
  const steps = (evidence.notificationSteps || {}) as Record<string, Record<string, unknown>>;
  if (Object.keys(steps).length === 0) {
    return evidence.notificationError ? [] : ["notifications: the worker measurement sequence never reported"];
  }
  const problems = notificationCreateProblem(steps.create || {})
    .concat(notificationGetAllProblem(steps.getAll || {}))
    .concat(notificationClearProblem(steps.clear || {}));
  check(problems, steps["press-target-posted"] != null, "notifications: the press target never posted — the press-wake leg cannot run");
  return problems;
}

function pressWakePremiseProblems(evidence: Record<string, unknown>): string[] {
  const problems: string[] = [];
  // The premise is now exact rather than incidental: the fixture wedge echo
  // proves the worker consumed the control and entered the busy loop with
  // its channel still open, and the post-press handshake proves the demand
  // ladder replaced that unresponsive generation. Without both, the clicked
  // reports say nothing about zombie recovery.
  check(problems, evidence.workerWedgeAccepted === true, `press-wake: the wedge control was not accepted: ${String(evidence.wedgeError ?? "returned false")}`);
  check(problems, evidence.workerWedgeStarted === true, "press-wake: the worker never confirmed the wedge — the zombie premise is absent");
  check(problems, evidence.workerRecoveryObserved === true, "press-wake: no post-press worker recovery generation was observed — the zombie ladder did not run");
  check(problems, evidence.pressAccepted === true, `press-wake: the press injection was not accepted: ${String(evidence.pressError ?? "returned false")}`);
  check(problems, evidence.idleEmitAccepted === true, `press-wake: the idle emit was not accepted: ${String(evidence.idleEmitError ?? "returned false")}`);
  return problems;
}

// One arrival report held against its expectation — the clicked and the
// state-changed legs share this exact shape, differing only in the field
// and the words: arrival past death is the wake evidence, the payload field
// proves the right event carried it.
function wakeArrivalProblem(
  report: Record<string, unknown> | null,
  field: string,
  expected: unknown,
  broken: string,
): string[] {
  const problems: string[] = [];
  check(problems, report != null, `press-wake: ${broken} — the wake path is broken`);
  if (report == null) return problems;
  check(problems, report[field] === expected, `press-wake: the report carried wrong ${field}: ${JSON.stringify(report)}`);
  return problems;
}

function pressWakeProblems(evidence: Record<string, unknown>): string[] {
  return pressWakePremiseProblems(evidence)
    .concat(wakeArrivalProblem(
      evidence.clickedReport as Record<string, unknown> | null,
      "notificationId",
      "mybro-probe-press",
      "the pressed notification's clicked report never arrived",
    ))
    .concat(wakeArrivalProblem(
      evidence.stateChangedReport as Record<string, unknown> | null,
      "state",
      "idle",
      "the idle transition's state-changed report never arrived",
    ));
}

function collectProblems(evidence: Record<string, unknown>): string[] {
  const workerFacts = (evidence.workerFacts || {}) as Record<string, unknown>;
  const problems: string[] = [];
  assertContextFacts(workerFacts, "worker", problems);
  const roundtrip = evidence.workerRoundtrip as Record<string, unknown> | null;
  return problems
    .concat(roundtripProblems(roundtrip))
    .concat(contentProblems((evidence.contentFacts || {}) as Record<string, unknown>))
    .concat(contentPortProblems(evidence))
    .concat(messagingProblems(evidence))
    .concat(lifetimeProblems(evidence))
    .concat(offscreenProblems(evidence))
    .concat(idleProblems(evidence))
    .concat(notificationProblems(evidence))
    .concat(pressWakeProblems(evidence))
    .concat(pageProblems(evidence))
    .concat(popupProblems(evidence));
}

// The worker idle-closes at 20 s of silence (shim-reported, broker-closed)
// and the +45 s reconnect must therefore wake a fresh worker that answers —
// Chrome's shape. The black-hole measurement this replaces is annex-recorded:
// without the close the channel outlived the worker and sends black-holed
// with neither errors nor listener fires.
function lifetimeReplyProblems(evidence: Record<string, unknown>, reports: Record<string, Record<string, unknown>>): string[] {
  if (reports["lifetime-reply"]) return [];
  // Killing the zombie background webview measurably kills every extension
  // page sharing that web content process (the popup re-handshakes after the
  // same kill), so the opener's report is not a valid wake oracle in that
  // shape. Require the stricter worker-side chain instead: recovery really
  // killed, and the exact lifetime port produced a reply-shaped worker call.
  // Without a measured kill the opener receipt requirement stays unchanged.
  const collateralWakeProven = evidence.lifetimeKillRecoveryObserved === true
    && evidence.lifetimeWorkerReplyObserved === true;
  return collateralWakeProven
    ? []
    : ["worker lifetime: the +45 s reconnect never answered — the wake path is broken"];
}

function lifetimeProblems(evidence: Record<string, unknown>): string[] {
  const reports = (evidence.lifetimeReports || {}) as Record<string, Record<string, unknown>>;
  if (Object.keys(reports).length === 0) {
    return evidence.lifetimeError
      ? [] // the phase never ran — an earlier failure already gates
      : ["worker lifetime: no lifetime reports reached the channel log"];
  }
  return lifetimeReplyProblems(evidence, reports).concat(messageWakeProblems(reports));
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

// The webnav differential evidence, distilled whole because PASS never
// carries the raw log: every worker-webnav echo reduced to its
// scheme/event/shape keys, so whether http(s) navigations fire is standing
// evidence rather than a per-run excavation.
function distillWebnavEvents(channelLog: { kind?: string; params?: string }[]): unknown[] {
  return channelLog
    .filter((entry) => entry.kind === "call" && (entry.params || "").includes("worker-webnav"))
    .map((entry) => {
      try {
        const params = JSON.parse(entry.params || "{}") as Record<string, unknown>;
        return {
          kind: params.kind,
          step: params.step,
          urlScheme: params.urlScheme,
          transitionType: params.transitionType,
          frameId: params.frameId,
        };
      } catch {
        return { parseError: true };
      }
    });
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
    await measureIdle(evidence);
    await measureNotifications(evidence, record.id);
    await measureBeacons(evidence);

    const problems = collectProblems(evidence);
    evidence.problems = problems;
    const finalNative = await readNativeStatus<NativeStatus>();
    evidence.channelLogSize = (finalNative.channelLog || []).length;
    evidence.deferredLaunchPrepare = (finalNative as { deferredLaunchPrepare?: unknown }).deferredLaunchPrepare ?? null;
    evidence.webnavEvents = distillWebnavEvents(finalNative.channelLog || []);
    // The webExtensionController association of every registered tab decides
    // whether WebKit can generate webNavigation events for it at all (the
    // webprocess reporting proxy exists only for pages created with the
    // association), so it belongs in the standing evidence rather than the
    // failure-only capture.
    evidence.tabDiagnostics = (finalNative as { tabs?: unknown }).tabs;
    reportOutcome(evidence, problems);
  } catch (error) {
    await reportFailure(evidence, error);
  }
}

function reportOutcome(evidence: Record<string, unknown>, problems: string[]) {
  // The test runner's output capture truncates any single rendered text near
  // four thousand characters, and the evidence JSON is far larger — whole
  // measurements were invisible in every harvested run log until they were
  // split. Chunked emission keeps every byte on disk; analysis reassembles
  // by stripping the prefix and concatenating in index order.
  const serialized = JSON.stringify(evidence);
  const chunkSize = 3000;
  const chunks: string[] = [];
  for (let offset = 0; offset < serialized.length; offset += chunkSize) {
    chunks.push(serialized.slice(offset, offset + chunkSize));
  }
  chunks.forEach((chunk, index) => {
    console.log(`CHROMEWEBEXT DETAILS[${index}/${chunks.length}] ${chunk}`);
  });
  console.log(`CHROMEWEBEXT DETAILS-END chunks=${chunks.length} bytes=${serialized.length}`);
  details.set(`CHROMEWEBEXT DETAILS chunks=${chunks.length} bytes=${serialized.length}`);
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
