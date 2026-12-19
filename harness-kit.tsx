// Shared scaffolding for the real-macOS evidence harnesses: pure helpers,
// native-status polling, the seeded single-window tab layout and the
// status/details shell. A harness file keeps only what is unique to its
// measurement; new harnesses build on this kit instead of copying it.
import { Text, View, type JSX } from "nsh";
import * as MyBroNative from "mybro-native";
import { panelKey, spaces, tabs, type TabEntity } from "./src/state";
import { activateTab } from "./src/store";
import { ensureMainBrowserWindow } from "./src/windows";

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
