// Round-2 shim probe, service worker side. Reports through the magic
// channel (the measurement) and a loopback beacon (the control).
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

const facts = mybroProbeFacts("worker");
facts.echoChain = mybroProbeEchoChain("worker", facts);
mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "worker-beacon", facts: facts });

// The raw channel test, independent of the shim client: does a bare
// connectNative port connect, stay open, and carry a message? onDisconnect
// firing is the visible failure signal; lastError carries WebKit's reason.
try {
  const rawPort = chrome.runtime.connectNative("app.mybro.channel");
  mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "worker-raw-connect", portType: typeof rawPort });
  rawPort.onDisconnect.addListener(function () {
    let lastError = null;
    try { lastError = chrome.runtime.lastError ? chrome.runtime.lastError.message : null; } catch (_) { /* */ }
    mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "worker-raw-disconnect", lastError: lastError });
  });
  rawPort.onMessage.addListener(function (message) {
    mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "worker-raw-message", messageType: typeof message });
  });
  try {
    rawPort.postMessage({ probe: "raw" });
    mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "worker-raw-posted" });
  } catch (error) {
    mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "worker-raw-post-threw", error: String(error) });
  }
} catch (error) {
  mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "worker-raw-connect-threw", error: String(error) });
}

// The Bitwarden measurement: background-side getContexts, asked the way
// isPopupOpen() asks it. The worker starts long before the action is
// performed, so rounds repeat: the assertion is that SOME round while the
// popover is on screen reports a POPUP entry. Whether rounds keep arriving
// at all is itself worker-lifetime evidence (M5 territory, observed here
// first). The worker owns no document, so there is no own-entry check.
function mybroProbeWorkerContextsRound(seq) {
  const runtime = typeof chrome !== "undefined" ? chrome.runtime : null;
  const shim = globalThis.__mybroShimCore;
  if (!shim || typeof shim.call !== "function" || !runtime || typeof runtime.getContexts !== "function") {
    if (shim && typeof shim.call === "function") {
      shim.call("mybro", "echo", {
        kind: "worker-contexts", seq: seq,
        available: runtime ? typeof runtime.getContexts : "no-runtime",
        installDiagnostic: shim.getContextsInstall || null,
      }).catch(function () {});
    }
    return;
  }
  runtime.getContexts({}).then(function (contexts) {
    shim.call("mybro", "echo", {
      kind: "worker-contexts",
      seq: seq,
      available: "function",
      count: contexts.length,
      types: contexts.map(function (entry) { return entry.contextType; }),
      popupPresent: contexts.some(function (entry) { return entry.contextType === "POPUP"; }),
      installDiagnostic: shim.getContextsInstall || null,
    }).catch(function () {});
  }).catch(function (error) {
    shim.call("mybro", "echo", { kind: "worker-contexts", seq: seq, error: String(error) }).catch(function () {});
  });
}
var mybroWorkerContextSeq = 0;
function mybroProbeWorkerContexts() {
  mybroWorkerContextSeq += 1;
  mybroProbeWorkerContextsRound(mybroWorkerContextSeq);
  if (mybroWorkerContextSeq < 16) {
    setTimeout(mybroProbeWorkerContexts, 500);
  }
}
mybroProbeWorkerContexts();

// A listener so content-script messages are valid deliveries that start the
// worker (MV3 workers start on demand); the probe content script pokes it.
try {
  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (message && message.type === "mybro-probe-poke") {
      mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "worker-poked" });
      sendResponse({ pong: true });
      return false;
    }
    return false;
  });
} catch (_) { /* absence of onMessage is itself visible through missing pokes */ }
