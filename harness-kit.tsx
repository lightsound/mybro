// Shared scaffolding for the real-macOS evidence harnesses: pure helpers,
// native-status polling, the seeded single-window tab layout and the
// status/details shell. A harness file keeps only what is unique to its
// measurement; new harnesses build on this kit instead of copying it.
import { mount, signal, Text, View, type JSX } from "nsh";
import { Window } from "nsh/desktop";
import * as MyBroNative from "mybro-native";
import { initExtensionTabCreation, setExtensionConsentPresenter, type ConsentPlan } from "./src/extensions";
import { ViewportPanel } from "./src/panels/viewport";
import { MyBroWebView } from "./src/panels/mybro-webview";
import { webRefs } from "./src/webrefs";
import { panelKey, spaces, tabs, type TabEntity } from "./src/state";
import { activateTab, extensionTabCreationToken, focusedActiveTabId } from "./src/store";
import { ensureMainBrowserWindow } from "./src/windows";

// The record shape every extension harness reads back from `list()`, and
// the channel-log entry shape the census helpers group. Keeping them here
// is the anti-copying rule for harnesses: each new measurement harness
// imports rather than duplicating.
export type ExtensionRecordLike = {
  id: string;
  version: string;
  enabled: boolean;
  loadError?: string | null;
  route?: string;
  chromeId?: string | null;
};

export type ChannelLogEntry = {
  kind?: string;
  extensionId?: string | null;
  namespace?: string;
  method?: string;
  role?: string | null;
  params?: string;
  interval?: number;
  state?: string;
  idleSeconds?: number;
  screenLocked?: boolean;
  atMs?: number;
  phase?: string;
};

// The native status shape every channel-census harness reads: phase and
// detail come from the fixture, the log is the observability backbone.
// Harness-specific extras ride the index signature.
export type NativeChannelStatus = {
  phase?: string;
  detail?: string;
  loadedIds?: string[];
  channelLog?: ChannelLogEntry[];
  chromeProbeCrx?: string | null;
  contextErrorCensus?: Record<string, unknown>;
  [key: string]: unknown;
};

// The surface of the native Extensions module the harnesses script. Shared
// so a harness file never re-declares it.
export type ExtensionsModule = {
  testStatus(): Promise<string>;
  list(): Promise<ExtensionRecordLike[]>;
  actionStates(): Promise<string>;
  performAction(id: string, x: number, y: number, width: number, height: number): Promise<void>;
  testOrderWindowFront(): Promise<void>;
  testNotificationPress?(centerId: string): Promise<boolean>;
  testDeliveredNotifications?(): Promise<string>;
  testIdleEmit?(extensionId: string, state: string): Promise<boolean>;
  testWedgeWorker?(extensionId: string): Promise<boolean>;
};

type ExtensionsLike = {
  testStatus(): Promise<string>;
};

const Extensions = (MyBroNative as unknown as { Extensions?: ExtensionsLike }).Extensions;

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 600);
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export async function readNativeStatus<T extends object>(): Promise<T> {
  if (!Extensions) throw new Error("fixture diagnostics module is not registered");
  return JSON.parse(await Extensions.testStatus()) as T;
}

// The generic measurement loop every harness poll stands on: produce a
// value, stop when the predicate likes it or the deadline passes, and hand
// back whatever the last production was — timeout policy belongs to callers.
export async function pollUntil<T>(
  produce: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs: number,
  intervalMs = 100,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await produce();
    if (predicate(value)) return value;
    if (Date.now() >= deadline) return value;
    await sleep(intervalMs);
  }
}

// A transient status failure is not the measurement: it is recorded into
// the produced state so a timeout report surfaces it, exactly like a state
// that never converges.
async function readStatusSafely<T extends { phase?: string; detail?: string }>(): Promise<T> {
  try {
    return await readNativeStatus<T>();
  } catch (error) {
    return { phase: "status-error", detail: errorMessage(error) } as T;
  }
}

// Polls the native fixture status; throws with the last-seen state when the
// deadline passes without the predicate converging.
export async function pollNativeStatus<T extends { phase?: string; detail?: string }>(
  label: string,
  predicate: (status: T) => boolean,
  timeoutMs: number,
  intervalMs = 100,
): Promise<T> {
  const final = await pollUntil(readStatusSafely<T>, predicate, timeoutMs, intervalMs);
  if (predicate(final)) return final;
  throw new Error(`timed out waiting for ${label}: ${JSON.stringify(final)}`);
}

// The failure-path companion of readNativeStatus: when the run itself is
// already broken, the debug snapshot must never throw a second time.
export async function captureNativeDebug<T extends object>(): Promise<T | { error: string }> {
  try {
    return await readNativeStatus<T>();
  } catch (error) {
    return { error: errorMessage(error) };
  }
}

function makeHarnessTabEntity(id: string, order: number): TabEntity {
  return {
    id,
    url: "",
    title: "",
    kind: "normal",
    spaceId: "s1",
    sleeping: false,
    scrollY: 0,
    lastActiveAt: order,
    order,
    favicon: "",
  };
}

// Seeds the single-window browser model every real-macOS harness stands on:
// one space, one centered tab group, one entity per given tab id, ordered by
// position. Returns the ensured main window; activation goes through the
// production verb so MRU state is honest.
export function seedHarnessWindow(tabIds: string[]) {
  const main = ensureMainBrowserWindow();
  tabs.set(
    Object.fromEntries(tabIds.map((id, index) => [id, makeHarnessTabEntity(id, index + 1)])),
  );
  spaces.set([{ id: "s1", name: "Main", icon: "🏠" }]);
  main.activeSpaceId.set("s1");
  main.layout.set({
    center: {
      type: "split",
      id: 1,
      axis: "horizontal",
      children: [
        {
          type: "tabs",
          id: 2,
          panels: tabIds.map((id) => panelKey(id)),
          activeIndex: 0,
        },
      ],
      sizes: [null],
    },
    left: { layout: null, size: 0, open: false },
    right: { layout: null, size: 0, open: false },
    bottom: { layout: null, size: 0, open: false },
  } as never);
  main.focusedGroupId.set(2);
  activateTab(tabIds[0], "main");
  return main;
}

// The shared harness chrome: a status line and a details line above the
// measured webview surface, which only appears once `visible` so the tab
// model is seeded before any webview mounts. `headerExtra` carries
// harness-specific extra lines (the restart sentinel, phase markers).
export function HarnessShell(props: {
  status: () => string;
  details: () => string;
  visible: () => boolean;
  headerExtra?: JSX.Element;
  children?: JSX.Element;
}) {
  return (
    <View style={{ flex: 1, backgroundColor: "#ffffff" }}>
      <View style={{ height: 48, padding: 4 }}>
        <Text testID="status">{props.status()}</Text>
        {props.headerExtra}
        <Text testID="details" style={{ fontSize: 9 }}>{props.details()}</Text>
      </View>
      <If when={props.visible()}>
        {props.children}
      </If>
    </View>
  );
}

// Scripts the extension consent presenter to accept everything while
// collecting the plans as evidence: the consent request itself is prime
// measurement — exactly what the extension asks the user for.
export function scriptedConsent(collect: ConsentPlan[]) {
  setExtensionConsentPresenter(async (plan) => {
    collect.push(plan);
    return true;
  });
}

// One extension-created tab as the harness mounts it. Production mounts it
// through the window's dock layout, which the single-tab harness shell does
// not render; without a mount the webview never exists and the token-parked
// tabs.create completion could only fail closed into its timeout, so the
// harness would measure its own limitation rather than the feature. The
// bare webview is the honest minimum: registration — and with it the
// completion — follows the exact production path.
function ExtensionTabMount(props: { tabId: string }) {
  const ent = () => tabs()[props.tabId];
  return (
    <View style={{ width: 2, height: 2 }}>
      <MyBroWebView
        testID={`extension-created-${props.tabId}`}
        src={ent()?.url || "about:blank"}
        browserActive={focusedActiveTabId("main") === props.tabId}
        browserOrder={ent()?.order ?? Number.MAX_SAFE_INTEGER}
        browserCreationToken={extensionTabCreationToken(props.tabId)}
      />
    </View>
  );
}

// The mount boilerplate every single-tab measurement harness shares: seed
// the one-window tab model, reveal the webview surface once seeded, start
// the measurement the first time the tab's webview exists, and mount the
// window. `renderExtra` lets a harness add its own surface below the tab
// viewport (the chrome harness's extension-page webview).
export function mountTabHarness(options: {
  tabId: string;
  title: string;
  status: { (): string };
  details: { (): string };
  visible: { (): boolean };
  setVisible: (value: boolean) => void;
  run: () => Promise<void>;
  renderExtra?: () => JSX.Element;
}) {
  const harnessWindow = seedHarnessWindow([options.tabId]);
  // The shell half of extension-driven tab creation: the listener turns
  // WebKit's parked requests into real tabs, and every tab carrying a
  // creation token gets the bare mount its correlation completes through.
  initExtensionTabCreation();
  const extensionTabs = signal<string[]>([]);
  setInterval(() => {
    const tracked = extensionTabs();
    const additions = Object.keys(tabs()).filter(
      (id) => extensionTabCreationToken(id) !== undefined && !tracked.includes(id),
    );
    if (additions.length) extensionTabs.set([...tracked, ...additions]);
  }, 250);
  setTimeout(() => options.setVisible(true), 250);

  let started = false;
  function maybeStart() {
    if (started) return;
    if (!webRefs.has(options.tabId)) return;
    started = true;
    setTimeout(() => void options.run(), 100);
  }

  setInterval(maybeStart, 200);

  mount(() => (
    <Window id="main" title={options.title} defaultSize={{ width: 720, height: 480 }}>
      <HarnessShell status={options.status} details={options.details} visible={options.visible}>
        <View style={{ flex: 1 }}>
          <ViewportPanel tabId={options.tabId} window={harnessWindow} />
        </View>
        {options.renderExtra ? options.renderExtra() : null}
        <Each of={extensionTabs()}>{(id) => <ExtensionTabMount tabId={id()} />}</Each>
      </HarnessShell>
    </Window>
  ));
}
