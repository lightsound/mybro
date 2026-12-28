import { closedStack, tabMru, tabs, type TabEntity } from "./src/state";
import { webRefs } from "./src/webrefs";
import { ensureMainBrowserWindow } from "./src/windows";
import {
  closeFlowPendingCount,
  handleCloseProbeResult,
  invalidateCloseProbe,
  requestCloseTab,
  requestCloseTabs,
  setCloseFlowHooksForTests,
} from "./src/closeflow";
import {
  chance,
  failureIf,
  firstFailure,
  int,
  pick,
  rngFromSeed,
  shuffled,
  type Rng,
} from "./property-test-utils";
import type { MyBroWebViewRef } from "./src/panels/mybro-webview";
import { resetCloseFlowWorld, tabEntity } from "./test-fixtures";

type ProbeLog = {
  began: number[];
  ended: number[];
};

export type CloseflowSequenceStats = {
  begins: number;
  protectedAnswers: number;
  unprotectedAnswers: number;
  malformedAnswers: number;
  nativeErrors: number;
  invalidations: number;
  staleAnswers: number;
  protectedRaces: number;
  confirmations: number;
  closedTabs: number;
};

export type CloseflowPropertyOutcome = {
  failure: string | null;
  stats: CloseflowSequenceStats;
};

type AnswerKind = "protected" | "unprotected" | "malformed" | "native-error" | "invalidate" | "stale";

type CloseflowOperation =
  | { kind: "answer"; id: string; answer: AnswerKind }
  | { kind: "close"; ids: string[] };

type SequenceContext = {
  logs: Map<string, ProbeLog>;
  decisiveAnswers: Map<string, AnswerKind>;
  requested: Set<string>;
  closedOnce: Set<string>;
  stats: CloseflowSequenceStats;
  confirmations: number;
  closeInvocations: number;
};

function emptyStats(): CloseflowSequenceStats {
  return {
    begins: 0,
    protectedAnswers: 0,
    unprotectedAnswers: 0,
    malformedAnswers: 0,
    nativeErrors: 0,
    invalidations: 0,
    staleAnswers: 0,
    protectedRaces: 0,
    confirmations: 0,
    closedTabs: 0,
  };
}

function fixtureTab(id: string): TabEntity {
  return tabEntity(id, { url: `https://closeflow-${id}.example` });
}

function resetFixture() {
  resetCloseFlowWorld();
  closedStack.set([]);
  tabMru.set([]);
}

function installFixture(ids: string[]) {
  const main = ensureMainBrowserWindow();
  tabs.set(Object.fromEntries(ids.map((id) => [id, fixtureTab(id)])));
  main.activeSpaceId.set("s1");
  main.layout.set({
    center: { type: "tabs", id: 1, panels: ids.map((id) => `tab:${id}`), activeIndex: 0 },
  });
}

function installProbeRefs(ids: string[]): Map<string, ProbeLog> {
  const logs = new Map<string, ProbeLog>();
  for (const id of ids) {
    const log: ProbeLog = { began: [], ended: [] };
    logs.set(id, log);
    webRefs.set(id, {
      beginCloseProbe: (token: number) => log.began.push(token),
      endCloseProbe: (token: number) => log.ended.push(token),
    } as unknown as MyBroWebViewRef);
  }
  return logs;
}

async function flushMicrotasks(times = 10) {
  for (let index = 0; index < times; index += 1) await Promise.resolve();
}

function currentToken(log: ProbeLog): number {
  return log.began[log.began.length - 1];
}

function hasUnmatchedProbe(log: ProbeLog): boolean {
  return log.began.length > log.ended.length;
}

function probeIsOpen(id: string, logs: Map<string, ProbeLog>): boolean {
  const log = logs.get(id);
  return !!log && hasUnmatchedProbe(log);
}

function undecidedProbeTabs(ids: string[], context: SequenceContext): string[] {
  return ids.filter((id) => probeIsOpen(id, context.logs) && !context.decisiveAnswers.has(id));
}

function protectedProbeTabs(ids: string[], context: SequenceContext): string[] {
  return ids.filter((id) => probeIsOpen(id, context.logs) && context.decisiveAnswers.get(id) === "protected");
}

function duplicateTokenFailure(id: string, label: string, values: readonly number[]): string | null {
  return failureIf(new Set(values).size !== values.length, `${id} ${label} the same probe token twice`);
}

function unknownEndFailure(id: string, log: ProbeLog): string | null {
  const began = new Set(log.began);
  for (const token of log.ended) {
    if (!began.has(token)) return `${id} ended unknown token ${token}`;
  }
  return null;
}

function unmatchedProbeCount(log: ProbeLog): number {
  return log.began.length - log.ended.length;
}

function probeLogFailure(id: string, log: ProbeLog): string | null {
  const unmatched = unmatchedProbeCount(log);
  return firstFailure([
    duplicateTokenFailure(id, "began", log.began),
    duplicateTokenFailure(id, "ended", log.ended),
    unknownEndFailure(id, log),
    failureIf(unmatched < 0, `${id} ended more probes than it began`),
    failureIf(unmatched > 1, `${id} has ${unmatched} simultaneously open probes`),
  ]);
}

function duplicateValues(values: readonly number[]): boolean {
  return new Set(values).size !== values.length;
}

function guardInvariantFailure(logs: Map<string, ProbeLog>): string | null {
  let unmatchedTotal = 0;
  const allBegan: number[] = [];
  const allEnded: number[] = [];
  for (const [id, log] of logs) {
    const failure = probeLogFailure(id, log);
    if (failure) return failure;
    unmatchedTotal += unmatchedProbeCount(log);
    allBegan.push(...log.began);
    allEnded.push(...log.ended);
  }
  return firstFailure([
    failureIf(duplicateValues(allBegan), "probe begin tokens are not globally unique"),
    failureIf(duplicateValues(allEnded), "probe end tokens are not globally unique"),
    failureIf(closeFlowPendingCount() !== unmatchedTotal, `pending count ${closeFlowPendingCount()} does not match ${unmatchedTotal} open native guards`),
  ]);
}

function wasResurrected(alive: boolean, closedBefore: boolean): boolean {
  return alive && closedBefore;
}

function closedWithoutRequest(alive: boolean, requested: boolean): boolean {
  return !alive && !requested;
}

function isFailOpenAnswer(answer: AnswerKind | undefined): boolean {
  if (!answer) return false;
  return answer !== "protected" && answer !== "stale";
}

function failOpenAnswered(alive: boolean, answer: AnswerKind | undefined): boolean {
  return alive && isFailOpenAnswer(answer);
}

function tabCloseInvariantFailure(
  id: string,
  alive: boolean,
  requested: ReadonlySet<string>,
  closedOnce: Set<string>,
  layoutText: string,
  decisiveAnswer: AnswerKind | undefined,
): string | null {
  const failures = [
    failureIf(wasResurrected(alive, closedOnce.has(id)), `${id} was resurrected after closing`),
    failureIf(closedWithoutRequest(alive, requested.has(id)), `${id} closed without a close request`),
    failureIf(failOpenAnswered(alive, decisiveAnswer), `${id} remained alive after ${decisiveAnswer} resolution`),
  ];
  if (!alive) {
    closedOnce.add(id);
    failures.push(failureIf(layoutText.includes(`tab:${id}`), `${id} closed but remains in the window layout`));
  }
  return firstFailure(failures);
}

function closeInvariantFailure(ids: string[], context: SequenceContext): string | null {
  const layoutText = JSON.stringify(ensureMainBrowserWindow().layout());
  for (const id of ids) {
    const failure = tabCloseInvariantFailure(id, !!tabs()[id], context.requested, context.closedOnce, layoutText, context.decisiveAnswers.get(id));
    if (failure) return failure;
  }
  return null;
}

function invariantFailure(ids: string[], context: SequenceContext): string | null {
  return firstFailure([
    guardInvariantFailure(context.logs),
    closeInvariantFailure(ids, context),
    failureIf(context.confirmations > context.closeInvocations, `${context.confirmations} confirmations for only ${context.closeInvocations} close invocations`),
  ]);
}

function answerProbe(id: string, log: ProbeLog, cancel: boolean) {
  handleCloseProbeResult(id, {
    token: currentToken(log),
    result: { cancel, framesProbed: 1, inaccessibleFrames: 0, errors: 0 },
  });
}

function answerMalformed(id: string) {
  handleCloseProbeResult(id, { malformed: true });
}

function answerNativeError(id: string, log: ProbeLog) {
  handleCloseProbeResult(id, { token: currentToken(log), error: "native" });
}

function answerStale(id: string, log: ProbeLog) {
  handleCloseProbeResult(id, {
    token: currentToken(log) + 10_000,
    result: { cancel: false, framesProbed: 1, inaccessibleFrames: 0, errors: 0 },
  });
}

type AnswerHandler = (id: string, log: ProbeLog, rng: Rng) => void;

const answerHandlers: Record<AnswerKind, AnswerHandler> = {
  protected: (id, log) => answerProbe(id, log, true),
  unprotected: (id, log) => answerProbe(id, log, false),
  malformed: (id) => answerMalformed(id),
  "native-error": (id, log) => answerNativeError(id, log),
  invalidate: (id, _log, rng) => invalidateCloseProbe(id, pick(rng, ["navigation", "error", "unmounted"] as const)),
  stale: (id, log) => answerStale(id, log),
};

const answerStatKeys: Record<AnswerKind, keyof CloseflowSequenceStats> = {
  protected: "protectedAnswers",
  unprotected: "unprotectedAnswers",
  malformed: "malformedAnswers",
  "native-error": "nativeErrors",
  invalidate: "invalidations",
  stale: "staleAnswers",
};

const answerThresholds: [number, AnswerKind][] = [
  [0.25, "protected"],
  [0.48, "unprotected"],
  [0.62, "malformed"],
  [0.74, "native-error"],
  [0.88, "invalidate"],
];

function answerKindFor(value: number): AnswerKind {
  for (const [limit, kind] of answerThresholds) {
    if (value < limit) return kind;
  }
  return "stale";
}

function shouldAnswerProbe(rng: Rng, active: string[]): boolean {
  return active.length > 0 && chance(rng, 0.48);
}

function shouldRaceProtectedProbe(rng: Rng, protectedPending: string[]): boolean {
  return protectedPending.length > 0 && chance(rng, 0.2);
}

function chooseCloseOperation(rng: Rng, ids: string[]): CloseflowOperation {
  if (chance(rng, 0.32)) {
    return { kind: "close", ids: shuffled(rng, ids).slice(0, int(rng, 2, 3)) };
  }
  return { kind: "close", ids: [pick(rng, ids)] };
}

function chooseProtectedRaceOperation(rng: Rng, protectedPending: string[]): CloseflowOperation {
  const id = pick(rng, protectedPending);
  if (chance(rng, 0.72)) return { kind: "answer", id, answer: "invalidate" };
  return { kind: "answer", id, answer: "stale" };
}

function chooseOperation(rng: Rng, ids: string[], active: string[], protectedPending: string[]): CloseflowOperation {
  if (shouldRaceProtectedProbe(rng, protectedPending)) return chooseProtectedRaceOperation(rng, protectedPending);
  if (shouldAnswerProbe(rng, active)) {
    return { kind: "answer", id: pick(rng, active), answer: answerKindFor(rng()) };
  }
  return chooseCloseOperation(rng, ids);
}

function isProtectedRace(prior: AnswerKind | undefined, answer: AnswerKind): boolean {
  return prior === "protected" && (answer === "invalidate" || answer === "stale");
}

function recordAnswerOutcome(context: SequenceContext, id: string, answer: AnswerKind) {
  if (isProtectedRace(context.decisiveAnswers.get(id), answer)) context.stats.protectedRaces += 1;
  if (answer !== "stale") context.decisiveAnswers.set(id, answer);
}

function applyAnswerOperation(operation: CloseflowOperation & { kind: "answer" }, context: SequenceContext, rng: Rng) {
  const log = context.logs.get(operation.id);
  if (!log) return;
  context.stats[answerStatKeys[operation.answer]] += 1;
  recordAnswerOutcome(context, operation.id, operation.answer);
  answerHandlers[operation.answer](operation.id, log, rng);
}

function probeBeginCount(logs: Map<string, ProbeLog>, id: string): number {
  const log = logs.get(id);
  if (!log) return 0;
  return log.began.length;
}

function probeBeginCounts(ids: readonly string[], logs: Map<string, ProbeLog>): Map<string, number> {
  return new Map(ids.map((id) => [id, probeBeginCount(logs, id)]));
}

function clearReopenedProbeOutcomes(ids: readonly string[], before: ReadonlyMap<string, number>, context: SequenceContext) {
  for (const id of ids) {
    if (probeBeginCount(context.logs, id) !== before.get(id)) context.decisiveAnswers.delete(id);
  }
}

function applyCloseOperation(operation: CloseflowOperation & { kind: "close" }, context: SequenceContext) {
  context.closeInvocations += 1;
  const before = probeBeginCounts(operation.ids, context.logs);
  for (const id of operation.ids) context.requested.add(id);
  if (operation.ids.length > 1) requestCloseTabs(operation.ids, "context-menu");
  else requestCloseTab(operation.ids[0], "tab-button");
  clearReopenedProbeOutcomes(operation.ids, before, context);
}

function applyOperation(operation: CloseflowOperation, context: SequenceContext, rng: Rng): string {
  if (operation.kind === "answer") {
    applyAnswerOperation(operation, context, rng);
    return `${operation.answer} answer ${operation.id}`;
  }
  applyCloseOperation(operation, context);
  return `close ${operation.ids.join(",")}`;
}

function totalBegins(logs: Map<string, ProbeLog>): number {
  return [...logs.values()].reduce((total, log) => total + log.began.length, 0);
}

function recordSequenceStats(context: SequenceContext) {
  context.stats.begins += totalBegins(context.logs);
  context.stats.confirmations += context.confirmations;
  context.stats.closedTabs += context.closedOnce.size;
}

async function settleUndecidedProbes(ids: string[], context: SequenceContext) {
  for (const id of undecidedProbeTabs(ids, context)) {
    context.stats.unprotectedAnswers += 1;
    context.decisiveAnswers.set(id, "unprotected");
    answerProbe(id, context.logs.get(id)!, false);
  }
  await flushMicrotasks(16);
}

function openGuardFailure(logs: Map<string, ProbeLog>): string | null {
  for (const [id, log] of logs) {
    if (hasUnmatchedProbe(log)) return `${id} still has an open native guard`;
  }
  return null;
}

function requestedAlive(id: string, requested: ReadonlySet<string>): boolean {
  return requested.has(id) && !!tabs()[id];
}

function approvedLivenessFailure(ids: string[], context: SequenceContext): string | null {
  for (const id of ids) {
    if (requestedAlive(id, context.requested)) return `${id} survived although every protected close was approved`;
  }
  return null;
}

function wrongSurvivingAnswer(id: string, context: SequenceContext): boolean {
  if (!requestedAlive(id, context.requested)) return false;
  return context.decisiveAnswers.get(id) !== "protected";
}

function stayedLivenessFailure(ids: string[], context: SequenceContext): string | null {
  for (const id of ids) {
    if (wrongSurvivingAnswer(id, context)) return `${id} survived without a protected Stay outcome`;
  }
  return null;
}

function closeLivenessFailure(ids: string[], context: SequenceContext, approveProtected: boolean): string | null {
  if (approveProtected) return approvedLivenessFailure(ids, context);
  return stayedLivenessFailure(ids, context);
}

function cleanupInvariantFailure(ids: string[], context: SequenceContext, approveProtected: boolean): string | null {
  return firstFailure([
    invariantFailure(ids, context),
    failureIf(closeFlowPendingCount() !== 0, `${closeFlowPendingCount()} probes remain pending`),
    openGuardFailure(context.logs),
    closeLivenessFailure(ids, context, approveProtected),
  ]);
}

async function runCloseflowSteps(ids: string[], context: SequenceContext, rng: Rng): Promise<string | null> {
  for (let step = 0; step < 36; step += 1) {
    const active = undecidedProbeTabs(ids, context);
    const operation = chooseOperation(rng, ids, active, protectedProbeTabs(ids, context));
    const label = applyOperation(operation, context, rng);
    await flushMicrotasks();
    const failure = invariantFailure(ids, context);
    if (failure) return `step ${step} (${label}): ${failure}`;
  }
  return null;
}

async function runCloseflowSequence(seed: number, stats: CloseflowSequenceStats): Promise<string | null> {
  resetFixture();
  const ids = ["a", "b", "c", "d", "e"];
  installFixture(ids);
  const rng = rngFromSeed(seed * 104729);
  const approveProtected = seed % 2 === 0;
  const context: SequenceContext = {
    logs: installProbeRefs(ids),
    decisiveAnswers: new Map<string, AnswerKind>(),
    requested: new Set<string>(),
    closedOnce: new Set<string>(),
    stats,
    confirmations: 0,
    closeInvocations: 0,
  };
  setCloseFlowHooksForTests({
    timeoutMs: 10_000,
    confirm: async () => {
      context.confirmations += 1;
      return approveProtected;
    },
  });

  const stepFailure = await runCloseflowSteps(ids, context, rng);
  if (stepFailure) return stepFailure;

  await settleUndecidedProbes(ids, context);
  const cleanupFailure = cleanupInvariantFailure(ids, context, approveProtected);
  if (cleanupFailure) return `cleanup: ${cleanupFailure}`;
  recordSequenceStats(context);
  return null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function closeflowSeedFailure(seed: number, stats: CloseflowSequenceStats): Promise<string | null> {
  try {
    return await runCloseflowSequence(seed, stats);
  } catch (error) {
    return `threw ${errorMessage(error)}`;
  }
}

export async function runCloseflowProperty(seedCount = 128): Promise<CloseflowPropertyOutcome> {
  const stats = emptyStats();
  for (let seed = 1; seed <= seedCount; seed += 1) {
    const failure = await closeflowSeedFailure(seed, stats);
    resetFixture();
    if (failure) return { failure: `seed ${seed}: ${failure}`, stats };
  }
  return { failure: null, stats };
}
