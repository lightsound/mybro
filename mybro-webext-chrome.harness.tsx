// Round-2 chrome-route evidence harness: installs the shim-probe CRX through
// the production chrome route and harvests what the magic channel and the
// loopback beacons prove about shim injection in every extension context.
// Driven by mybro-webext-chrome.test.sh, which packs the CRX, runs the
// beacon server on 127.0.0.1:18082 and exports the fixture environment.
import { mount, signal, View } from "nsh";
import { Window } from "nsh/desktop";
import * as MyBroNative from "mybro-native";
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

type ExtensionsModule = {
  testStatus(): Promise<string>;
  list(): Promise<ExtensionRecordLike[]>;
};

const Extensions = (MyBroNative as unknown as { Extensions?: ExtensionsModule }).Extensions;

const ORIGIN = "http://127.0.0.1:18082";
const TARGET_PATH = "/probe-target";
const TAB_ID = "chrome-probe-tab";

const status = signal("CHROMEWEBEXT booting");
const details = signal("");
const webviewsVisible = signal(false);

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

// Phase 4: the extension page. Advisory only: hosting the page needs the
// per-context webViewConfiguration swap (documented WebKit contract), which
// is M4 scope — the measurement is recorded, never asserted here.
async function measureExtensionPage(evidence: Record<string, unknown>, record: ExtensionRecordLike) {
  status.set("CHROMEWEBEXT navigating-extension-page");
  const web = webRefs.get(TAB_ID);
  assert(web, "the probe tab webview is missing");
  web.load({ src: `webkit-extension://${record.id}/probe-page.html` });
  await pollNativeStatus<NativeStatus>(
    "the extension-page echo chain",
    (native) => channelCalls(native, "page-roundtrip").length > 0,
    8_000,
    200,
  ).catch((error) => {
    evidence.pageEchoError = errorMessage(error);
    return null;
  });
  const pageNative = await readNativeStatus<NativeStatus>();
  evidence.pageFacts = factsOf(channelCalls(pageNative, "page-facts")[0] || {});
  try {
    evidence.pageInside = await web.evaluate(
      `JSON.stringify({
        href: location.href,
        title: document.title,
        readyState: document.readyState,
        shim: !!globalThis.__mybroShimCore,
        shimEntry: globalThis.__mybroShimCore ? {
          worker: !!globalThis.__mybroShimCore.workerEntry,
          page: !!globalThis.__mybroShimCore.pageEntry,
          content: !!globalThis.__mybroShimCore.contentEntry,
        } : null,
        connectNative: typeof chrome !== "undefined" && chrome.runtime ? typeof chrome.runtime.connectNative : "no-runtime",
        ua: navigator.userAgent,
      })`,
      { timeout: 4000 },
    );
  } catch (error) {
    evidence.pageInsideError = String(error);
  }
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

function collectProblems(evidence: Record<string, unknown>): string[] {
  const workerFacts = (evidence.workerFacts || {}) as Record<string, unknown>;
  const problems: string[] = [];
  assertContextFacts(workerFacts, "worker", problems);
  const roundtrip = evidence.workerRoundtrip as Record<string, unknown> | null;
  return problems
    .concat(roundtripProblems(roundtrip))
    .concat(contentProblems((evidence.contentFacts || {}) as Record<string, unknown>));
}

async function run() {
  const evidence: Record<string, unknown> = {};
  try {
    const record = await installProbe(evidence);
    if (!record) return;
    await measureWorker(evidence);
    await measureContent(evidence);
    await measureExtensionPage(evidence, record);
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
    </HarnessShell>
  );
}

setInterval(maybeStart, 200);

mount(() => (
  <Window id="main" title="mybro chrome-route round-2 harness" defaultSize={{ width: 720, height: 480 }}>
    <Harness />
  </Window>
));
