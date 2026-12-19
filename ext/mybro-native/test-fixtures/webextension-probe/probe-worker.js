// WebKit capability probe, worker side. Every measurement is defensive: the
// report must answer even when individual probes throw, because a throwing
// probe is itself the measurement.
const WASM_B64 = "AGFzbQEAAAABBwFgAn9/AX8DAgEABwcBA2FkZAAACgkBBwAgACABags=";

function probeTypeof(root, path) {
  try {
    let value = root;
    for (const part of path.split(".")) {
      if (value == null) return "undefined-chain";
      value = value[part];
    }
    return typeof value;
  } catch (error) {
    return "throws:" + String(error && error.message ? error.message : error);
  }
}

function collectNamespaces(root) {
  const out = {};
  if (!root) return out;
  for (const ns of [
    "alarms", "action", "browserAction", "commands", "contextMenus", "cookies",
    "dom", "extension", "i18n", "idle", "management", "notifications",
    "offscreen", "permissions", "privacy", "runtime", "scripting", "sidePanel",
    "storage", "tabs", "webNavigation", "webRequest", "windows",
  ]) {
    out[ns] = typeof root[ns];
  }
  return out;
}

function collectRuntimeMembers(root) {
  const out = {};
  if (!root) return out;
  for (const member of [
    "connectNative", "sendNativeMessage", "getContexts", "reload",
    "getPlatformInfo", "openOptionsPage", "getFrameId", "getDocumentId",
    "getURL", "getManifest", "sendMessage", "connect", "onMessage",
    "onConnect", "onInstalled", "onStartup", "setUninstallURL", "id",
  ]) {
    out[member] = probeTypeof(root, member);
  }
  return out;
}

function evalTest(label, make) {
  try {
    const result = make();
    return { outcome: "executed", result: String(result) };
  } catch (error) {
    return { outcome: "threw", error: String(error && error.message ? error.message : error) };
  }
}

function syncFacts() {
  const facts = {};
  facts.ua = typeof navigator !== "undefined" ? navigator.userAgent : null;
  facts.vendor = typeof navigator !== "undefined" ? navigator.vendor : null;
  facts.appVersion = typeof navigator !== "undefined" ? navigator.appVersion : null;
  facts.platform = typeof navigator !== "undefined" ? navigator.platform : null;
  try {
    facts.userAgentData = typeof navigator !== "undefined" && navigator.userAgentData
      ? {
          brands: navigator.userAgentData.brands || null,
          mobile: navigator.userAgentData.mobile,
          platform: navigator.userAgentData.platform || null,
        }
      : null;
  } catch (error) {
    facts.userAgentData = "throws:" + String(error);
  }
  facts.symbolDispose = typeof Symbol !== "undefined" ? typeof Symbol.dispose : "no-Symbol";
  facts.symbolAsyncDispose = typeof Symbol !== "undefined" ? typeof Symbol.asyncDispose : "no-Symbol";
  facts.hasBrowser = typeof browser !== "undefined";
  facts.hasChrome = typeof chrome !== "undefined";
  facts.browserEqChrome = facts.hasBrowser && facts.hasChrome ? browser === chrome : null;
  try {
    facts.browserRuntimeEqChromeRuntime = facts.hasBrowser && facts.hasChrome ? browser.runtime === chrome.runtime : null;
  } catch (error) {
    facts.browserRuntimeEqChromeRuntime = "throws";
  }
  facts.globalScope = {
    importScripts: typeof importScripts,
    window: typeof window,
    self: typeof self,
    document: typeof document,
    WorkerGlobalScope: typeof WorkerGlobalScope,
    ServiceWorkerGlobalScope: typeof ServiceWorkerGlobalScope,
    indexedDB: typeof indexedDB,
    caches: typeof caches,
    WebSocket: typeof WebSocket,
    fetch: typeof fetch,
    XMLHttpRequest: typeof XMLHttpRequest,
    SharedArrayBuffer: typeof SharedArrayBuffer,
    localStorage: typeof localStorage,
    requestIdleCallback: typeof requestIdleCallback,
    showPicker: typeof HTMLInputElement !== "undefined" ? typeof HTMLInputElement.prototype.showPicker : "no-HTMLInputElement",
  };
  try {
    facts.cryptoSubtle = typeof crypto !== "undefined" ? typeof crypto.subtle : "no-crypto";
  } catch (error) {
    facts.cryptoSubtle = "throws";
  }
  facts.isSecureContext = typeof self !== "undefined" ? self.isSecureContext : null;
  facts.browserNamespaces = collectNamespaces(typeof browser !== "undefined" ? browser : null);
  facts.chromeNamespaces = collectNamespaces(typeof chrome !== "undefined" ? chrome : null);
  facts.runtimeMembers = collectRuntimeMembers(typeof browser !== "undefined" ? browser.runtime : null);
  facts.chromeRuntimeMembers = collectRuntimeMembers(typeof chrome !== "undefined" ? chrome.runtime : null);
  facts.storageAreas = {};
  const storageRoot = typeof browser !== "undefined" ? browser.storage : typeof chrome !== "undefined" ? chrome.storage : null;
  if (storageRoot) {
    for (const area of ["local", "session", "sync", "managed"]) {
      facts.storageAreas[area] = typeof storageRoot[area];
    }
    facts.storageAreaLocalMembers = storageRoot.local
      ? {
          get: typeof storageRoot.local.get,
          set: typeof storageRoot.local.set,
          remove: typeof storageRoot.local.remove,
          clear: typeof storageRoot.local.clear,
          getBytesInUse: typeof storageRoot.local.getBytesInUse,
          onChanged: typeof storageRoot.local.onChanged,
        }
      : null;
    facts.storageOnChanged = typeof storageRoot.onChanged;
    facts.storageSetAccessLevel = typeof storageRoot.setAccessLevel;
  }
  facts.evalResult = evalTest("eval", () => eval("1+1"));
  facts.newFunctionResult = evalTest("newFunction", () => new Function("return 1+1")());
  facts.locationHref = typeof location !== "undefined" ? location.href : null;
  facts.locationOrigin = typeof location !== "undefined" ? location.origin : null;
  try {
    facts.runtimeId = (typeof browser !== "undefined" ? browser.runtime : chrome.runtime).id || null;
  } catch (error) {
    facts.runtimeId = "throws";
  }
  try {
    const manifest = (typeof browser !== "undefined" ? browser.runtime : chrome.runtime).getManifest
      ? (typeof browser !== "undefined" ? browser.runtime : chrome.runtime).getManifest()
      : null;
    facts.manifestName = manifest ? manifest.name : null;
    facts.manifestPermissionsCount = manifest && Array.isArray(manifest.permissions) ? manifest.permissions.length : null;
    facts.manifestHasOptional = manifest ? Array.isArray(manifest.optional_permissions) : null;
  } catch (error) {
    facts.manifestError = String(error && error.message ? error.message : error);
  }
  return facts;
}

const asyncResults = { wasm: "pending" };

async function wasmTest() {
  try {
    if (typeof WebAssembly === "undefined") {
      asyncResults.wasm = JSON.stringify({ ok: false, error: "WebAssembly undefined" });
      return;
    }
    const bytes = Uint8Array.from(atob(WASM_B64), (c) => c.charCodeAt(0));
    let compileError = null;
    let module = null;
    try {
      module = new WebAssembly.Module(bytes);
    } catch (error) {
      compileError = String(error && error.message ? error.message : error);
    }
    if (!module) {
      asyncResults.wasm = JSON.stringify({ ok: false, phase: "compile", error: compileError });
      return;
    }
    const instance = new WebAssembly.Instance(module);
    const sum = instance.exports.add(3, 4);
    asyncResults.wasm = JSON.stringify({ ok: sum === 7, sum });
  } catch (error) {
    asyncResults.wasm = JSON.stringify({ ok: false, phase: "outer", error: String(error && error.message ? error.message : error) });
  }
}

async function streamingWasmTest() {
  try {
    const bytes = Uint8Array.from(atob(WASM_B64), (c) => c.charCodeAt(0));
    const response = new Response(bytes, { headers: { "content-type": "application/wasm" } });
    const result = await WebAssembly.instantiateStreaming(response, {});
    asyncResults.wasmStreaming = JSON.stringify({ ok: result.instance.exports.add(1, 2) === 3 });
  } catch (error) {
    asyncResults.wasmStreaming = JSON.stringify({ ok: false, error: String(error && error.message ? error.message : error) });
  }
}

async function dynamicImportTest() {
  try {
    // MV3 workers cannot dynamically import extension files in Chrome. Measure.
    await import("./probe-empty.js");
    asyncResults.dynamicImport = JSON.stringify({ outcome: "resolved" });
  } catch (error) {
    asyncResults.dynamicImport = JSON.stringify({ outcome: "threw", error: String(error && error.message ? error.message : error) });
  }
}

async function getContextsTest() {
  const root = typeof browser !== "undefined" ? browser.runtime : typeof chrome !== "undefined" ? chrome.runtime : null;
  if (!root || typeof root.getContexts !== "function") {
    asyncResults.getContexts = JSON.stringify({ outcome: "absent" });
    return;
  }
  try {
    const contexts = await root.getContexts({});
    asyncResults.getContexts = JSON.stringify({ outcome: "resolved", contexts });
  } catch (error) {
    asyncResults.getContexts = JSON.stringify({ outcome: "threw", error: String(error && error.message ? error.message : error) });
  }
}

async function permissionsTest() {
  const root = typeof browser !== "undefined" ? browser.permissions : typeof chrome !== "undefined" ? chrome.permissions : null;
  if (!root) {
    asyncResults.permissions = JSON.stringify({ outcome: "namespace-absent" });
    return;
  }
  const out = { outcome: "present", members: {} };
  for (const member of ["getAll", "contains", "request", "remove", "onAdded", "onRemoved"]) {
    out.members[member] = typeof root[member];
  }
  if (typeof root.getAll === "function") {
    try {
      const all = await root.getAll();
      out.getAll = all;
    } catch (error) {
      out.getAllError = String(error && error.message ? error.message : error);
    }
  }
  if (typeof root.contains === "function") {
    try {
      out.containsNativeMessaging = await root.contains({ permissions: ["nativeMessaging"] });
    } catch (error) {
      out.containsError = String(error && error.message ? error.message : error);
    }
  }
  asyncResults.permissions = JSON.stringify(out);
}

async function platformInfoTest() {
  const root = typeof browser !== "undefined" ? browser.runtime : typeof chrome !== "undefined" ? chrome.runtime : null;
  if (!root || typeof root.getPlatformInfo !== "function") {
    asyncResults.platformInfo = JSON.stringify({ outcome: "absent" });
    return;
  }
  try {
    asyncResults.platformInfo = JSON.stringify({ outcome: "resolved", info: await root.getPlatformInfo() });
  } catch (error) {
    asyncResults.platformInfo = JSON.stringify({ outcome: "threw", error: String(error && error.message ? error.message : error) });
  }
}

function websocketTest(wsUrl) {
  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    const finish = (outcome, extra) => {
      if (settled) return;
      settled = true;
      resolve(JSON.stringify({ outcome, elapsedMs: Date.now() - started, ...extra }));
    };
    let socket = null;
    try {
      socket = new WebSocket(wsUrl);
    } catch (error) {
      finish("constructor-threw", { error: String(error && error.message ? error.message : error) });
      return;
    }
    const timer = setTimeout(() => {
      try { socket.close(); } catch {}
      finish("timeout-no-echo", { readyState: socket.readyState });
    }, 4000);
    socket.onopen = () => {
      try {
        socket.send("probe-echo");
      } catch (error) {
        clearTimeout(timer);
        finish("send-threw", { error: String(error && error.message ? error.message : error) });
      }
    };
    socket.onmessage = (event) => {
      clearTimeout(timer);
      finish(event.data === "probe-echo" ? "echo-ok" : "echo-mismatch", { data: String(event.data).slice(0, 64) });
      try { socket.close(); } catch {}
    };
    socket.onerror = () => {
      clearTimeout(timer);
      finish("error-event", { readyState: socket.readyState });
    };
    socket.onclose = (event) => {
      clearTimeout(timer);
      finish("closed-before-echo", { code: event.code, reason: event.reason || null });
    };
  });
}

const startupFacts = syncFacts();
wasmTest();
streamingWasmTest();
dynamicImportTest();
getContextsTest();
permissionsTest();
platformInfoTest();

const api = typeof browser !== "undefined" ? browser : chrome;
api.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.type === "probe-report") {
    sendResponse({
      facts: startupFacts,
      async: { ...asyncResults },
      senderUrl: sender && sender.url ? sender.url : null,
      senderTabUrl: sender && sender.tab && sender.tab.url ? sender.tab.url : null,
    });
    return false;
  }
  if (message && message.type === "probe-report-again") {
    sendResponse({ async: { ...asyncResults } });
    return false;
  }
  if (message && message.type === "probe-ws") {
    websocketTest(message.url).then((result) => sendResponse({ ws: result }));
    return true;
  }
  sendResponse({ error: "unknown probe message" });
  return false;
});
