// Round-2 shim probe, extension page side.
// Every measurement is defensive: a throwing probe is itself the measurement.
function mybroProbeFacts(contextKind) {
  const facts = { context: contextKind };
  const shim = globalThis.__mybroShimCore;
  facts.shimPresent = !!shim;
  facts.shimEntry = shim
    ? { worker: !!shim.workerEntry, page: !!shim.pageEntry, content: !!shim.contentEntry }
    : null;
  facts.shimIsWorker = shim ? !!shim.isWorker : null;
  facts.symbolDispose = typeof Symbol !== "undefined" ? typeof Symbol.dispose : "no-Symbol";
  facts.symbolAsyncDispose = typeof Symbol !== "undefined" ? typeof Symbol.asyncDispose : "no-Symbol";
  try {
    facts.ua = typeof navigator !== "undefined" ? navigator.userAgent : null;
    facts.vendor = typeof navigator !== "undefined" && "vendor" in navigator ? navigator.vendor : "absent";
  } catch (error) {
    facts.ua = "throws:" + String(error);
  }
  try {
    facts.userAgentData = typeof navigator !== "undefined" && navigator.userAgentData
      ? {
          brands: navigator.userAgentData.brands || null,
          platform: navigator.userAgentData.platform || null,
          mobile: navigator.userAgentData.mobile,
        }
      : null;
  } catch (error) {
    facts.userAgentData = "throws:" + String(error);
  }
  const runtime = typeof chrome !== "undefined" ? chrome.runtime : null;
  facts.connectNative = runtime ? typeof runtime.connectNative : "no-runtime";
  facts.sendNativeMessage = runtime ? typeof runtime.sendNativeMessage : "no-runtime";
  facts.runtimeId = runtime && runtime.id ? runtime.id : null;
  return facts;
}

function mybroProbeEchoChain(kind, facts) {
  const shim = globalThis.__mybroShimCore;
  if (!shim || typeof shim.call !== "function") {
    return "no-shim-call";
  }
  shim.call("mybro", "echo", { kind: kind + "-facts", facts: facts }).then(function (reply) {
    shim.call("mybro", "echo", {
      kind: kind + "-roundtrip",
      replyNative: reply && reply.native ? reply.native : null,
      replyExtensionId: reply && reply.extensionId ? reply.extensionId : null,
      replyRole: reply && reply.role ? reply.role : null,
      echoReturned: !!(reply && reply.echo),
    }).catch(function () { /* absence is the measurement */ });
  }).catch(function () { /* absence is the measurement */ });
  return "chain-started";
}

function mybroProbeBeacon(url, payload) {
  try {
    fetch(url, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify(payload),
    }).catch(function () { /* the beacon itself is best-effort */ });
  } catch (_) { /* no fetch in this context is also a measurement */ }
}


// runtime.getContexts measurement: self-referential — the popup (or tab
// page) must see its own document URL in the survey while it is open,
// classified with its own context type. Also measures the filter shape and
// the callback calling convention, because Bitwarden awaits the promise
// form and Chrome documents both.
function mybroProbeContexts(kind) {
  const runtime = typeof chrome !== "undefined" ? chrome.runtime : null;
  const shim = globalThis.__mybroShimCore;
  if (!shim || typeof shim.call !== "function") return;
  const report = { kind: kind + "-contexts" };
  if (!runtime) {
    report.available = "no-runtime";
    shim.call("mybro", "echo", report).catch(function () {});
    return;
  }
  report.available = typeof runtime.getContexts;
  report.installDiagnostic = shim.getContextsInstall || null;
  report.sameRuntimeObject = shim.getContextsRuntimeObject ? shim.getContextsRuntimeObject === runtime : null;
  report.runtimeExtensible = shim.getContextsRuntimeExtensible !== undefined ? shim.getContextsRuntimeExtensible : null;
  if (typeof runtime.getContexts !== "function") {
    shim.call("mybro", "echo", report).catch(function () {});
    return;
  }
  const own = typeof location !== "undefined" ? location.href : null;
  runtime.getContexts({}).then(function (contexts) {
    const mine = contexts.filter(function (entry) { return entry.documentUrl === own; });
    report.count = contexts.length;
    report.types = contexts.map(function (entry) { return entry.contextType; });
    report.ownEntryType = mine.length ? mine[0].contextType : null;
    report.backgroundPresent = contexts.some(function (entry) { return entry.contextType === "BACKGROUND"; });
    report.shape = contexts.length ? {
      hasContextId: typeof contexts[0].contextId === "string",
      hasDocumentOrigin: typeof contexts[0].documentOrigin === "string",
      hasTabId: typeof contexts[0].tabId === "number",
      hasWindowId: typeof contexts[0].windowId === "number",
      hasFrameId: typeof contexts[0].frameId === "number",
      hasIncognito: typeof contexts[0].incognito === "boolean",
    } : null;
    return runtime.getContexts({ contextTypes: ["POPUP"] });
  }).then(function (filtered) {
    report.filterPopupCount = filtered.length;
    report.filterHonored = filtered.every(function (entry) { return entry.contextType === "POPUP"; });
    // callback convention: Chrome fires the callback instead of promising
    let callbackFired = false;
    runtime.getContexts({}, function () { callbackFired = true; });
    setTimeout(function () {
      report.callbackFired = callbackFired;
      shim.call("mybro", "echo", report).catch(function () {});
    }, 200);
  }).catch(function (error) {
    report.error = String(error);
    shim.call("mybro", "echo", report).catch(function () {});
  });
}

const facts = mybroProbeFacts("page");
facts.echoChain = mybroProbeEchoChain("page", facts);
mybroProbeContexts("page");
mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "page-beacon", facts: facts });
