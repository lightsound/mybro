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
  const browserRoot = typeof browser !== "undefined" ? browser : null;
  const browserRuntime = browserRoot && browserRoot.runtime ? browserRoot.runtime : null;
  facts.browserType = typeof browser;
  facts.browserInstall = shim ? (shim.browserInstall || null) : null;
  facts.browserConnectIsShim = browserRuntime ? !!(browserRuntime.connect && browserRuntime.connect.__mybroShimPort) : null;
  facts.browserOnConnectInterposed = browserRuntime && browserRuntime.onConnect ? !!(browserRuntime.onConnect.addListener && browserRuntime.onConnect.addListener.__mybroInterposed) : null;
  facts.browserRuntimeSameAsChrome = browserRuntime && runtime ? browserRuntime === runtime : null;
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
  chrome.runtime.sendMessage({ type: "mybro-probe-poke" }, function (response) {
    mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", {
      kind: "content-poke-returned",
      pong: !!(response && response.pong),
      lastError: chrome.runtime.lastError ? chrome.runtime.lastError.message : null,
    });
  });
} catch (error) {
  mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "content-poke-threw", error: String(error) });
}

// M9 round-5 content-port measurement: the first post is deliberately made
// before any connection handshake could complete, reproducing the native
// drop/duplicate shape the shim bridge exists to correct. The worker echoes
// n/count back; the summary is the harness oracle for exactly-once ordered
// delivery in both directions.
(function () {
  try {
    const port = chrome.runtime.connect({ name: "probe-port-content" });
    const replies = [];
    let summarySent = false;
    const sendSummary = function () {
      if (summarySent) return;
      summarySent = true;
      mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", {
        kind: "content-port-summary",
        replies: replies,
        replyCount: replies.length,
      });
      // The measurement must not become a keepalive: native open ports are
      // one of WebKit's worker-lifetime inputs, and the later zombie/wake
      // phases measure lifecycle without a content-port-held worker.
      try { port.disconnect(); } catch (_) { /* already closed */ }
    };
    port.onMessage.addListener(function (message) {
      replies.push({
        replyTo: message && message.replyTo,
        times: message && message.times,
        workerStartedAt: message && message.workerStartedAt,
      });
      mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", {
        kind: "content-port-reply",
        replyTo: message && message.replyTo,
        times: message && message.times,
        workerStartedAt: message && message.workerStartedAt,
      });
      if (replies.length === 2) setTimeout(sendSummary, 50);
    });
    port.onDisconnect.addListener(function () {
      mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", {
        kind: "content-port-disconnect",
        lastError: chrome.runtime.lastError ? String(chrome.runtime.lastError.message || chrome.runtime.lastError) : null,
        replies: replies,
      });
    });
    port.postMessage({ n: 1 });
    setTimeout(function () {
      try {
        port.postMessage({ n: 2 });
      } catch (error) {
        mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "content-port-post2-threw", error: String(error) });
      }
    }, 800);
    // The window covers the broker's measured zombie ladder (~14 s in the
    // fixed4 run) with margin: a connect issued seconds before the worker's
    // death is delivered by the recovery generation, and exactly-once ordered
    // delivery through that recovery is precisely what this measurement
    // proves. Healthy shapes finish in milliseconds on the early path above;
    // only failure shapes pay the full window.
    setTimeout(sendSummary, 32000);
  } catch (error) {
    mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "content-port-connect-threw", error: String(error) });
  }
})();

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
