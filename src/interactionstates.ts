// Wake/reopen interaction-state correlation and lifecycle deletion.
//
// The archived WKWebView state itself never enters this module — it can
// contain in-progress form data and stays opaque in native memory. This file
// only correlates tab ids with one-time registry keys and forwards deletion
// lifecycle events. Keys are session-only metadata; they are never persisted.
import { InteractionStates } from "mybro-native";

// A reopened tab receives a fresh entity id, while its captured state remains
// under the id of the tab that was closed. The first viewport mount consumes
// this correlation exactly once. Sleeping tabs need no map entry: their state
// key is the still-live entity id itself.
const reopenedKeys = new Map<string, string>();

export function rememberReopenedInteractionState(tabId: string, key: string) {
  if (tabId && key) reopenedKeys.set(tabId, key);
}

export function consumeReopenedInteractionStateKey(tabId: string): string | undefined {
  const key = reopenedKeys.get(tabId);
  if (key) reopenedKeys.delete(tabId);
  return key;
}

// The narrow native lifecycle operations. Tests substitute the whole seam —
// the closeflow hooks pattern — because the privacy-relevant evidence here is
// which lifecycle event asked for deletion, not a native implementation detail.
export interface InteractionStateOps {
  discard(keys: string[]): void;
  clear(): void;
}

function validKey(key: string): boolean {
  return key.length > 0 && key.length <= 64 && /^[A-Za-z0-9-]+$/.test(key);
}

const nativeOps: InteractionStateOps = {
  discard: (keys) => {
    void InteractionStates.discard(keys).catch(() => {});
  },
  clear: () => {
    void InteractionStates.clear().catch(() => {});
  },
};

let opsOverride: InteractionStateOps | null = null;
export function setInteractionStateOpsForTests(ops: InteractionStateOps | null) {
  opsOverride = ops;
}

function ops(): InteractionStateOps {
  return opsOverride ?? nativeOps;
}

// Deletion is fire-and-forget because teardown cannot wait on it. Invalid
// keys are filtered before crossing: native never stores them, and one bad
// correlation id must not invalidate deletion of the rest of a batch.
export function discardInteractionStates(keys: Array<string | undefined>) {
  const valid = [...new Set(keys.filter((key): key is string => !!key && validKey(key)))];
  if (!valid.length) return;
  try {
    ops().discard(valid);
  } catch {
    // lifecycle deletion must never make tab teardown throw
  }
}

// Clear History drops every saved wake/reopen state. Live webviews keep the
// back-forward lists WebKit itself owns; this only clears MyBro's registry.
export function clearInteractionStates() {
  try {
    ops().clear();
  } catch {
    // history clearing must never throw because of a dead native module
  }
}

// Test teardown: correlations are process state the next test must not inherit.
export function resetInteractionStatesForTests() {
  reopenedKeys.clear();
  opsOverride = null;
}
