// Headless integration tests of the extension consent/management flow: the
// real App, the real panel, the real production action module and the real
// AlertDialog, with only the native package engine replaced by an in-memory
// mock honoring the same contract (staging tokens are single-use, cancel
// discards, records carry stable lowercase-uuid ids, update preserves the id).
// Pure copy logic is tested directly in the test VM, where the same module
// source is imported fresh.
import { test, open, expect, type App } from "nsh/test";
import type { ExtensionRecord, InspectedExtension } from "mybro-native";
import {
  apiPermissionCopy,
  consentCopy,
  consentPlanFromInspection,
  displayName,
  hostAccessCopy,
  patternReachesEveryWebsite,
  unsupportedFeaturesCopy,
} from "./src/extensions";
import { v5StorageOf } from "./test-persistence-seed";

// ---------- pure consent-copy logic ----------

function inspectedFixture(overrides: Partial<InspectedExtension> = {}): InspectedExtension {
  return {
    token: "tok",
    sourceKind: "folder",
    sourcePath: "/ext",
    name: "Test Extension",
    version: "1.0",
    requiredPermissions: ["storage"],
    requiredHostPatterns: [],
    optionalPermissions: [],
    optionalHostPatterns: [],
    warnings: [],
    unsupportedFeatures: [],
    fileCount: 3,
    byteSize: 100,
    treeHash: "abc",
    ...overrides,
  };
}

test("host access copy treats every-website patterns as the strong sentence", () => {
  expect(hostAccessCopy(["<all_urls>"])).toBe("Read and change everything on every website you visit");
  expect(hostAccessCopy(["*://*/*"])).toBe("Read and change everything on every website you visit");
  expect(hostAccessCopy(["https://*/*"])).toBe("Read and change everything on every website you visit");
  expect(patternReachesEveryWebsite("http://*.example.com/*")).toBe(false);
});

test("host access copy lists hosts capped at four plus a count", () => {
  expect(hostAccessCopy(["https://a.example/*"])).toBe("Read and change what’s on a.example");
  expect(hostAccessCopy(["https://*.a.example/*"])).toBe("Read and change what’s on a.example and its subdomains");
  const many = hostAccessCopy([
    "https://a.example/*",
    "https://b.example/*",
    "https://c.example/*",
    "https://d.example/*",
    "https://e.example/*",
    "https://f.example/*",
  ]);
  expect(many).toBe("Read and change what’s on a.example, b.example, c.example, d.example and 2 more");
  expect(hostAccessCopy([])).toBe("No access to website content");
});

test("api permission copy covers the v1 allowlist honestly", () => {
  expect(apiPermissionCopy("storage")).toBe("Store data in the browser");
  expect(apiPermissionCopy("tabs")).toBe("See your open tabs and their addresses");
  expect(apiPermissionCopy("alarms")).toBe("Run scheduled tasks while the browser is open");
  expect(apiPermissionCopy("something-else")).toContain("something-else");
});

test("display names strip control and bidi characters and cap length", () => {
  expect(displayName("ab\u202ecd\u202cx")).toBe("abcdx");
  expect(displayName("  spaces  ")).toBe("spaces");
  expect(displayName("")).toBe("Unnamed extension");
  expect(displayName("\u200binvisible\u200b")).toBe("invisible");
  expect(displayName("x".repeat(200)).length).toBeLessThan(90);
});

test("consent copy is browser-owned, honest about host access and optionals", () => {
  const plan = consentPlanFromInspection("install", inspectedFixture({
    requiredPermissions: ["storage", "tabs"],
    requiredHostPatterns: ["http://127.0.0.1/second/*"],
    optionalPermissions: ["alarms"],
    optionalHostPatterns: ["https://optional.example/*"],
  }));
  const copy = consentCopy(plan);
  expect(copy.title).toBe("Install “Test Extension”?");
  expect(copy.description).toContain("Store data in the browser");
  expect(copy.description).toContain("See your open tabs and their addresses");
  expect(copy.description).toContain("Read and change what’s on 127.0.0.1");
  expect(copy.description).toContain("never granted in this version of MyBro");
  expect(copy.description).toContain("(optional)");
  expect(copy.confirmLabel).toBe("Install Extension");
});


test("unsupported declaration copy strips unsafe characters", () => {
  expect(unsupportedFeaturesCopy(["action buttons and popups", "bad\u202efeature"])).toBe("action buttons and popups, badfeature");
  expect(unsupportedFeaturesCopy([])).toBe("");
});

test("update consent copy names both versions", () => {
  const plan = consentPlanFromInspection("update", inspectedFixture({ version: "2.0" }), "1.0");
  const copy = consentCopy(plan);
  expect(copy.title).toContain("from 1.0");
  expect(copy.title).toContain("to 2.0");
  expect(copy.confirmLabel).toBe("Update Extension");
});

// ---------- flow integration through the real app ----------

type MockState = {
  records: ExtensionRecord[];
  inspections: Map<string, InspectedExtension>;
  calls: string[];
  nextToken: number;
};

function makeRecord(inspected: InspectedExtension, id: string, slot: number, enabled: boolean, installedAt: number): ExtensionRecord {
  return {
    id,
    name: inspected.name,
    version: inspected.version,
    enabled,
    sourceKind: inspected.sourceKind,
    activeSlot: slot,
    requiredPermissions: [...inspected.requiredPermissions],
    requiredHostPatterns: [...inspected.requiredHostPatterns],
    optionalPermissions: [...inspected.optionalPermissions],
    optionalHostPatterns: [...inspected.optionalHostPatterns],
    unsupportedFeatures: [...inspected.unsupportedFeatures],
    consentTimestamp: installedAt,
    installedAt,
    updatedAt: installedAt,
    treeHash: inspected.treeHash + ":" + slot,
    loadError: null,
    // mirrors install.rs: the inspection's chrome marker IS the route
    route: inspected.chrome ? "chrome" : "scoped",
    chromeId: inspected.chrome?.chromeId ?? null,
    zipSha256: inspected.chrome?.zipSha256 ?? null,
  };
}

// An in-memory stand-in for the native Extensions module honoring its
// contract: inspection tokens are single-use, install/update consume them,
// update preserves the id and install time, uninstall deletes the record.
function memoryExtensions(pickPath: string | null, inspected: InspectedExtension) {
  const state: MockState = {
    records: [],
    inspections: new Map(),
    calls: [],
    nextToken: 0,
  };
  let nextId = 0;
  const newUuid = () => {
    nextId += 1;
    const hex = nextId.toString(16).padStart(12, "0");
    return `00000000-0000-4000-8000-${hex}`;
  };
  const consume = (token: string): InspectedExtension => {
    const found = state.inspections.get(token);
    if (!found) throw new Error("the inspected package is no longer available; inspect it again");
    state.inspections.delete(token);
    return found;
  };
  const functions = {
    "Extensions.pickPackage": async () => {
      state.calls.push("pickPackage");
      return pickPath;
    },
    "Extensions.inspect": async (path: string) => {
      state.calls.push(`inspect:${path}`);
      if (path.includes("bad")) throw new Error("the package manifest is invalid");
      state.nextToken += 1;
      const token = `token-${state.nextToken}`;
      const copy = { ...inspected, token, sourcePath: path };
      state.inspections.set(token, copy);
      return copy;
    },
    "Extensions.discardInspection": async (token: string) => {
      state.calls.push(`discard:${token}`);
      if (!state.inspections.delete(token)) throw new Error("invalid inspection token");
    },
    "Extensions.install": async (token: string) => {
      state.calls.push(`install:${token}`);
      const found = consume(token);
      const record = makeRecord(found, newUuid(), 1, true, 1000);
      state.records = [...state.records, record];
      return state.records;
    },
    "Extensions.update": async (id: string, token: string) => {
      state.calls.push(`update:${id}:${token}`);
      const found = consume(token);
      const existing = state.records.find((record) => record.id === id);
      if (!existing) throw new Error("the extension is not installed");
      const updated = {
        ...makeRecord(found, id, existing.activeSlot + 1, existing.enabled, existing.installedAt),
        updatedAt: existing.installedAt + 500,
      };
      state.records = state.records.map((record) => (record.id === id ? updated : record));
      return state.records;
    },
    "Extensions.list": async () => state.records,
    "Extensions.setEnabled": async (id: string, enabled: boolean) => {
      state.calls.push(`setEnabled:${id}:${enabled}`);
      state.records = state.records.map((record) => (record.id === id ? { ...record, enabled } : record));
      return state.records;
    },
    "Extensions.uninstall": async (id: string) => {
      state.calls.push(`uninstall:${id}`);
      state.records = state.records.filter((record) => record.id !== id);
      return state.records;
    },
  };
  return { functions, state };
}

const FIXTURE_INSPECTED: InspectedExtension = {
  token: "",
  sourceKind: "folder",
  sourcePath: "",
  name: "Headless Test Extension",
  version: "1.0",
  requiredPermissions: ["storage", "tabs"],
  requiredHostPatterns: ["http://127.0.0.1/second/*"],
  optionalPermissions: [],
  optionalHostPatterns: [],
  warnings: [],
  unsupportedFeatures: [],
  fileCount: 3,
  byteSize: 2048,
  treeHash: "hash",
};

function baseStorage() {
  return v5StorageOf({
    tabs: {},
    spaces: [{ id: "s1", name: "Main", icon: "🏠" }],
    activeSpaceId: "s1",
    layout: null,
  });
}

async function openExtensionsPanel(app: App) {
  await app.keyboard.press("mod+t");
  await app.wait(400);
  await app.press("Show Extensions Panel");
  await app.waitFor("text:Install Extension…");
}

test("cancel before consent installs nothing and discards the staged copy", async () => {
  const mock = memoryExtensions("/ext/fixture", FIXTURE_INSPECTED);
  const app = await open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: baseStorage(),
    modules: { "mybro-native": mock.functions },
  });
  const dialogs: string[] = [];
  app.onDialog((dialog) => {
    dialogs.push(`${dialog.title}\n${dialog.message}`);
    return "Cancel";
  });
  await app.wait(1000);
  await openExtensionsPanel(app);

  await app.press("label:Install an extension from a local folder or zip");
  await app.waitUntil(() => dialogs.length === 1);
  // the consent dialog is browser-owned plain text with the honest summary:
  // declarative content-script matches appear as host access
  expect(dialogs[0]).toContain("Install “Headless Test Extension”?");
  expect(dialogs[0]).toContain("Store data in the browser");
  expect(dialogs[0]).toContain("Read and change what’s on 127.0.0.1");
  expect(dialogs[0]).toContain("Install only software you trust");

  await app.waitUntil(() => mock.state.calls.includes("discard:token-1"));
  expect(mock.state.calls.includes("install:token-1")).toBe(false);
  expect(mock.state.records.length).toBe(0);
  expect(mock.state.inspections.size).toBe(0);
  expect(app.shows("text:No extensions installed")).toBe(true);
}, 30_000);

test("a confirm answer inside the guard window cannot install", async () => {
  const mock = memoryExtensions("/ext/fixture", FIXTURE_INSPECTED);
  const app = await open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: baseStorage(),
    modules: { "mybro-native": mock.functions },
  });
  let answers = 0;
  app.onDialog(() => {
    answers += 1;
    // the first answer is instantaneous — inside the 700ms guard, so it must
    // not install; afterwards close without an action so the re-presentation
    // loop ends
    return answers === 1 ? "Install Extension" : null;
  });
  await app.wait(1000);
  await openExtensionsPanel(app);
  await app.press("label:Install an extension from a local folder or zip");
  await app.waitUntil(() => answers >= 2, { timeout: 10_000 });
  await app.wait(300);
  expect(mock.state.calls.some((call) => call.startsWith("install:"))).toBe(false);
  expect(mock.state.records.length).toBe(0);
  // the guard re-presented the dialog rather than installing
  expect(answers).toBeGreaterThanOrEqual(2);
}, 30_000);

test("confirm after the guard installs and the row appears; enable/disable/uninstall follow the dialogs", async () => {
  const mock = memoryExtensions("/ext/fixture", FIXTURE_INSPECTED);
  const app = await open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: baseStorage(),
    modules: { "mybro-native": mock.functions },
  });
  // real clock: instant answers keep re-presenting inside the guard window
  // until it lapses, which is exactly the click-guard semantic; the install
  // then completes and the flow settles.
  app.onDialog((dialog) => {
    if ((dialog.title || "").startsWith("Uninstall")) return "Uninstall";
    return "Install Extension";
  });
  await app.wait(1000);
  await openExtensionsPanel(app);
  await app.press("label:Install an extension from a local folder or zip");
  await app.waitUntil(() => mock.state.records.length === 1, { timeout: 15_000 });
  const record = mock.state.records[0]!;
  expect(/^[0-9a-f-]{36}$/.test(record.id)).toBe(true);
  expect(record.enabled).toBe(true);
  await app.waitFor("text:Headless Test Extension");
  expect(app.shows("text:Headless Test Extension")).toBe(true);

  // disable then enable through the row switch
  await app.press(`Disable ${"Headless Test Extension"}`);
  await app.waitUntil(() => mock.state.records[0]?.enabled === false);
  expect(mock.state.calls).toContain(`setEnabled:${record.id}:false`);
  await app.press(`Enable ${"Headless Test Extension"}`);
  await app.waitUntil(() => mock.state.records[0]?.enabled === true);

  // uninstall is destructive and needs its own confirmation
  await app.press("Uninstall Headless Test Extension");
  await app.waitUntil(() => mock.state.records.length === 0);
  expect(mock.state.calls).toContain(`uninstall:${record.id}`);
  await app.waitFor("text:No extensions installed");
}, 40_000);

test("validation and flow errors appear inline in the panel", async () => {
  const mock = memoryExtensions("/ext/bad-package", FIXTURE_INSPECTED);
  const app = await open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: baseStorage(),
    modules: { "mybro-native": mock.functions },
  });
  app.onDialog(() => "Cancel");
  await app.wait(1000);
  await openExtensionsPanel(app);
  await app.press("label:Install an extension from a local folder or zip");
  await app.waitFor("text:the package manifest is invalid");
  expect(app.shows("text:the package manifest is invalid")).toBe(true);
  expect(mock.state.records.length).toBe(0);
}, 30_000);

test("the picker being cancelled starts nothing", async () => {
  const mock = memoryExtensions(null, FIXTURE_INSPECTED);
  const app = await open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: baseStorage(),
    modules: { "mybro-native": mock.functions },
  });
  let dialogCount = 0;
  app.onDialog(() => {
    dialogCount += 1;
    return "Cancel";
  });
  await app.wait(1000);
  await openExtensionsPanel(app);
  await app.press("label:Install an extension from a local folder or zip");
  await app.wait(600);
  expect(mock.state.calls).toContain("pickPackage");
  expect(mock.state.calls.some((call) => call.startsWith("inspect:"))).toBe(false);
  expect(dialogCount).toBe(0);
}, 30_000);

test("panel rows render unsupported declarations only when present and keep load errors visible", async () => {
  const mock = memoryExtensions(null, FIXTURE_INSPECTED);
  const base = { ...FIXTURE_INSPECTED, token: "seeded" };
  const declared = makeRecord(
    { ...base, name: "Declared Extension", unsupportedFeatures: ["action buttons and popups", "extension commands"] },
    "00000000-0000-4000-8000-0000000000d1",
    1,
    true,
    1000,
  );
  const clean = makeRecord(
    { ...base, name: "Clean Extension", unsupportedFeatures: [] },
    "00000000-0000-4000-8000-0000000000c1",
    1,
    true,
    1000,
  );
  const broken = {
    ...makeRecord(
      { ...base, name: "Broken Extension", unsupportedFeatures: [] },
      "00000000-0000-4000-8000-0000000000b1",
      1,
      true,
      1000,
    ),
    loadError: "the active extension package is missing",
  };
  mock.state.records = [declared, clean, broken];
  const app = await open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: baseStorage(),
    modules: { "mybro-native": mock.functions },
  });
  app.onDialog(() => "Cancel");
  await app.wait(1000);
  await openExtensionsPanel(app);
  await app.waitFor("text:Declared Extension");
  expect(app.shows("text:Clean Extension")).toBe(true);
  expect(app.shows("text:the active extension package is missing")).toBe(true);
  const declarationLines = app.texts().filter((text: string) => text.startsWith("Not supported, inert:"));
  expect(declarationLines).toEqual(["Not supported, inert: action buttons and popups, extension commands"]);
}, 30_000);
