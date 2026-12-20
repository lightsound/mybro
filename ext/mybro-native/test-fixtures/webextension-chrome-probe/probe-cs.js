// Round-2 shim probe, content-script side (isolated world).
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

const facts = mybroProbeFacts("content");
// Content scripts have no connectNative in Chrome either (Lilo's channel has
// the same shape), so the echo chain is skipped here by design and the facts
// beacon is the measurement; a connectNative appearing here would itself be
// the interesting measurement.
facts.echoChain = facts.connectNative === "function" ? mybroProbeEchoChain("content", facts) : "skipped-no-connectNative";
mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "content-beacon", facts: facts });
// The title mutation is the DOM-observable fallback signal.
try {
  document.documentElement.setAttribute("data-mybro-probe", facts.shimPresent ? "shim-present" : "shim-absent");
} catch (_) { /* document_start before the root element is a measured race */ }

// Poke the worker: an MV3 worker starts when a message is delivered to it,
// so the probe does not depend on whether WebKit auto-starts workers at load.
try {
  chrome.runtime.sendMessage({ type: "mybro-probe-poke" }, function () {
    mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", {
      kind: "content-poke-returned",
      lastError: chrome.runtime.lastError ? chrome.runtime.lastError.message : null,
    });
  });
} catch (error) {
  mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "content-poke-threw", error: String(error) });
}

// M9 sender-shape measurement: ask the worker what sender it sees for this
// content script's native sendMessage, then beacon the answer verbatim.
// The response rides the native response path — its arrival is itself
// evidence that content-to-worker native messaging completes.
(function () {
  try {
    chrome.runtime.sendMessage({ type: "mybro-probe-sender-shape" }, function (response) {
      var lastError = chrome.runtime.lastError ? String(chrome.runtime.lastError.message || chrome.runtime.lastError) : null;
      mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", {
        kind: "sender-shape",
        response: response || null,
        lastError: lastError,
      });
    });
  } catch (error) {
    mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "sender-shape-threw", error: String(error) });
  }
})();
