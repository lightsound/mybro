// Round-2 shim probe, action popup side.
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

const facts = mybroProbeFacts("popup");
facts.echoChain = mybroProbeEchoChain("popup", facts);
facts.innerSize = { width: window.innerWidth, height: window.innerHeight };
facts.bodySize = document.body ? { width: document.body.offsetWidth, height: document.body.offsetHeight } : null;
mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "popup-beacon", facts: facts });
// Auto-sizing settles after presentation: the first measurement reads the
// preload-time zero size, this one the negotiated popover content size. The
// report goes over BOTH the channel and the beacon: if only one arrives,
// the transport is the measurement too.
setTimeout(function () {
  var sizeEvidence = {
    innerSize: { width: window.innerWidth, height: window.innerHeight },
    bodySize: document.body ? { width: document.body.offsetWidth, height: document.body.offsetHeight } : null,
    visible: document.visibilityState,
  };
  mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", {
    kind: "popup-size-later",
    innerSize: sizeEvidence.innerSize,
    bodySize: sizeEvidence.bodySize,
    visible: sizeEvidence.visible,
  });
  var shim = globalThis.__mybroShimCore;
  if (shim && typeof shim.call === "function") {
    shim.call("mybro", "echo", { kind: "popup-size", size: sizeEvidence }).catch(function () {});
  }
}, 800);
