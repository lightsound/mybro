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
  const browserRoot = typeof browser !== "undefined" ? browser : null;
  const browserRuntime = browserRoot && browserRoot.runtime ? browserRoot.runtime : null;
  facts.browserType = typeof browser;
  facts.browserInstall = shim ? (shim.browserInstall || null) : null;
  facts.browserConnectIsShim = browserRuntime ? !!(browserRuntime.connect && browserRuntime.connect.__mybroShimPort) : null;
  facts.browserOnConnectInterposed = browserRuntime && browserRuntime.onConnect ? !!(browserRuntime.onConnect.addListener && browserRuntime.onConnect.addListener.__mybroInterposed) : null;
  facts.browserRuntimeSameAsChrome = browserRuntime && runtime ? browserRuntime === runtime : null;
  facts.localPortsInstall = shim ? (shim.localPortsInstall || null) : null;
  facts.connectIsShim = runtime ? !!(runtime.connect && runtime.connect.__mybroShimPort) : null;
  facts.onConnectType = runtime ? typeof runtime.onConnect : null;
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

// Messaging correctness measurement (M5). Chrome semantics under test,
// each mapped to the Lilo-measured WebKit gap that violates it:
//  - sendMessage roundtrip with callback response
//  - a message posted immediately on connect must arrive exactly once
//    (gap 18 drops it / gap 43 delivers it twice)
//  - a message posted later must still be answered (gap 60 spurious
//    disconnect when the worker itself listens to onConnect)
//  - no disconnect may fire inside the measurement window
// Reports ride the magic channel under kinds "<kind>-msg-*" so the harness
// can assert semantics independent of beacon transport.
function mybroProbeMessaging(kind) {
  const shim = globalThis.__mybroShimCore;
  const runtime = typeof chrome !== "undefined" ? chrome.runtime : null;
  function report(obj) {
    obj.kind = kind + "-msg";
    if (shim && typeof shim.call === "function") {
      shim.call("mybro", "echo", obj).catch(function () {});
    }
  }
  if (!runtime) {
    report({ phase: "init", available: "no-runtime" });
    return;
  }
  try {
    const t0 = Date.now();
    const ret = runtime.sendMessage({ type: "mybro-probe-echo", from: kind }, function (resp) {
      let err = null;
      try { err = chrome.runtime.lastError ? chrome.runtime.lastError.message : null; } catch (_) { /* */ }
      report({
        phase: "sendMessage-callback",
        ok: !!(resp && resp.pong === true),
        lastError: err,
        ms: Date.now() - t0,
        workerStartedAt: resp ? resp.workerStartedAt : null,
      });
    });
    report({ phase: "sendMessage-dispatch", thenable: !!(ret && typeof ret.then === "function") });
  } catch (error) {
    report({ phase: "sendMessage-dispatch", threw: String(error) });
  }
  try {
    const port = runtime.connect({ name: "probe-port-" + kind });
    report({ phase: "port-connect", returned: typeof port });
    const state = { replies: [], disconnectAt: null };
    port.onMessage.addListener(function (msg) {
      state.replies.push(msg);
      report({ phase: "port-reply", replyTo: msg.replyTo, times: msg.times, totalReplies: state.replies.length });
    });
    port.onDisconnect.addListener(function () {
      state.disconnectAt = Date.now();
      report({ phase: "port-disconnect", repliesReceived: state.replies.length });
    });
    try {
      port.postMessage({ n: 1 });
      report({ phase: "port-post-immediate", ok: true });
    } catch (error) {
      report({ phase: "port-post-immediate", threw: String(error) });
    }
    setTimeout(function () {
      try {
        port.postMessage({ n: 2 });
        report({ phase: "port-post-later", ok: true });
      } catch (error) {
        report({ phase: "port-post-later", threw: String(error) });
      }
    }, 1500);
    setTimeout(function () {
      const immediate = state.replies.filter(function (msg) { return msg.replyTo === 1; });
      const later = state.replies.filter(function (msg) { return msg.replyTo === 2; });
      report({
        phase: "port-summary",
        immediateReplies: immediate.length,
        immediateWorkerTimesMax: immediate.reduce(function (max, msg) { return Math.max(max, msg.times || 0); }, 0),
        laterReplies: later.length,
        disconnectedInWindow: !!state.disconnectAt,
      });
    }, 3500);
    // Worker-lifetime measurement, self-driven so no harness navigation is
    // needed: 45 s after eval (past Chrome's 30 s idle stop), connect a
    // second port. Its replies echo workerStartedAt — same value means the
    // worker never died, a newer value proves death-and-wake, no replies
    // means the wake path broke. The first port's disconnect report is
    // independent evidence of teardown propagation.
    setTimeout(function () {
      report({ phase: "lifetime-probe-start", firstDisconnected: !!state.disconnectAt });
      // The sendMessage wake measurement rides first, strictly before the
      // port probe: the port connect is a proven wake, so a message sent
      // after it could never distinguish native wake from delivery to an
      // already-running worker. Three shapes matter: a response whose
      // workerStartedAt is fresh proves wake-and-restart (Chrome's shape),
      // an immediate error is WebKit's refusal, silence inside the timeout
      // is the black hole.
      const msgStartedAt = Date.now();
      let msgSettled = false;
      const msgTimeout = setTimeout(function () {
        if (msgSettled) return;
        msgSettled = true;
        report({ phase: "lifetime-msg", outcome: "silent-12s" });
        startPortProbe();
      }, 12000);
      try {
        const msgResult = runtime.sendMessage({ type: "mybro-probe-echo", from: kind + "-lifetime" });
        Promise.resolve(msgResult).then(function (response) {
          if (msgSettled) return;
          msgSettled = true;
          clearTimeout(msgTimeout);
          report({
            phase: "lifetime-msg",
            outcome: "response",
            latencyMs: Date.now() - msgStartedAt,
            workerStartedAt: response && response.workerStartedAt,
            pong: !!(response && response.pong),
          });
          startPortProbe();
        }, function (error) {
          if (msgSettled) return;
          msgSettled = true;
          clearTimeout(msgTimeout);
          report({ phase: "lifetime-msg", outcome: "rejected", error: String(error), latencyMs: Date.now() - msgStartedAt });
          startPortProbe();
        });
      } catch (error) {
        if (!msgSettled) {
          msgSettled = true;
          clearTimeout(msgTimeout);
          report({ phase: "lifetime-msg", outcome: "threw", error: String(error) });
          startPortProbe();
        }
      }
      report({ phase: "lifetime-msg-sent" });
    }, 45000);
    function startPortProbe() {
      let second;
      try {
        second = runtime.connect({ name: "probe-port-" + kind + "-lifetime" });
      } catch (error) {
        report({ phase: "lifetime-connect", threw: String(error) });
        return;
      }
      report({ phase: "lifetime-connect", returned: typeof second });
      second.onMessage.addListener(function (msg) {
        report({ phase: "lifetime-reply", replyTo: msg.replyTo, workerStartedAt: msg.workerStartedAt });
      });
      second.onDisconnect.addListener(function () {
        report({ phase: "lifetime-disconnected" });
      });
      try {
        second.postMessage({ n: 1 });
        report({ phase: "lifetime-posted", ok: true });
      } catch (error) {
        report({ phase: "lifetime-posted", threw: String(error) });
      }
    }
  } catch (error) {
    report({ phase: "port-connect", threw: String(error) });
  }
}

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
mybroProbeMessaging("page");
mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "page-beacon", facts: facts });
