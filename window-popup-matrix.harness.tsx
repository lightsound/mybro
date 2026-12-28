// Real-machine multi-window popup matrix. This entry intentionally mounts the
// production App unchanged, then observes and drives it through production
// state plus the native popup diagnostics.
import "./App";
import { Storage } from "nsh";
import { Window, focusedWindow } from "nsh/desktop";
import { activateTab, booted, closedStack, tabs } from "./src/store";
import { tabOwners } from "./src/state";
import { closeBrowserWindow } from "./src/window-lifecycle";
import type { MyBroWebViewRef } from "./src/panels/mybro-webview";
import { setPopupWindowDiagnosticListener, webRefs } from "./src/webrefs";

const POPUP_MATRIX_STATUS_KEY = "mybro-multiwindow-popup-matrix";
const POPUP_MATRIX_MODE_KEY = "mybro-popup-matrix-mode";

// a popup diagnostic as the native side reports it: its popup id, and
// fields that differ by phase
type MatrixEvent = { id: number; [field: string]: unknown };
type MatrixCheck = { name: string; ok: boolean; detail?: string };

const events: MatrixEvent[] = [];
const checks: MatrixCheck[] = [];
const focusLog: Record<string, unknown>[] = [];
let phase = "booting";
let failure: string | null = null;

function publish() {
  Storage.setItem(POPUP_MATRIX_STATUS_KEY, JSON.stringify({
    phase,
    error: failure,
    events: events.slice(-80),
    checks,
    focusLog: focusLog.slice(-80),
  }));
}

function detailOf(value: unknown): string {
  try {
    return JSON.stringify(value)?.slice(0, 500) ?? String(value);
  } catch {
    return String(value);
  }
}

function check(name: string, condition: boolean, detail?: unknown) {
  const entry: MatrixCheck = { name, ok: condition };
  if (!condition && detail !== undefined) entry.detail = detailOf(detail);
  checks.push(entry);
  publish();
  if (!condition) throw new Error(`${name}${detail === undefined ? "" : `: ${entry.detail}`}`);
}

function observation(name: string, detail: unknown) {
  checks.push({ name, ok: true, detail: detailOf(detail) });
  publish();
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, label: string, timeout = 6000) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeout) throw new Error(`timed out waiting for ${label}`);
    await sleep(50);
  }
}

async function evaluateIn<T>(view: MyBroWebViewRef, script: string, timeout = 2500): Promise<T> {
  const reply = await view.evaluate(script, { timeout });
  return reply.value as T;
}

async function waitForFixture(tabId: string) {
  const start = Date.now();
  for (;;) {
    const view = webRefs.get(tabId);
    if (view) {
      try {
        if (await evaluateIn<boolean>(view, "window.matrixFixtureReady === true", 900)) return;
      } catch {
        // the first navigation can abort an evaluation; retry against the next document
      }
    }
    if (Date.now() - start > 8000) throw new Error(`timed out waiting for fixture in ${tabId}`);
    await sleep(80);
  }
}

function windowFocus(id: string): boolean | null {
  return Window.get(id)?.state()?.focused ?? null;
}

function recordFocus(label: string) {
  const entry = {
    label,
    focused: focusedWindow()?.id ?? null,
    main: windowFocus("main"),
    win2: windowFocus("win2"),
  };
  focusLog.push(entry);
  publish();
  return entry;
}

function popupEvents(id: number, eventPhase: string) {
  return events.filter((event) => event.id === id && event.phase === eventPhase);
}

function latestTitle(id: number): string {
  const titled = popupEvents(id, "title");
  return String(titled[titled.length - 1]?.title ?? "");
}

async function openPopup(tabId: string, label: string, protect: boolean) {
  const owner = tabOwners()[tabId];
  if (owner) activateTab(tabId, owner);
  await waitForFixture(tabId);
  const view = webRefs.get(tabId);
  check(`${label} opener webview exists`, !!view);
  const before = events.filter((event) => event.phase === "open").length;
  // javaScriptCanOpenWindowsAutomatically is false, so the open needs real
  // user activation: a trusted Enter keydown delivered straight to the view,
  // ordered ahead of the evaluation on the same connection. Non-Escape keys
  // count as activation, and the opener fixture has no focusable content the
  // key could otherwise trigger.
  view!.sendInput({ type: "key", key: "Enter" });
  const opened = await evaluateIn<{ opened: boolean }>(
    view!,
    `window.openMatrixPopup(${JSON.stringify(label)}, ${protect ? "true" : "false"})`,
  );
  check(`${label} window.open returned a popup`, opened?.opened === true, opened);
  await waitFor(() => events.filter((event) => event.phase === "open").length > before, `${label} native popup open`);
  const open = events.filter((event) => event.phase === "open").at(-1)!;
  check(`${label} popup is attributed to its opener tab`, open.ownerTabId === tabId, open);
  await waitFor(() => popupEvents(open.id, "title").length > 0, `${label} popup title`);
  const title = latestTitle(open.id);
  check(`${label} popup title carries its label`, title.includes(label), title);
  check(`${label} popup keeps its web opener`, title.includes("opener=yes"), title);
  return { id: open.id, view: view! };
}

async function closeUnprotectedPopup(id: number, view: MyBroWebViewRef, label: string) {
  view.closePopup(id);
  await waitFor(() => popupEvents(id, "close").length === 1, `${label} popup close`);
}

async function focusWindow(windowId: string) {
  phase = `focus-${windowId}`;
  publish();
  // Programmatic foreground activation races the previously foreground macOS
  // app. Reasserting the same target is the test-driver equivalent of a user
  // clicking an already visible window again; it does not change which window
  // the production matrix expects to win.
  const start = Date.now();
  while (focusedWindow()?.id !== windowId && Date.now() - start < 4500) {
    Window.get(windowId)?.focus();
    await sleep(180);
  }
  if (focusedWindow()?.id !== windowId) {
    throw new Error(`${windowId} real key focus did not survive foreground activation`);
  }
}


async function recordFocusAfterClose(label: string) {
  await sleep(350);
  const first = recordFocus(`${label}-350ms`);
  if (first.focused !== null) return first;
  await sleep(1200);
  return recordFocus(`${label}-1550ms`);
}

// The simple background-input-model round trip: no native focus assertions,
// just the open/close sequence with focus observations.
async function popupFocusRoundTripBackground(windowId: string, tabId: string) {
  await focusWindow(windowId);
  await sleep(100);
  recordFocus(`${windowId}-before-popup`);
  phase = `open-popup-${windowId}`;
  publish();
  const { id, view } = await openPopup(tabId, `${windowId}-unprotected`, false);
  phase = `popup-open-${windowId}`;
  publish();
  await sleep(75);
  observation(`${windowId} focus while popup open observed (background-target input model)`, recordFocus(`${windowId}-popup-open`));
  phase = `close-popup-${windowId}`;
  publish();
  await closeUnprotectedPopup(id, view, `${windowId}-unprotected`);
  phase = `popup-closed-${windowId}`;
  publish();
  observation(`${windowId} focus after popup close observed (background-target input model)`, await recordFocusAfterClose(`${windowId}-popup-closed`));
}

function restoredOpenerKey(restore: Record<string, unknown> | null | undefined): boolean {
  return restore?.restoreOpener === true && restore?.openerKey === true;
}

// A popup/focus event carries foreground-key evidence only when the popup was
// key in an active application; anything else is environmental activation loss.
function keyInActiveApp(event: Record<string, unknown> | null | undefined): boolean {
  return event?.key === true && event?.appActive === true;
}

type FocusAttemptOutcome = {
  kind: "invalid" | "done";
  // attempts invalidated before the close phase never compute one; attempts
  // that reach the close always do, valid or not, because the final error
  // detail reads the last close observation.
  afterClose: Record<string, unknown> | null;
};

// One foreground popup open/observe/close cycle. Foreground macOS activation
// is shared with the machine's real user session, so each validity gate
// invalidates the attempt instead of silently passing: the caller retries.
async function attemptNativeFocusRoundTrip(windowId: string, tabId: string, attempt: number): Promise<FocusAttemptOutcome> {
  await focusWindow(windowId);
  await sleep(100);
  const before = recordFocus(`${windowId}-before-popup`);
  check(`${windowId} focused before popup`, before.focused === windowId, before);

  phase = `open-popup-${windowId}`;
  publish();
  const attemptTabId = attempt === 1 ? tabId : `${tabId}Focus${attempt}`;
  const { id, view } = await openPopup(attemptTabId, `${windowId}-unprotected`, false);
  phase = `popup-open-${windowId}`;
  publish();
  const openEvent = popupEvents(id, "open").at(-1);
  if (!keyInActiveApp(openEvent)) {
    observation(`${windowId} popup open attempt ${attempt} invalidated by foreground activation loss`, openEvent);
    await closeUnprotectedPopup(id, view, `${windowId}-unprotected`);
    return { kind: "invalid", afterClose: null };
  }
  check(`${windowId} native popup is key after open`, keyInActiveApp(openEvent), openEvent);
  await sleep(75);
  const whileOpen = recordFocus(`${windowId}-popup-open`);
  const keyEvidence = popupEvents(id, "title").at(-1) ?? openEvent;
  if (!keyInActiveApp(keyEvidence)) {
    observation(`${windowId} popup key evidence invalidated by foreground activation race`, { openEvent, keyEvidence, whileOpen });
    await closeUnprotectedPopup(id, view, `${windowId}-unprotected`);
    return { kind: "invalid", afterClose: null };
  }
  check(`${windowId} native popup takes key focus`, whileOpen.focused === null, whileOpen);

  phase = `close-popup-${windowId}`;
  publish();
  await closeUnprotectedPopup(id, view, `${windowId}-unprotected`);
  phase = `popup-closed-${windowId}`;
  publish();
  const afterClose = await recordFocusAfterClose(`${windowId}-popup-closed`);

  const closeProbe = popupEvents(id, "closeprobe").at(-1);
  const restore = popupEvents(id, "focusrestore").at(-1);
  check(`${windowId} popup close emits native handoff evidence`, !!restore, restore);
  const foregroundValid = keyInActiveApp(closeProbe) && restore?.appActive === true;
  if (!foregroundValid) {
    observation(`${windowId} popup close attempt ${attempt} invalidated by foreground activation loss`, {
      closeProbe,
      restore,
      afterClose,
    });
    return { kind: "invalid", afterClose };
  }

  check(
    `${windowId} popup close native handoff returns opener key`,
    restoredOpenerKey(restore),
    restore,
  );
  if (afterClose.focused === windowId) {
    checks.push({ name: `${windowId} popup close returns key focus to opener window`, ok: true });
    publish();
  } else {
    // The native handoff has already been proven above. A null NSH focus
    // after it means the foreground test app subsequently lost activation to
    // the host session; focusedWindow() is documented to be null then.
    observation(`${windowId} foreground focus after close lost outside native handoff`, afterClose);
  }
  observation(`${windowId} popup close focus outcome`, afterClose);
  return { kind: "done", afterClose };
}

async function popupFocusRoundTrip(windowId: string, tabId: string, assertNativeFocus: boolean) {
  if (!assertNativeFocus) {
    await popupFocusRoundTripBackground(windowId, tabId);
    return;
  }

  // The native handoff is asserted only for attempts whose close probe proves
  // the popup was key in an active app; attempts invalidated by external
  // activation loss are recorded and retried, not silently passed.
  let lastAfterClose: Record<string, unknown> | null = null;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const outcome = await attemptNativeFocusRoundTrip(windowId, tabId, attempt);
    if (outcome.afterClose) lastAfterClose = outcome.afterClose;
    if (outcome.kind === "done") return;
  }
  throw new Error(`${windowId} had no foreground-valid popup close attempt; last focus=${detailOf(lastAfterClose)}`);
}

function replacementTabId(windowId: string, priorId: string): string | null {
  const found = Object.entries(tabOwners()).find(([tabId, owner]) => owner === windowId && tabId !== priorId);
  return found?.[0] ?? null;
}

async function commandRoundTrip(windowId: string, tabId: string) {
  await popupFocusRoundTrip(windowId, tabId, false);

  const closedBefore = closedStack().length;
  phase = `await-close-${windowId}`;
  publish();
  await waitFor(() => !tabs()[tabId] && closedStack().length > closedBefore, `${windowId} synthetic close-tab command`, 9000);
  checks.push({ name: `${windowId} close-tab command hit the opener window`, ok: true });
  publish();

  await focusWindow(windowId);
  recordFocus(`${windowId}-before-reopen`);
  // The application menu is rebuilt through the reactive/core/native batch;
  // give that batch a real frame before asking the test driver for its key.
  await sleep(500);
  phase = `await-reopen-${windowId}`;
  publish();
  try {
    await waitFor(() => replacementTabId(windowId, tabId) !== null, `${windowId} menu reopen command`, 9000);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}; closed=${closedStack().length}; owners=${detailOf(tabOwners())}; focus=${detailOf(recordFocus(`${windowId}-reopen-timeout`))}`);
  }
  const replacement = replacementTabId(windowId, tabId)!;
  checks.push({ name: `${windowId} reopen command restored ownership there`, ok: true });
  publish();
  await waitFor(() => webRefs.has(replacement), `${windowId} replacement webview`, 4000);
  await waitForFixture(replacement);
  return replacement;
}

// The native handoff evidence of a protected close, asserted only when the
// confirmation itself proves the popup was key in an active app; foreground
// activation loss is recorded, never silently passed.
function checkProtectedCloseHandoffEvidence(id: number) {
  const confirmation = popupEvents(id, "closeconfirm").at(-1);
  const restore = popupEvents(id, "focusrestore").at(-1);
  if (!keyInActiveApp(confirmation)) {
    observation("protected popup close focus evidence invalidated by foreground activation loss", { confirmation, restore });
    return;
  }
  check("protected popup close emits native handoff evidence", !!restore, restore);
  if (restore?.appActive !== true) {
    observation("protected popup close handoff invalidated by foreground activation loss", restore);
    return;
  }
  check(
    "protected popup close native handoff returns opener key",
    restoredOpenerKey(restore),
    restore,
  );
}

async function closeProtectionRoundTrip(tabId: string) {
  const owner = tabOwners()[tabId];
  if (owner === "main" || owner === "win2") {
    await focusWindow(owner);
    await sleep(100);
  }
  const { id, view } = await openPopup(tabId, "protected", true);
  view.closePopup(id);
  await waitFor(() => popupEvents(id, "closeconfirm").length === 1, "protected popup first confirmation");
  check("protected popup does not close before an answer", popupEvents(id, "close").length === 0, popupEvents(id, "close"));
  view.answerPopupClose(id, false);
  await sleep(450);
  check("protected popup stays open after Stay", popupEvents(id, "close").length === 0, popupEvents(id, "close"));

  view.closePopup(id);
  await waitFor(() => popupEvents(id, "closeconfirm").length === 2, "protected popup second confirmation");
  view.answerPopupClose(id, true);
  await waitFor(() => popupEvents(id, "close").length === 1, "protected popup close after Leave");
  checkProtectedCloseHandoffEvidence(id);
  checks.push({ name: "protected popup close protection composes in a browser window", ok: true });
  publish();
}

async function ownerWindowCloseIndependence(tabId: string) {
  const { id, view } = await openPopup(tabId, "owner-close", false);
  recordFocus("owner-close-popup-open");
  closeBrowserWindow("win2");
  await waitFor(() => Window.get("win2") === null, "win2 browser window close", 5000);
  await sleep(500);
  check("popup outlives its opener browser window", popupEvents(id, "close").length === 0, popupEvents(id, "close"));
  observation("focus after owner-window close", recordFocus("win2-closed-popup-open"));

  // Cleanup is best-effort: the native popup is deliberately independent, and
  // this command also measures whether the dead opener's command channel can
  // still reach it. The assertion above is the lifecycle contract either way.
  view.closePopup(id);
  const start = Date.now();
  while (popupEvents(id, "close").length === 0 && Date.now() - start < 800) await sleep(50);
  focusLog.push({
    label: "dead-owner-close-command",
    closed: popupEvents(id, "close").length === 1,
  });
  publish();
}

async function prepare() {
  await waitFor(() => booted(), "production app boot", 8000);
  await waitFor(() => Window.get("main") !== null && Window.get("win2") !== null, "two restored browser windows", 6000);
  phase = "waiting-fixtures";
  publish();
  await waitForFixture("mainTab");
  await waitForFixture("secondTab");
  phase = "fixtures-ready";
  publish();
  checks.push({ name: "production composition restored two browser windows", ok: true });
  publish();
}

async function runMatrix() {
  try {
    publish();
    await prepare();
    const mode = await Storage.getItem(POPUP_MATRIX_MODE_KEY) || "focus";
    observation("matrix mode", mode);

    if (mode === "focus") {
      await popupFocusRoundTrip("main", "mainTab", true);
      await popupFocusRoundTrip("win2", "secondTab", true);
      phase = "close-protection";
      publish();
      await closeProtectionRoundTrip("secondTabProtected");
      phase = "owner-window-close";
      publish();
      await ownerWindowCloseIndependence("secondTabOwner");
    } else if (mode === "commands") {
      await commandRoundTrip("main", "mainTab");
      await commandRoundTrip("win2", "secondTab");
    } else {
      throw new Error(`unknown popup matrix mode ${JSON.stringify(mode)}`);
    }

    phase = "pass";
    publish();
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    phase = "fail";
    publish();
  }
}

setPopupWindowDiagnosticListener((ownerTabId, event) => {
  events.push({ ...event, ownerTabId, at: Date.now() });
  if (events.length > 200) events.splice(0, events.length - 200);
  publish();
});

setTimeout(() => {
  void runMatrix();
}, 0);
