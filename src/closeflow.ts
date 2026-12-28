// best-effort close protection: the asynchronous close state machine.
//
// this module owns every user-initiated close request for normal tabs plus
// window-close and quit batching. it never probes sleeping or unmounted tabs
// (no live ref means an immediate commit), never mounts a webview to probe
// it, and always fails open toward close on timeouts, errors and malformed
// native results. the native webview owns only the tokened probe and guard;
// everything here is browser-chrome state the page cannot reach.
//
// every quit attempt additionally passes the private-tab warning BEFORE any
// beforeunload probe runs: live incognito tab entities are unrecoverable once
// the app quits (session saves scrub them everywhere), so the browser-owned
// count-only dialog asks first. unlike the probes, that warning fails CLOSED:
// a dialog error, a rejection or any close without definite approval cancels
// the quit rather than silently destroying private state.
//
// fidelity: this is NOT standards beforeunload. the synthetic event is
// untrusted, pages can evade or abuse it, and final teardown still does not
// deliver a real unload pipeline. see docs/agent/closeflow.md for the exact non-claims.
import { AlertDialog } from "nsh/base";
import { tabs, closeTab, tabIdOf } from "./store";
import { incognitoQuitCount, privateQuitCopy } from "./privatequit";
import { webRefs } from "./webrefs";
import { browserPanelKeysInLayout, tabOwners, windowModels, type WindowId } from "./windows";
import type { MyBroWebViewRef } from "./panels/mybro-webview";

export type CloseSource =
  | "keyboard"
  | "menu"
  | "tab-button"
  | "context-menu"
  | "close-others"
  | "window-close"
  | "quit";

// the fixed tiny shape of the native closeProbe event is defined with the
// component in panels/mybro-webview.tsx; events arrive here as unknown and
// are strictly validated before use. counts are diagnostic only; no
// page-controlled string or object ever crosses the boundary.
const PROBE_TIMEOUT_MS = 500;

type PendingEntry = {
  tabId: string;
  batchId: number;
  token: number;
  ref: MyBroWebViewRef;
  timer: ReturnType<typeof setTimeout> | null;
  guardEnded: boolean;
};

type BatchKind = "tabs" | "window" | "quit";

type Batch = {
  id: number;
  kind: BatchKind;
  probing: Set<string>;
  protectedIds: Set<string>;
  deferredIds: Set<string>;
  confirmShown: boolean;
  settled: boolean;
  windowId?: WindowId;
  // mass-close final actions; absent for independent tab batches
  leave?: () => void;
  stay?: () => void;
};

const pending = new Map<string, PendingEntry>();
const batches = new Map<number, Batch>();
let nextToken = 1;
let nextBatchId = 1;
// independent window closes may probe in parallel; the same window coalesces
// while its own request is unresolved. quit remains exclusive because it must
// account for every awake document in one global operation.
const activeWindowCloses = new Set<WindowId>();
let quitCloseActive = false;
let deferredQuitRequest: { quit: () => void; cancel: () => void } | null = null;

// a quit request waiting on the private-tab warning. the generation integer
// is the reset/supersede discipline: an async resolution that finds its
// generation gone invokes nothing, so a test reset (or any future superseding
// warning) can never resurrect stale quit/cancel callbacks. invariant: an
// open warning and a deferred quit request never coexist — a deferral is
// recorded only where no warning is open, and a warning begins only where no
// deferral is pending.
type PrivateQuitWarning = {
  generation: number;
  quit: () => void;
  cancel: () => void;
};
let privateQuitWarning: PrivateQuitWarning | null = null;
let privateQuitGeneration = 0;

// test seam, mirroring webnav's deps injection: production uses the real
// AlertDialog and the standard timeout; tests inject both.
export type CloseFlowHooks = {
  confirm?: (protectedCount: number) => Promise<boolean>;
  confirmPrivateQuit?: (privateCount: number) => Promise<boolean>;
  timeoutMs?: number;
};
let hooks: CloseFlowHooks = {};

export function setCloseFlowHooksForTests(next: CloseFlowHooks | null) {
  hooks = next ?? {};
}

export function resetCloseFlowStateForTests() {
  for (const entry of pending.values()) {
    if (entry.timer) clearTimeout(entry.timer);
  }
  pending.clear();
  batches.clear();
  activeWindowCloses.clear();
  quitCloseActive = false;
  deferredQuitRequest = null;
  privateQuitWarning = null;
  privateQuitGeneration += 1;
  hooks = {};
}

// how many close operations are unresolved; harness/test introspection only.
export function closeFlowPendingCount(): number {
  return pending.size;
}

function timeoutMs(): number {
  return hooks.timeoutMs ?? PROBE_TIMEOUT_MS;
}

async function confirmCloseDefault(count: number): Promise<boolean> {
  const single = count === 1;
  const result = await AlertDialog.show({
    title: single ? "Leave this page?" : "Leave these pages?",
    description: single
      ? "This page may have unsaved changes. If you leave now, those changes may be lost."
      : `${count} pages may have unsaved changes. If you leave now, those changes may be lost.`,
    actions: [
      { label: "Stay", id: "stay", role: "cancel" },
      { label: "Leave", id: "leave", role: "destructive" },
    ],
    closeOnEscape: true,
  });
  return result.action === "leave";
}

// browser-owned chrome whose only data is the count. no page-controlled
// string, title, url, host or favicon ever crosses into this dialog; the copy
// truth lives in privatequit.ts. escape is the one enabled dismissal; it and
// any other close without a chosen action are not a definite approval and
// therefore cancel the quit.
async function confirmPrivateQuitDefault(count: number): Promise<boolean> {
  const copy = privateQuitCopy(count);
  const result = await AlertDialog.show({
    title: copy.title,
    description: copy.description,
    actions: [
      { label: copy.cancelLabel, id: "cancel", role: "cancel" },
      { label: copy.quitLabel, id: "quit", role: "destructive" },
    ],
    closeOnEscape: true,
  });
  return result.action === "quit";
}

function endGuardOnce(entry: PendingEntry) {
  if (entry.guardEnded) return;
  entry.guardEnded = true;
  try {
    entry.ref.endCloseProbe(entry.token);
  } catch {
    // a dead native object cannot receive the end; teardown clears the guard
  }
}

function removeEntry(entry: PendingEntry): Batch | null {
  if (entry.timer) clearTimeout(entry.timer);
  pending.delete(entry.tabId);
  const batch = batches.get(entry.batchId) ?? null;
  batch?.probing.delete(entry.tabId);
  batch?.protectedIds.delete(entry.tabId);
  return batch;
}

function commitClose(tabId: string) {
  try {
    closeTab(tabId);
  } catch {
    // the entity may already be gone; close must never throw back into a probe
  }
}

function finishBatch(batch: Batch, approved: boolean) {
  if (batch.settled) return;
  batch.settled = true;
  batches.delete(batch.id);
  if (batch.kind === "window" && batch.windowId) activeWindowCloses.delete(batch.windowId);
  if (batch.kind === "quit") quitCloseActive = false;
  if (approved) batch.leave?.();
  else batch.stay?.();
  startDeferredQuitIfReady();
}

async function confirmSafely(confirm: (count: number) => Promise<boolean>, count: number): Promise<boolean> {
  try {
    return (await confirm(count)) === true;
  } catch {
    return false;
  }
}

// the user answered: apply the decision to the entries still alive (some may
// have invalidated while the dialog was up; those already failed toward close)
async function confirmBatch(batch: Batch) {
  const leave = await confirmSafely(hooks.confirm ?? confirmCloseDefault, batch.protectedIds.size);
  if (batch.settled) return;
  for (const tabId of [...batch.protectedIds]) {
    const entry = pending.get(tabId);
    if (!entry) continue;
    if (leave) settleUnprotected(entry);
    else abandonEntry(entry);
  }
  finishBatch(batch, leave);
}

function checkBatchDone(batch: Batch) {
  if (batch.settled || batch.confirmShown || batch.probing.size > 0 || batch.deferredIds.size > 0) return;
  if (batch.protectedIds.size === 0) {
    finishBatch(batch, true);
    return;
  }
  batch.confirmShown = true;
  void confirmBatch(batch);
}

// a tab one batch deferred, now that the probe it waited on has ended: probe
// it for this batch if its document is still live, wait again if another
// probe got there first
function probeDeferred(tabId: string, batch: Batch) {
  const entity = tabs()[tabId];
  const ref = webRefs.get(tabId) ?? null;
  if (!entity || entity.sleeping || !ref) return;
  if (pending.has(tabId)) batch.deferredIds.add(tabId);
  else startProbe(tabId, ref, batch);
}

function resolveDeferredCloseTarget(tabId: string) {
  for (const batch of [...batches.values()]) {
    if (!batch.deferredIds.delete(tabId) || batch.settled) continue;
    probeDeferred(tabId, batch);
    checkBatchDone(batch);
  }
}

// fail toward close: the probe proved nothing protective, or the document is
// already gone. tab batches commit the entity; mass-close batches just count
// the tab as resolved because their final action destroys everything at once.
function settleUnprotected(entry: PendingEntry) {
  endGuardOnce(entry);
  const batch = removeEntry(entry);
  if (batch?.kind === "tabs") commitClose(entry.tabId);
  resolveDeferredCloseTarget(entry.tabId);
  if (batch) checkBatchDone(batch);
}

// the user chose to stay: end the guard exactly once and leave everything as
// it was. nothing is resurrected; the layout was never touched.
function abandonEntry(entry: PendingEntry) {
  endGuardOnce(entry);
  removeEntry(entry);
  resolveDeferredCloseTarget(entry.tabId);
}

function settleProtected(entry: PendingEntry) {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = null;
  const batch = batches.get(entry.batchId);
  if (!batch) {
    abandonEntry(entry);
    return;
  }
  batch.probing.delete(entry.tabId);
  batch.protectedIds.add(entry.tabId);
  checkBatchDone(batch);
}

function startProbe(tabId: string, ref: MyBroWebViewRef, batch: Batch) {
  const token = nextToken++;
  const entry: PendingEntry = {
    tabId,
    batchId: batch.id,
    token,
    ref,
    timer: null,
    guardEnded: false,
  };
  pending.set(tabId, entry);
  batch.probing.add(tabId);
  entry.timer = setTimeout(() => {
    const current = pending.get(tabId);
    if (current && current.token === token) settleUnprotected(current);
  }, timeoutMs());
  try {
    ref.beginCloseProbe(token);
  } catch {
    // a ref that cannot receive commands wraps a dead native object: there is
    // nothing left to protect
    settleUnprotected(entry);
  }
}

function newBatch(kind: BatchKind, leave?: () => void, stay?: () => void, windowId?: WindowId): Batch {
  const batch: Batch = {
    id: nextBatchId++,
    kind,
    probing: new Set(),
    protectedIds: new Set(),
    deferredIds: new Set(),
    confirmShown: false,
    settled: false,
    windowId,
    leave,
    stay,
  };
  batches.set(batch.id, batch);
  return batch;
}

function probeTarget(tabId: string, batch: Batch) {
  if (pending.has(tabId)) {
    // repeated closes wait for the live probe; a mass close then measures
    // any survivor for its own broader teardown decision
    if (batch.kind !== "tabs") batch.deferredIds.add(tabId);
    return;
  }
  const ref = webRefs.get(tabId) ?? null;
  if (ref) startProbe(tabId, ref, batch);
  else if (batch.kind === "tabs") commitClose(tabId);
}

// probe every live target of one batch; missing refs commit immediately for
// tab batches. returns the batch so callers can finish empty batches.
function probeTargets(ids: string[], batch: Batch): Batch {
  for (const tabId of ids) probeTarget(tabId, batch);
  checkBatchDone(batch);
  return batch;
}

// keyboard/menu/tab-button/context-menu close of one normal tab
export function requestCloseTab(tabId: string, _source: CloseSource) {
  const t = tabs()[tabId];
  if (!t || t.kind !== "normal") return;
  if (pending.has(tabId)) return;
  requestCloseTabs([tabId], _source);
}

// independent close with one aggregate confirmation: unprotected tabs close
// as they resolve, protected tabs wait for one shared Stay/Leave answer. not
// transactional — closed tabs are never resurrected on Stay.
export function requestCloseTabs(ids: string[], _source: CloseSource) {
  const targets = [...new Set(ids)].filter((id) => {
    const t = tabs()[id];
    return t?.kind === "normal" && !pending.has(id);
  });
  if (targets.length === 0) return;
  probeTargets(targets, newBatch("tabs"));
}

// Close Other/Unselected: the invoking window active space's normal tabs outside the kept set
export function closeOthers(keepIds: Set<string>, spaceId: string) {
  const ids = Object.values(tabs())
    .filter((t) => t.kind === "normal" && t.spaceId === spaceId && !keepIds.has(t.id))
    .map((t) => t.id);
  if (ids.length) requestCloseTabs(ids, "close-others");
}

function windowCloseTargetIds(windowId: WindowId): Set<string> {
  const ids = new Set<string>();
  for (const [tabId, owner] of Object.entries(tabOwners())) {
    if (owner === windowId) ids.add(tabId);
  }
  const win = windowModels()[windowId];
  for (const key of browserPanelKeysInLayout(win?.layout() ?? null)) {
    const tabId = tabIdOf(key);
    if (tabId) ids.add(tabId);
  }
  return ids;
}

// every awake live document in scope, of any tab kind: window and quit
// teardown kill pinned and favorite webviews exactly like normal ones
function massCloseTargets(windowId?: WindowId): string[] {
  const scoped = windowId ? windowCloseTargetIds(windowId) : null;
  return Object.values(tabs())
    .filter((t) => (!scoped || scoped.has(t.id)) && !t.sleeping && webRefs.has(t.id))
    .map((t) => t.id);
}

// the private-tab warning is the FIRST stage of every quit attempt, ahead of
// the beforeunload batch. canceling it means no probe ever runs and the quit
// request is cancelled exactly once. unlike the probes' fail-open rule it
// fails CLOSED: confirmSafely maps dialog errors and rejections to false, and
// anything short of a definite approval cancels the quit, because the private
// state at risk is unrecoverable.
async function resolvePrivateQuitWarning(
  confirm: (count: number) => Promise<boolean>,
  count: number,
  generation: number,
) {
  const approved = await confirmSafely(confirm, count);
  const warning = privateQuitWarning;
  if (!warning || warning.generation !== generation) return;
  privateQuitWarning = null;
  if (!approved) {
    warning.cancel();
    return;
  }
  // re-check the live state: while the dialog was open a window close may
  // have become active (or, defensively, another quit batch may somehow be
  // probing). the approved quit is deferred behind it exactly as a close that
  // was active when the request arrived — never lost, never bypassing the
  // window close. when the deferral resolves it is a fresh quit attempt: the
  // incognito count is re-derived and the warning is shown again if private
  // tabs still exist, because the set may have changed in the meantime.
  if (quitCloseActive || activeWindowCloses.size) {
    deferredQuitRequest = { quit: warning.quit, cancel: warning.cancel };
    return;
  }
  requestMassClose("quit", warning.quit, warning.cancel);
}

function beginPrivateQuitWarning(count: number, quit: () => void, cancel: () => void) {
  privateQuitGeneration += 1;
  const generation = privateQuitGeneration;
  privateQuitWarning = { generation, quit, cancel };
  const confirm = hooks.confirmPrivateQuit ?? confirmPrivateQuitDefault;
  void resolvePrivateQuitWarning(confirm, count, generation);
}

// one quit attempt: the private-tab warning first when any live incognito tab
// entity exists, then the unchanged beforeunload batch. the count is a
// point-in-time truth of the moment the attempt starts.
function startQuitAttempt(quit: () => void, cancel: () => void) {
  const count = incognitoQuitCount(tabs());
  if (count > 0) {
    beginPrivateQuitWarning(count, quit, cancel);
    return;
  }
  requestMassClose("quit", quit, cancel);
}

function startDeferredQuitIfReady() {
  if (!deferredQuitRequest || quitCloseActive || activeWindowCloses.size) return;
  const request = deferredQuitRequest;
  deferredQuitRequest = null;
  startQuitAttempt(request.quit, request.cancel);
}

// the reentrancy guard shared by every mass close: one quit at a time, no
// quit while any window close is active, and no second close of the same
// window. tab batches are never blocked by window closes, only by a quit.
function massCloseBlocked(kind: BatchKind, windowId?: WindowId): boolean {
  if (quitCloseActive) return true;
  if (kind === "quit") return activeWindowCloses.size > 0;
  return kind === "window" && !!windowId && activeWindowCloses.has(windowId);
}

function markMassCloseActive(kind: BatchKind, windowId?: WindowId) {
  if (kind === "quit") quitCloseActive = true;
  if (kind === "window" && windowId) activeWindowCloses.add(windowId);
}

function unmarkMassCloseActive(kind: BatchKind, windowId?: WindowId) {
  if (kind === "quit") quitCloseActive = false;
  if (kind === "window" && windowId) activeWindowCloses.delete(windowId);
}

function requestMassClose(kind: BatchKind, leave: () => void, stay?: () => void, windowId?: WindowId) {
  if (massCloseBlocked(kind, windowId)) return;
  markMassCloseActive(kind, windowId);
  const ids = massCloseTargets(windowId);
  if (ids.length === 0) {
    unmarkMassCloseActive(kind, windowId);
    leave();
    return;
  }
  probeTargets(ids, newBatch(kind, leave, stay, windowId));
}

// a browser window's close button: probe the awake documents that window
// hosts, then either close for real or leave the window untouched. `close` is
// the window ref's close, which bypasses closeOnPress by design.
export function requestWindowClose(windowId: WindowId, close: () => void) {
  requestMassClose("window", close, undefined, windowId);
}

// a quit request the app intercepted: warn about unrecoverable private tabs
// if any exist, probe everything awake, then either really quit or cancel the
// request. repeated requests while any stage of one quit is unresolved
// coalesce onto it — the platform shares one pending quit confirmation, which
// the surviving request's callbacks answer exactly once. both callbacks come
// from the Application wiring in App.tsx so this module stays testable headless.
export function handleQuitRequest(quit: () => void, cancel: () => void) {
  if (quitCloseActive || deferredQuitRequest || privateQuitWarning) return;
  if (activeWindowCloses.size) {
    deferredQuitRequest = { quit, cancel };
    return;
  }
  startQuitAttempt(quit, cancel);
}

function countOf(result: unknown, key: string): number {
  if (!result || typeof result !== "object") return -1;
  const value = (result as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : -1;
}

// the result object is valid only with the exact fixed shape: a boolean
// cancel plus the three diagnostic counts. anything page-influenced is not.
function validProbeResultShape(result: unknown): result is { cancel: boolean } {
  if (!result || typeof result !== "object") return false;
  return (
    typeof (result as Record<string, unknown>).cancel === "boolean" &&
    countOf(result, "framesProbed") >= 0 &&
    countOf(result, "inaccessibleFrames") >= 0 &&
    countOf(result, "errors") >= 0
  );
}

// strict fixed-shape validation: anything unexpected fails open rather than
// trusting page-influenced data. the token is the only correlation accepted.
function validateProbeEvent(payload: unknown): { token: number; cancel: boolean } | null {
  if (!payload || typeof payload !== "object") return null;
  const event = payload as Record<string, unknown>;
  if (typeof event.token !== "number" || !Number.isFinite(event.token)) return null;
  if (validProbeResultShape(event.result)) return { token: event.token, cancel: event.result.cancel };
  if (typeof event.error === "string") return { token: event.token, cancel: false };
  return null;
}

// the native probe answered. stale tokens (after timeout, invalidation or a
// superseding probe) are ignored; errors and malformed shapes fail open.
export function handleCloseProbeResult(tabId: string, payload: unknown) {
  const entry = pending.get(tabId);
  if (!entry) return;
  const validated = validateProbeEvent(payload);
  if (!validated) {
    // a malformed event on this webview's own channel still belongs to its one
    // pending probe; fail open rather than trusting it
    settleUnprotected(entry);
    return;
  }
  if (validated.token !== entry.token) return;
  if (validated.cancel) settleProtected(entry);
  else settleUnprotected(entry);
}

// cross-document navigation, load/process errors and unmount all invalidate a
// pending probe: the document it measured is gone or going, so close proceeds.
// invalidation never recreates a webview and never resurrects a closed tab.
export function invalidateCloseProbe(tabId: string, _reason: "navigation" | "error" | "unmounted") {
  const entry = pending.get(tabId);
  if (entry) settleUnprotected(entry);
}
