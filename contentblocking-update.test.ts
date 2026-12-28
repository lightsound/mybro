// Cache/update pipeline tests with an in-memory cache bridge, stub network
// and fixed clock. No test here touches the real network, the real filter
// source, the filesystem or WebKit.
import { test, expect } from "nsh/test";
import { createHash } from "crypto";
import {
  activateCachedContentBlockingRules,
  rulesetStatus,
  updateContentBlockingRules,
  type CacheBridge,
  type RulesetMetadata,
} from "./src/contentblocking-update";

const FIXTURE = `[Adblock Plus 1.1]
! fixture
||tracker.example^
/ads/pixel
@@||tracker.example/allowed^
##.cosmetic
||skip.example^$important
`;

const FIXTURE_SHA = createHash("sha256").update(FIXTURE).digest("hex");
const FINGERPRINT = `cv2.${FIXTURE_SHA}`;

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const RULES_JSON = JSON.stringify([
  { trigger: { "url-filter": "tracker", "resource-type": ["script"] }, action: { type: "block" } },
  { trigger: { "url-filter": "allowed", "resource-type": ["script"] }, action: { type: "ignore-previous-rules" } },
]);

// An in-memory implementation of the native cache bridge contract. It
// models the parts the pipeline depends on: content-addressed sources,
// atomic metadata read/write, conversion statistics consistent with the
// rules bytes they describe, and activation-time sha256 verification, which
// is where native corruption detection lives.
function memoryBridge() {
  const sources = new Map<string, string>();
  const rules = new Map<string, string>();
  let metadata: string | null = null;
  const state = {
    activations: 0,
    activationsAttempted: 0,
    conversionCount: 0,
    rejectNextActivation: false,
  };
  const bridge: CacheBridge = {
    async writeSource(_dir, text) {
      const digest = sha(text);
      if (!sources.has(digest)) sources.set(digest, text);
      return digest;
    },
    async convertFile(_dir, sourceSha256) {
      state.conversionCount += 1;
      if (!sources.has(sourceSha256)) throw new Error("source unreadable");
      const fingerprint = `cv2.${sourceSha256}`;
      // The stubbed conversion output is source-shaped: each distinct source
      // produces distinct rules bytes, as the real one does.
      const json = `${RULES_JSON.slice(0, -1)},{"trigger":{"url-filter":"${sourceSha256.slice(0, 8)}"},"action":{"type":"block"}}]`;
      rules.set(fingerprint, json);
      return JSON.stringify({
        converter: "cv2",
        fingerprint,
        rulesPath: `/cache/rules/${fingerprint}.json`,
        rulesBytes: json.length,
        rulesSha256: sha(json),
        inputLines: 6,
        networkLines: 5,
        blockSourceRules: 2,
        exceptionSourceRules: 1,
        outputRules: 3,
        skipped: { cosmetic: 1, "option:important": 1 },
      });
    },
    async activate(_dir, fingerprint, rulesSha256) {
      state.activationsAttempted += 1;
      if (state.rejectNextActivation) {
        state.rejectNextActivation = false;
        return false;
      }
      const json = rules.get(fingerprint);
      if (json == null) throw new Error("rules file unreadable");
      if (sha(json) !== rulesSha256) throw new Error("rules file hash mismatch");
      state.activations += 1;
      return true;
    },
    async readMetadata() {
      return metadata;
    },
    async writeMetadata(_dir, json) {
      metadata = json;
    },
    async cleanup(_dir, keepSource, keepRules) {
      for (const key of [...sources.keys()]) {
        if (`${key}.txt` !== keepSource) sources.delete(key);
      }
      for (const key of [...rules.keys()]) {
        if (`${key}.json` !== keepRules) rules.delete(key);
      }
    },
  };
  return {
    bridge,
    state,
    sources,
    rules,
    corruptRules(fingerprint: string, mutate: (json: string) => string) {
      const json = rules.get(fingerprint);
      if (json != null) rules.set(fingerprint, mutate(json));
    },
    deleteRules(fingerprint: string) {
      rules.delete(fingerprint);
    },
    metadataText() {
      return metadata;
    },
    setMetadataText(text: string | null) {
      metadata = text;
    },
  };
}

function okResponse(body = FIXTURE, headers: Record<string, string> = {}) {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/plain", ...headers },
  });
}

function setup(overrides: Record<string, unknown> = {}) {
  const mem = memoryBridge();
  const deps = {
    baseDir: "/cache",
    sourceUrl: "https://fixture.test/easyprivacy.txt",
    fetchImpl: (async () => okResponse()) as typeof fetch,
    bridge: mem.bridge,
    now: () => "2026-06-15T12:00:00.000Z",
    ...overrides,
  };
  return { mem, deps };
}

test("a successful update persists source, rules and metadata atomically", async () => {
  const { mem, deps } = setup();
  const outcome = await updateContentBlockingRules(deps);
  expect(outcome.state).toBe("updated");
  if (outcome.state !== "updated") return;
  const metadata = outcome.metadata;

  expect(mem.sources.has(FIXTURE_SHA)).toBe(true);
  expect(mem.rules.has(FINGERPRINT)).toBe(true);
  expect(mem.metadataText()).not.toBe(null);
  expect(mem.state.activations).toBe(1);

  expect(metadata.sourceSha256).toBe(FIXTURE_SHA);
  expect(metadata.fingerprint).toBe(FINGERPRINT);
  expect(metadata.rulesBytes).toBeGreaterThan(0);
  expect(metadata.outputRules).toBe(3);
  expect(metadata.skipped.cosmetic).toBe(1);
  expect(metadata.fetchedAt).toBe("2026-06-15T12:00:00.000Z");
  expect(metadata.sourceUrl).toBe("https://fixture.test/easyprivacy.txt");
  expect(metadata.license.length).toBeGreaterThan(0);
  expect(metadata.attribution).toContain("EasyList");

  const persisted = JSON.parse(mem.metadataText()!) as RulesetMetadata;
  expect(persisted.fingerprint).toBe(FINGERPRINT);
  expect(persisted.outputRules).toBe(3);
  expect(persisted.rulesSha256).toBe(metadata.rulesSha256);

  expect(rulesetStatus().phase).toBe("active");
  expect(rulesetStatus().outputRules).toBe(3);
});

test("startup activation reuses an intact cache", async () => {
  const { mem, deps } = setup();
  const outcome = await updateContentBlockingRules(deps);
  expect(outcome.state).toBe("updated");

  const before = mem.state.activationsAttempted;
  const active = await activateCachedContentBlockingRules(deps);
  expect(active).toBe(true);
  expect(mem.state.activationsAttempted).toBe(before + 1);
  expect(rulesetStatus().phase).toBe("active");
});

test("startup activation rejects a corrupted rules file and keeps metadata untouched", async () => {
  const { mem, deps } = setup();
  await updateContentBlockingRules(deps);
  const before = mem.metadataText();

  // Same length, different bytes: the sha256 verification at activation is
  // exactly what must refuse it.
  mem.corruptRules(FINGERPRINT, (json) => json.replace("block", "BLOCK"));

  const active = await activateCachedContentBlockingRules(deps);
  expect(active).toBe(false);
  expect(rulesetStatus().phase).toBe("cache-failed");
  expect(mem.metadataText()).toBe(before);
});

test("startup activation falls back when the rules file is missing entirely", async () => {
  const { mem, deps } = setup();
  await updateContentBlockingRules(deps);
  mem.deleteRules(FINGERPRINT);
  expect(await activateCachedContentBlockingRules(deps)).toBe(false);
  expect(rulesetStatus().phase).toBe("cache-failed");
});

test("malformed or missing metadata simply leaves bundled protection", async () => {
  const { mem, deps } = setup();
  expect(await activateCachedContentBlockingRules(deps)).toBe(false);
  mem.setMetadataText("{not json");
  expect(await activateCachedContentBlockingRules(deps)).toBe(false);
  mem.setMetadataText(JSON.stringify({ format: 99 }));
  expect(await activateCachedContentBlockingRules(deps)).toBe(false);
  mem.setMetadataText(JSON.stringify({ format: 1, fingerprint: "../../etc/passwd" }));
  expect(await activateCachedContentBlockingRules(deps)).toBe(false);
});

test("a network failure preserves the previous active ruleset byte-for-byte", async () => {
  const { mem, deps } = setup();
  await updateContentBlockingRules(deps);
  const before = mem.metadataText();
  const activationsBefore = mem.state.activations;

  const outcome = await updateContentBlockingRules({
    ...deps,
    fetchImpl: (async () => {
      throw new Error("offline");
    }) as typeof fetch,
  });
  expect(outcome.state).toBe("failed");
  expect(rulesetStatus().phase).toBe("update-failed");
  expect(mem.metadataText()).toBe(before);
  expect(mem.state.activations).toBe(activationsBefore);
});

test("non-filter downloads are rejected before conversion", async () => {
  const { mem, deps } = setup();
  const outcome = await updateContentBlockingRules({
    ...deps,
    fetchImpl: (async () => okResponse("<html><body>captive portal</body></html>")) as typeof fetch,
  });
  expect(outcome.state).toBe("failed");
  if (outcome.state === "failed") expect(outcome.error).toContain("Adblock Plus");
  expect(mem.metadataText()).toBe(null);
  expect(mem.state.conversionCount).toBe(0);
});

test("oversized downloads are rejected before conversion", async () => {
  const { mem, deps } = setup();
  const big = `[Adblock Plus 1.1]\n${"!".padEnd(4 * 1024 * 1024, "x")}`;
  const outcome = await updateContentBlockingRules({
    ...deps,
    fetchImpl: (async () => okResponse(big)) as typeof fetch,
  });
  expect(outcome.state).toBe("failed");
  if (outcome.state === "failed") expect(outcome.error).toContain("too large");
  expect(mem.state.conversionCount).toBe(0);
});

test("a WebKit rejection is not persisted as the active ruleset", async () => {
  const { mem, deps } = setup();
  await updateContentBlockingRules(deps);
  const before = mem.metadataText();

  mem.state.rejectNextActivation = true;
  const outcome = await updateContentBlockingRules({
    ...deps,
    fetchImpl: (async () => okResponse(`${FIXTURE}||extra.example^\n`)) as typeof fetch,
  });
  expect(outcome.state).toBe("failed");
  if (outcome.state === "failed") expect(outcome.error).toContain("WebKit");
  expect(mem.metadataText()).toBe(before);
});

test("conversion failure is not persisted either", async () => {
  const { mem, deps } = setup();
  await updateContentBlockingRules(deps);
  const before = mem.metadataText();
  const outcome = await updateContentBlockingRules({
    ...deps,
    fetchImpl: (async () => okResponse(`${FIXTURE}||extra.example^\n`)) as typeof fetch,
    bridge: {
      ...mem.bridge,
      convertFile: async () => {
        throw new Error("conversion exploded");
      },
    },
  });
  expect(outcome.state).toBe("failed");
  expect(mem.metadataText()).toBe(before);
});

test("HTTP 304 refreshes checkedAt without rewriting the ruleset", async () => {
  const { mem, deps } = setup();
  const first = await updateContentBlockingRules({
    ...deps,
    fetchImpl: (async () => okResponse(FIXTURE, { etag: '"v1"' })) as typeof fetch,
  });
  expect(first.state).toBe("updated");

  const conversionsBefore = mem.state.conversionCount;
  const second = await updateContentBlockingRules({
    ...deps,
    fetchImpl: (async () => new Response(null, { status: 304 })) as typeof fetch,
    now: () => "2026-06-16T12:00:00.000Z",
  });
  expect(second.state).toBe("unchanged");
  expect(mem.state.conversionCount).toBe(conversionsBefore);
  const persisted = JSON.parse(mem.metadataText()!);
  expect(persisted.checkedAt).toBe("2026-06-16T12:00:00.000Z");
  expect(persisted.fetchedAt).toBe("2026-06-15T12:00:00.000Z");
});

test("conditional request headers come from the persisted metadata", async () => {
  const { deps } = setup();
  await updateContentBlockingRules({
    ...deps,
    fetchImpl: (async () => okResponse(FIXTURE, { etag: '"abc"', "last-modified": "Wed, 01 Jan 2026 00:00:00 GMT" })) as typeof fetch,
  });
  let seen: Record<string, string> = {};
  await updateContentBlockingRules({
    ...deps,
    fetchImpl: (async (_url: string, init: { headers: Record<string, string> }) => {
      seen = init.headers;
      return new Response(null, { status: 304 });
    }) as typeof fetch,
  });
  expect(seen["if-none-match"]).toBe('"abc"');
  expect(seen["if-modified-since"]).toBe("Wed, 01 Jan 2026 00:00:00 GMT");
});

test("a 304 never masks a corrupt cache: conditional headers only fly when active", async () => {
  const { mem, deps } = setup();
  // A completed update, then corruption: the rules file disappears and the
  // startup-style activation failure leaves the layer inactive.
  await updateContentBlockingRules({
    ...deps,
    fetchImpl: (async () => okResponse(FIXTURE, { etag: '"v1"' })) as typeof fetch,
  });
  mem.deleteRules(FINGERPRINT);
  const activation = await activateCachedContentBlockingRules(deps);
  expect(activation).toBe(false);
  expect(rulesetStatus().phase).toBe("cache-failed");

  // The server behaves like a proper conditional server: 304 to a request
  // with if-none-match, the full body otherwise.
  let sawConditional = false;
  let unconditional = 0;
  const server = (async (_url: string, init?: { headers?: Record<string, string> }) => {
    if (init?.headers?.["if-none-match"]) {
      sawConditional = true;
      return new Response(null, { status: 304 });
    }
    unconditional += 1;
    return okResponse(FIXTURE, { etag: '"v1"' });
  }) as typeof fetch;

  const outcome = await updateContentBlockingRules({ ...deps, fetchImpl: server });
  expect(sawConditional).toBe(false);
  expect(unconditional).toBe(1);
  expect(outcome.state).toBe("updated");
  expect(rulesetStatus().phase).toBe("active");
  // The cache is genuinely repaired: activation validates and succeeds now.
  expect(await activateCachedContentBlockingRules(deps)).toBe(true);
});

test("a successful update removes orphan cache files but never active ones", async () => {
  const { mem, deps } = setup();
  await updateContentBlockingRules(deps);
  mem.sources.set("deadbeef".repeat(8), "stale");
  mem.rules.set(`cv2.${"0".repeat(64)}`, "stale");
  const second = await updateContentBlockingRules({
    ...deps,
    fetchImpl: (async () => okResponse(`${FIXTURE}||more.example^\n`)) as typeof fetch,
  });
  expect(second.state).toBe("updated");
  // cleanup is fire-and-forget after the commit; let it settle.
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(mem.sources.has("deadbeef".repeat(8))).toBe(false);
  expect(mem.rules.has(`cv2.${"0".repeat(64)}`)).toBe(false);
  // The superseded generation is unreferenced now, so it is collected too;
  // only the active source and rules files survive.
  expect(mem.sources.has(FIXTURE_SHA)).toBe(false);
  expect(mem.metadataText()).not.toBe(null);
});

test("malformed conversion statistics are rejected", async () => {
  const { mem, deps } = setup();
  const outcome = await updateContentBlockingRules({
    ...deps,
    bridge: {
      ...mem.bridge,
      convertFile: async () => JSON.stringify({ fingerprint: "not-a-fingerprint" }),
    },
  });
  expect(outcome.state).toBe("failed");
  expect(mem.metadataText()).toBe(null);
});

test("concurrent updates share one in-flight operation", async () => {
  const { deps } = setup();
  let fetches = 0;
  const make = () => ({
    ...deps,
    fetchImpl: (async () => {
      fetches += 1;
      return okResponse();
    }) as typeof fetch,
  });
  const [a, b] = await Promise.all([
    updateContentBlockingRules(make()),
    updateContentBlockingRules(make()),
  ]);
  expect(a).toBe(b);
  expect(fetches).toBe(1);
});
