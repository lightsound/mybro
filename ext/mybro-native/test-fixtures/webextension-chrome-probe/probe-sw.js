// Round-2 shim probe, service worker side. Reports through the magic
// channel (the measurement) and a loopback beacon (the control).
// Every measurement is defensive: a throwing probe is itself the measurement.
// workerStartedAt is the restart detector: a suspended worker that later
// answers again re-evaluated this file, so the value changes — the lifetime
// measurement never needs to infer a death from silence.
var workerStartedAt = Date.now();
var workerHandledMessages = 0;
function mybroProbeFacts(contextKind) {
  const facts = { context: contextKind };
  const shim = globalThis.__mybroShimCore;
  facts.shimPresent = !!shim;
  facts.shimError = globalThis.__mybroShimError ? String(globalThis.__mybroShimError).slice(0, 500) : null;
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
  facts.onConnectIsShimEvent = runtime ? !!(runtime.onConnect && runtime.onConnect._listeners) : null;
  try {
    const cd = Object.getOwnPropertyDescriptor(runtime, "connect");
    const od = Object.getOwnPropertyDescriptor(runtime, "onConnect");
    facts.connectDesc = cd ? { writable: !!cd.writable, configurable: !!cd.configurable, hasValue: "value" in cd } : "inherited-or-absent";
    facts.onConnectDesc = od ? { writable: !!od.writable, configurable: !!od.configurable, hasValue: "value" in od } : "inherited-or-absent";
  } catch (error) {
    facts.connectDesc = "throws:" + String(error);
  }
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

// The minimal beacon fires before ANY measurement: if it is ever missing
// while later beacons exist, facts collection itself is the thrower. If it
// is missing outright, the probe never evaluated — the worker either never
// started or its eval died with the shim, and no amount of shim-side
// try/catch can see that from inside.
mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", {
  kind: "worker-alive",
  shimPresent: !!globalThis.__mybroShimCore,
  shimError: globalThis.__mybroShimError ? String(globalThis.__mybroShimError).slice(0, 500) : null,
});
let facts = {};
try {
  facts = mybroProbeFacts("worker");
} catch (error) {
  facts = { context: "worker", factsThrew: String(error && error.stack || error).slice(0, 500) };
}
facts.echoChain = mybroProbeEchoChain("worker", facts);
mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "worker-beacon", facts: facts });

// Fixture-only zombie control. The browser-owned test hook sends this event
// through the same worker transport as production events; the probe then
// wedges its event loop synchronously, reproducing the measured zombie shape
// (channel open, event loop dead) on demand instead of depending on a race
// in the operating system. The echo is posted before the wedge as proof the
// command was consumed. Finite duration is only a cleanup backstop — the
// recovery ladder is expected to kill the process long before it ends.
try {
  const shim = globalThis.__mybroShimCore;
  if (shim && typeof shim.addEventListener === "function") {
    shim.addEventListener("mybro", "testWedge", function () {
      try {
        shim.call("mybro", "echo", {
          kind: "worker-wedge-started",
          workerStartedAt: workerStartedAt,
        }).catch(function () {});
      } catch (_) { /* the wedge is the measurement even if echo fails */ }
      const wedgeEnd = Date.now() + 45000;
      while (Date.now() < wedgeEnd) { /* intentionally busy: the zombie shape */ }
    });
  }
} catch (_) { /* fixture control absence leaves the natural measurements intact */ }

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
  const askedAt = Date.now();
  // Hang watchdog: a getContexts promise that neither resolves nor rejects
  // within 2 s is the direct evidence of the call itself wedging — the
  // silent-rounds alternative explanations are process death (the round-tick
  // beacons stop too) and echo-channel loss (beacons continue). One report
  // per round at most, and late resolutions still report normally.
  let settled = false;
  setTimeout(function () {
    if (!settled) {
      shim.call("mybro", "echo", { kind: "worker-contexts", seq: seq, hang: true, ms: Date.now() - askedAt }).catch(function () {});
    }
  }, 2000);
  runtime.getContexts({}).then(function (contexts) {
    settled = true;
    shim.call("mybro", "echo", {
      kind: "worker-contexts",
      seq: seq,
      available: "function",
      count: contexts.length,
      types: contexts.map(function (entry) { return entry.contextType; }),
      popupPresent: contexts.some(function (entry) { return entry.contextType === "POPUP"; }),
      ms: Date.now() - askedAt,
      installDiagnostic: shim.getContextsInstall || null,
    }).catch(function () {});
  }).catch(function (error) {
    settled = true;
    shim.call("mybro", "echo", { kind: "worker-contexts", seq: seq, error: String(error) }).catch(function () {});
  });
}
var mybroWorkerContextSeq = 0;
function mybroProbeWorkerContexts() {
  mybroWorkerContextSeq += 1;
  // Channel-independent liveness proof, generation-stamped: the tick fires
  // whether or not getContexts resolves and whether or not the echo channel
  // survives, so its absence in the beacon stream is the worker's death
  // certificate and its presence with missing echoes is the channel's. Every
  // fourth round only — per-round ticking flooded the beacon transport past
  // ~10 rapid posts in run23 and the flood itself became measurement noise.
  if (mybroWorkerContextSeq % 4 === 1) {
    mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", {
      kind: "worker-round-tick", seq: mybroWorkerContextSeq, workerStartedAt: workerStartedAt,
    });
  }
  mybroProbeWorkerContextsRound(mybroWorkerContextSeq);
  // 240 rounds cover two minutes per generation: the popup measurement
  // window must never starve merely because a healthy worker hit an
  // emission cap — that was part of the run19/21 flake shape. Echo volume
  // stays bounded because generations are short-lived in practice.
  if (mybroWorkerContextSeq < 240) {
    setTimeout(mybroProbeWorkerContexts, 500);
  }
}
mybroProbeWorkerContexts();

// A listener so content-script messages are valid deliveries that start the
// worker (MV3 workers start on demand); the probe content script pokes it.
function mybroWorkerMsgReport(obj) {
  const shim = globalThis.__mybroShimCore;
  obj.workerStartedAt = workerStartedAt;
  obj.workerHandled = workerHandledMessages;
  if (shim && typeof shim.call === "function") {
    shim.call("mybro", "echo", obj).catch(function () {});
  }
}

try {
  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (message && message.type === "mybro-probe-poke") {
      mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "worker-poked" });
      sendResponse({ pong: true });
      return false;
    }
    if (message && message.type === "mybro-probe-sender-shape") {
      // M9 measurement: what WebKit actually constructs for the sender of a
      // content-script message. Bitwarden's autofill chain keys on
      // sender.tab.id and sender.frameId; if either is absent or malformed
      // the whole injection chain dies inside processing — the exact shape
      // decides whether the browser must patch sender construction (Lilo
      // does) or look elsewhere for the failure.
      var senderShape = { senderType: typeof sender };
      try {
        senderShape.senderKeys = sender ? Object.keys(sender).sort() : null;
        senderShape.frameId = sender ? sender.frameId : undefined;
        senderShape.tabType = sender ? typeof sender.tab : "no-sender";
        senderShape.tabKeys = sender && sender.tab ? Object.keys(sender.tab).sort() : null;
        senderShape.tabId = sender && sender.tab ? sender.tab.id : undefined;
        senderShape.tabUrl = sender && sender.tab ? sender.tab.url : undefined;
        senderShape.url = sender ? sender.url : undefined;
      } catch (shapeError) {
        senderShape.shapeError = String(shapeError);
      }
      sendResponse(senderShape);
      // M9 scripting primitive measurement: the exact call shape Bitwarden's
      // autofill chain funnels into — files-based executeScript targeting
      // the frame the message came from. The outcome decides whether the
      // measured triggerAutofillScriptInjection failure is WebKit's
      // scripting implementation or something above it.
      if (sender && sender.tab && typeof sender.tab.id === "number") {
        try {
          var target = { tabId: sender.tab.id };
          if (typeof sender.frameId === "number") target.frameIds = [sender.frameId];
          chrome.scripting.executeScript({ target: target, files: ["probe-inject.js"] }, function (results) {
            var lastError = chrome.runtime.lastError ? String(chrome.runtime.lastError.message || chrome.runtime.lastError) : null;
            mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", {
              kind: "scripting-result",
              lastError: lastError,
              resultType: typeof results,
              resultCount: results && results.length,
              firstResult: results && results[0] ? { frameId: results[0].frameId, resultType: typeof results[0].result, errorType: typeof results[0].error } : null,
            });
          });
        } catch (error) {
          mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "scripting-threw", error: String(error) });
        }
        // The API surface Bitwarden's injection chain reads, measured exactly
        // where failure would hide: the ExecutionWorld enum (Bitwarden reads
        // .ISOLATED off it — absent means a TypeError before any injection),
        // the enum values, and the webNavigation/webRequest surface the
        // wider autofill flow touches.
        try {
          var scriptingApi = chrome.scripting || null;
          mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", {
            kind: "scripting-surface",
            executionWorldType: scriptingApi ? typeof scriptingApi.ExecutionWorld : "no-scripting",
            executionWorldKeys: scriptingApi && scriptingApi.ExecutionWorld ? Object.keys(scriptingApi.ExecutionWorld) : null,
            isolatedValue: scriptingApi && scriptingApi.ExecutionWorld ? scriptingApi.ExecutionWorld.ISOLATED : undefined,
            webNavigationType: typeof chrome.webNavigation,
            webNavigationKeys: chrome.webNavigation ? Object.keys(chrome.webNavigation).sort() : null,
            webNavigationGetFrameType: chrome.webNavigation ? typeof chrome.webNavigation.getFrame : "no-namespace",
            webNavigationGetAllFramesType: chrome.webNavigation ? typeof chrome.webNavigation.getAllFrames : "no-namespace",
            webNavigationOnCommittedType: chrome.webNavigation ? typeof chrome.webNavigation.onCommitted : "no-namespace",
            webRequestType: typeof chrome.webRequest,
            privacyType: typeof chrome.privacy,
          });
        } catch (error) {
          mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "surface-threw", error: String(error) });
        }
        // Bitwarden's exact call variant: injectImmediately plus the world
        // parameter — measured separately so a partial-implementation
        // rejection isolates the offending field.
        try {
          chrome.scripting.executeScript({
            target: target,
            files: ["probe-inject.js"],
            injectImmediately: true,
            world: (chrome.scripting.ExecutionWorld && chrome.scripting.ExecutionWorld.ISOLATED) || "ISOLATED",
          }, function (results) {
            var lastError = chrome.runtime.lastError ? String(chrome.runtime.lastError.message || chrome.runtime.lastError) : null;
            mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", {
              kind: "scripting-bitwarden-variant",
              lastError: lastError,
              resultCount: results && results.length,
            });
          });
        } catch (error) {
          mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "bitwarden-variant-threw", error: String(error) });
        }
        // webNavigation method semantics, measured exactly as Lilo's patch
        // layer describes them: WebKit rejects where Chrome resolves null.
        // Valid frame, absent frame and absent tab are the three shapes the
        // corrective layer must translate.
        try {
          var wn = chrome.webNavigation || null;
          if (wn && typeof wn.getFrame === "function") {
            chrome.webNavigation.getFrame({ tabId: sender.tab.id, frameId: 0 }, function (frame) {
              var le = chrome.runtime.lastError ? String(chrome.runtime.lastError.message || chrome.runtime.lastError) : null;
              mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", {
                kind: "webnav-getframe-valid",
                lastError: le,
                frameType: typeof frame,
                frameKeys: frame ? Object.keys(frame).sort() : null,
                frameId: frame ? frame.frameId : undefined,
                url: frame ? frame.url : undefined,
              });
            });
            chrome.webNavigation.getFrame({ tabId: sender.tab.id, frameId: 424242 }, function (frame) {
              var le = chrome.runtime.lastError ? String(chrome.runtime.lastError.message || chrome.runtime.lastError) : null;
              mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", {
                kind: "webnav-getframe-absent-frame",
                lastError: le,
                frameType: typeof frame,
                frameValue: frame === null ? "null" : typeof frame,
              });
            });
            chrome.webNavigation.getFrame({ tabId: 99999999, frameId: 0 }, function (frame) {
              var le = chrome.runtime.lastError ? String(chrome.runtime.lastError.message || chrome.runtime.lastError) : null;
              mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", {
                kind: "webnav-getframe-absent-tab",
                lastError: le,
                frameType: typeof frame,
                frameValue: frame === null ? "null" : typeof frame,
              });
            });
          } else {
            mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "webnav-getframe-missing", methodType: wn ? typeof wn.getFrame : "no-namespace" });
          }
          if (wn && typeof wn.getAllFrames === "function") {
            chrome.webNavigation.getAllFrames({ tabId: sender.tab.id }, function (frames) {
              var le = chrome.runtime.lastError ? String(chrome.runtime.lastError.message || chrome.runtime.lastError) : null;
              mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", {
                kind: "webnav-getallframes-valid",
                lastError: le,
                count: frames ? frames.length : undefined,
                firstKeys: frames && frames[0] ? Object.keys(frames[0]).sort() : null,
              });
            });
            chrome.webNavigation.getAllFrames({ tabId: 99999999 }, function (frames) {
              var le = chrome.runtime.lastError ? String(chrome.runtime.lastError.message || chrome.runtime.lastError) : null;
              mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", {
                kind: "webnav-getallframes-absent-tab",
                lastError: le,
                framesType: typeof frames,
                framesValue: frames === null ? "null" : Array.isArray(frames) ? "array" : typeof frames,
              });
            });
          } else {
            mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "webnav-getallframes-missing", methodType: wn ? typeof wn.getAllFrames : "no-namespace" });
          }
        } catch (error) {
          mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "webnav-methods-threw", error: String(error) });
        }
      } else {
        mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "scripting-skipped-no-tab" });
      }
      return false;
    }
    if (message && message.type === "mybro-probe-echo") {
      workerHandledMessages += 1;
      // synchronous sendResponse — the roundtrip timing measures WebKit's
      // native sendMessage path worker-ward.
      sendResponse({ pong: true, echoFrom: message.from, workerStartedAt: workerStartedAt, handled: workerHandledMessages });
      mybroWorkerMsgReport({ kind: "worker-echo-served", echoFrom: message.from });
      return false;
    }
    return false;
  });
} catch (_) { /* absence of onMessage is itself visible through missing pokes */ }

// Port-side measurement. Chrome semantics under test, each mapped to the
// Lilo-measured WebKit gap that would violate it:
//  - a message posted by the opener before the connection completes must
//    arrive exactly once (gaps 18 dropped / 43 duplicated)
//  - the port must not disconnect spuriously when the worker itself also
//    listens to onConnect (gap 60)
//  - replies must reach the context that opened the port and only it
//    (gap 89 identity)
try {
  chrome.runtime.onConnect.addListener(function (port) {
    if (!port || typeof port.name !== "string" || port.name.indexOf("probe-port") !== 0) return;
    const counts = {};
    const senderFacts = (function (sender) {
      if (!sender || typeof sender !== "object") return { present: false };
      return {
        present: true,
        id: sender.id || null,
        url: sender.url || null,
        frameId: typeof sender.frameId === "number" ? sender.frameId : null,
        documentId: sender.documentId || null,
        tabId: sender.tab && typeof sender.tab.id === "number" ? sender.tab.id : null,
        tabUrl: sender.tab && typeof sender.tab.url === "string" ? sender.tab.url : null,
      };
    })(port.sender);
    mybroWorkerMsgReport({ kind: "worker-onconnect", portName: port.name, sender: senderFacts });
    if (port.name === "probe-port-content") {
      mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", {
        kind: "worker-content-sender",
        portName: port.name,
        sender: senderFacts,
      });
    }
    // Independent transport: the echo channel is exactly what a broken
    // delivery path would silence, so the connect arrival also beacons —
    // its absence then isolates the break to before the listener.
    mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "worker-onconnect-seen", portName: port.name });
    port.onMessage.addListener(function (msg) {
      workerHandledMessages += 1;
      const n = msg && typeof msg.n === "number" ? msg.n : -1;
      counts[n] = (counts[n] || 0) + 1;
      mybroWorkerMsgReport({ kind: "worker-port-message", portName: port.name, n: n, times: counts[n] });
      try {
        port.postMessage({ replyTo: n, times: counts[n], workerStartedAt: workerStartedAt });
      } catch (error) {
        mybroWorkerMsgReport({ kind: "worker-port-post-threw", error: String(error) });
      }
    });
    port.onDisconnect.addListener(function () {
      mybroWorkerMsgReport({ kind: "worker-port-disconnected", portName: port.name });
    });
  });
  const regFacts = {
    kind: "worker-onconnect-registration",
    registeredOnShimEvent: !!(chrome.runtime.onConnect && chrome.runtime.onConnect._listeners),
    shimListenerCount: chrome.runtime.onConnect && chrome.runtime.onConnect._listeners ? chrome.runtime.onConnect._listeners.size : null,
  };
  mybroWorkerMsgReport(regFacts);
} catch (error) {
  mybroWorkerMsgReport({ kind: "worker-onconnect-registration-threw", error: String(error) });
}

// Native-plane connect visibility: the content bridge rides a raw native
// port whose arrival the shim's logical evidence cannot distinguish from a
// dropped hello. Listening on the captured native object is additive
// measurement only — the shim's own bridge listener stays the owner of
// every packet.
try {
  const shimForNative = globalThis.__mybroShimCore;
  const nativeRuntime = shimForNative && shimForNative.nativeRuntime;
  // The interposed addListener routes runtime.onConnect registrations into
  // the shim plane, which would measure brokered connects instead of native
  // arrivals — the exact opposite of this diagnostic. The pristine original
  // rides the interposed method as __mybroUnwrapped.
  const nativeOnConnectAdd = nativeRuntime && nativeRuntime.onConnect &&
    (nativeRuntime.onConnect.addListener.__mybroUnwrapped || nativeRuntime.onConnect.addListener);
  if (nativeRuntime && nativeRuntime.onConnect && typeof nativeOnConnectAdd === "function") {
    nativeOnConnectAdd.call(nativeRuntime.onConnect, function (port) {
      mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", {
        kind: "worker-native-onconnect",
        portName: port && port.name,
        workerStartedAt: workerStartedAt,
      });
    });
    mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", {
      kind: "worker-native-registration",
      registered: true,
      workerStartedAt: workerStartedAt,
    });
  } else {
    mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", {
      kind: "worker-native-registration",
      registered: false,
      nativeRuntimeType: typeof nativeRuntime,
      workerStartedAt: workerStartedAt,
    });
  }
} catch (error) {
  mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", {
    kind: "worker-native-registration",
    registered: false,
    error: String(error),
  });
}

// Event listeners register at top level, the shape real extensions and
// Chrome's wake dispatch assume: events arriving at a restarted worker are
// dispatched right after its eval, before any timed measurement runs. The
// reports ride the same echo channel as the timed sequences.
(function mybroProbeListeners() {
  const shim = globalThis.__mybroShimCore;
  const report = function (kind, step, obj) {
    if (!shim || typeof shim.call !== "function") return;
    obj = obj || {};
    obj.kind = kind;
    obj.step = step;
    // the restart detector, same role as in the port measurements: a press
    // or transition answered by a worker younger than the wake is the proof
    obj.workerStartedAt = workerStartedAt;
    shim.call("mybro", "echo", obj).catch(function () { /* absence is the measurement */ });
  };
  try {
    const notifications = typeof chrome !== "undefined" ? chrome.notifications : null;
    if (notifications && notifications.onClicked && typeof notifications.onClicked.addListener === "function") {
      notifications.onClicked.addListener(function (notificationId) {
        report("worker-notifications", "clicked", { notificationId: notificationId });
      });
    }
  } catch (error) { /* registration failure surfaces in the presence reports */ }
  try {
    const idle = typeof chrome !== "undefined" ? chrome.idle : null;
    if (idle && idle.onStateChanged && typeof idle.onStateChanged.addListener === "function") {
      idle.onStateChanged.addListener(function (state) {
        report("worker-idle", "state-changed", { state: state });
      });
    }
  } catch (error) { /* same */ }
  // webNavigation native-event measurement: what details WebKit actually
  // delivers, first-fire per event. Chrome's shape carries transitionType
  // and transitionQualifiers on onCommitted and never reports extension
  // pages past commit — the keys present here decide the corrective layer.
  try {
    const wn = typeof chrome !== "undefined" ? chrome.webNavigation : null;
    if (wn) {
      const seen = {};
      ["onBeforeNavigate", "onCommitted", "onDOMContentLoaded", "onCompleted", "onErrorOccurred"].forEach(function (eventName) {
        const ev = wn[eventName];
        if (!ev || typeof ev.addListener !== "function") return;
        ev.addListener(function (details) {
          // Dedupe per scheme, not per event: the first firing is almost
          // always the extension page's own navigation, and keying on the
          // event name alone hid whether http(s) navigations ever fire —
          // the exact question this measurement exists to answer.
          const scheme = details && details.url ? String(details.url).split(":")[0] : "unknown";
          const seenKey = eventName + ":" + scheme;
          if (seen[seenKey]) return;
          seen[seenKey] = true;
          report("worker-webnav", eventName, {
            detailsKeys: details ? Object.keys(details).sort() : null,
            tabIdType: details ? typeof details.tabId : "no-details",
            frameId: details ? details.frameId : undefined,
            urlScheme: scheme,
            transitionType: details ? details.transitionType : undefined,
            transitionQualifiersType: details ? typeof details.transitionQualifiers : "absent",
          });
        });
      });
      // Differential firing measurement: webRequest events are dispatched
      // from the UI process directly (WebPageProxy resource-load hooks),
      // webNavigation events are reported by the navigating webprocess. One
      // firing without the other isolates which half of the chain is dead.
      try {
        const wr = chrome.webRequest;
        if (wr && wr.onBeforeRequest && typeof wr.onBeforeRequest.addListener === "function") {
          wr.onBeforeRequest.addListener(function (details) {
            if (seen["webrequest-fired"]) return;
            seen["webrequest-fired"] = true;
            report("worker-webrequest", "onBeforeRequest", {
              detailsKeys: details ? Object.keys(details).sort() : null,
              urlScheme: details && details.url ? String(details.url).split(":")[0] : undefined,
              type: details ? details.type : undefined,
            });
          }, { urls: ["http://127.0.0.1/*"] });
        } else {
          report("worker-webrequest", "registration-skipped", { shape: wr ? typeof wr.onBeforeRequest : "no-namespace" });
        }
      } catch (error) {
        report("worker-webrequest", "registration-threw", { error: String(error) });
      }
      // Native-direct registration comparison: the shim view is an
      // Object.create over the native namespace, so the prototype chain still
      // reaches the raw object. Registering one listener on the raw native
      // event decides whether silence is the shim wrapper or upstream WebKit.
      try {
        const nativeWn = Object.getPrototypeOf(wn);
        if (nativeWn && nativeWn.onCommitted && typeof nativeWn.onCommitted.addListener === "function" && nativeWn !== wn) {
          nativeWn.onCommitted.addListener(function (details) {
            if (seen["native-direct-committed"]) return;
            seen["native-direct-committed"] = true;
            report("worker-webnav-native", "onCommitted", {
              detailsKeys: details ? Object.keys(details).sort() : null,
              urlScheme: details && details.url ? String(details.url).split(":")[0] : undefined,
            });
          });
        }
      } catch (error) { /* absence is acceptable evidence */ }
    }
  } catch (error) { /* registration failure surfaces in absence */ }
})();

// Offscreen measurement (M6): presence, creation, messaging, clipboard write
// through the document, getContexts entry, close. +6 s keeps it clear of the
// initial connect measurements and far ahead of the idle close; its traffic
// is ordinary channel activity the idle timer already accounts for.
function mybroProbeOffscreen() {
  // BISECT-BEACON: timer-fire evidence on the channel-independent HTTP path —
  // deciding whether the silence is dead timers (worker suspended) or a dead
  // channel (echoes lost) without touching the measurement itself.
  try { mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "seq-fired-offscreen", workerStartedAt: workerStartedAt, firedAt: Date.now() }); } catch (error) { /* beacon absence is not the measurement */ }
  const shim = globalThis.__mybroShimCore;
  const runtime = typeof chrome !== "undefined" ? chrome.runtime : null;
  const report = function (step, obj) {
    if (!shim || typeof shim.call !== "function") return;
    obj = obj || {};
    obj.kind = "worker-offscreen";
    obj.step = step;
    shim.call("mybro", "echo", obj).catch(function () { /* absence is the measurement */ });
  };
  const offscreen = typeof chrome !== "undefined" ? chrome.offscreen : null;
  report("presence", { type: typeof offscreen, createType: offscreen ? typeof offscreen.createDocument : null });
  if (!offscreen || typeof offscreen.createDocument !== "function") return;
  const created = { t: Date.now() };
  Promise.resolve()
    .then(function () { return offscreen.hasDocument ? offscreen.hasDocument() : "no-method"; })
    .then(function (has) {
      created.hasBefore = has;
      // A generation zombified between create and close leaks the document
      // (the browser hosts it, so worker death does not close it), and
      // Chrome's single-document rule then correctly rejects every later
      // generation's create. Closing first keeps each generation's
      // measurement self-contained without masking the leak: hasBefore is
      // reported either way.
      if (has === true) {
        return offscreen.closeDocument().then(
          function () { return "closed" },
          function (error) { return "close-rejected:" + String(error && error.message || error); }
        );
      }
      return "absent";
    })
    .then(function (preClose) {
      created.preClose = preClose;
      return offscreen.createDocument({
        url: "probe-offscreen.html",
        reasons: ["CLIPBOARD", "LOCAL_STORAGE"],
        justification: "mybro probe measurement",
      }).then(
        function () { return { create: "resolved" }; },
        function (error) { return { create: "rejected:" + String(error && error.message || error) }; }
      );
    })
    .then(function (createResult) {
      report("create", { hasBefore: created.hasBefore, preClose: created.preClose, outcome: createResult.create });
      return runtime.sendMessage({ type: "mybro-offscreen-ping" }).then(
        function (response) {
          report("ping", { pong: !!(response && response.pong), from: response && response.from || null });
        },
        function (error) {
          report("ping", { error: String(error && error.message || error) });
        }
      );
    })
    .then(function () {
      return runtime.sendMessage({ type: "mybro-offscreen-ping", op: "clipboard-write" }).then(
        function (response) {
          report("clipboard", { outcome: response && response.clipboard || "no-clipboard-field" });
        },
        function (error) {
          report("clipboard", { outcome: "message-rejected:" + String(error && error.message || error) });
        }
      );
    })
    .then(function () {
      if (typeof runtime.getContexts !== "function") {
        report("contexts", { error: "no-getContexts" });
        return;
      }
      return runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] }).then(function (contexts) {
        report("contexts", { count: contexts.length, types: contexts.map(function (c) { return c.contextType; }) });
      });
    })
    .then(function () {
      return offscreen.closeDocument().then(
        function () { report("close", { outcome: "resolved" }); },
        function (error) { report("close", { outcome: "rejected:" + String(error && error.message || error) }); }
      );
    })
    .catch(function (error) {
      report("sequence-threw", { error: String(error && error.message || error) });
    });
}
setTimeout(mybroProbeOffscreen, 6000);

// Notifications measurement (M7): presence, create (assigned id), getAll
// shape, clear, then one persistent notification whose press the harness
// injects through the native intake — the onClicked listener's own report
// is the round-trip evidence. Buttons are declared on the persistent one so
// their degradation is measured rather than assumed.
function mybroProbeNotifications() {
  // BISECT-BEACON: timer-fire evidence on the channel-independent HTTP path —
  // deciding whether the silence is dead timers (worker suspended) or a dead
  // channel (echoes lost) without touching the measurement itself.
  try { mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "seq-fired-notifications", workerStartedAt: workerStartedAt, firedAt: Date.now() }); } catch (error) { /* beacon absence is not the measurement */ }
  const shim = globalThis.__mybroShimCore;
  const report = function (step, obj) {
    if (!shim || typeof shim.call !== "function") return;
    obj = obj || {};
    obj.kind = "worker-notifications";
    obj.step = step;
    obj.workerStartedAt = workerStartedAt;
    shim.call("mybro", "echo", obj).catch(function () { /* absence is the measurement */ });
  };
  const notifications = typeof chrome !== "undefined" ? chrome.notifications : null;
  report("presence", {
    type: typeof notifications,
    createType: notifications ? typeof notifications.create : null,
    onClickedType: notifications && notifications.onClicked ? typeof notifications.onClicked.addListener : "absent",
  });
  if (!notifications || typeof notifications.create !== "function") return;
  const state = {};
  Promise.resolve()
    .then(function () {
      return new Promise(function (resolve) {
        notifications.create({ type: "basic", title: "probe", message: "probe message" }, function (id) {
          resolve({ id: id, lastError: chrome.runtime.lastError ? chrome.runtime.lastError.message : null });
        });
      });
    })
    .then(function (created) {
      state.id = created.id;
      report("create", { idType: typeof created.id, idNonempty: typeof created.id === "string" && created.id.length > 0, lastError: created.lastError });
      return new Promise(function (resolve) {
        notifications.getAll(function (all) { resolve(all); });
      });
    })
    .then(function (all) {
      const mine = all && state.id ? all[state.id] : null;
      report("getAll", {
        count: all ? Object.keys(all).length : -1,
        hasMine: !!mine,
        title: mine ? mine.title : null,
        message: mine ? mine.message : null,
      });
      return new Promise(function (resolve) {
        notifications.clear(state.id, function (wasCleared) { resolve(wasCleared); });
      });
    })
    .then(function (wasCleared) {
      report("clear", { wasCleared: wasCleared });
      // The persistent notification the harness presses: fixed id so the
      // harness knows exactly what to inject.
      return new Promise(function (resolve) {
        notifications.create("mybro-probe-press", {
          type: "basic",
          title: "probe press target",
          message: "press me",
          buttons: [{ title: "probe button" }],
        }, function () { resolve(); });
      });
    })
    .then(function () {
      report("press-target-posted", {});
    })
    .catch(function (error) {
      report("sequence-threw", { error: String(error && error.message || error) });
    });
}
setTimeout(mybroProbeNotifications, 8000);

// Idle measurement (M7): presence, interval clamping, queryState, and the
// onStateChanged listener whose own fires report through the echo channel.
// The harness machine is input-free, so a 15 s threshold genuinely flips
// during the run when nobody touches the machine — the transition is real
// evidence, not a simulation.
function mybroProbeIdle() {
  // BISECT-BEACON: timer-fire evidence on the channel-independent HTTP path —
  // deciding whether the silence is dead timers (worker suspended) or a dead
  // channel (echoes lost) without touching the measurement itself.
  try { mybroProbeBeacon("http://127.0.0.1:18082/probe-beacon", { kind: "seq-fired-idle", workerStartedAt: workerStartedAt, firedAt: Date.now() }); } catch (error) { /* beacon absence is not the measurement */ }
  const shim = globalThis.__mybroShimCore;
  const report = function (step, obj) {
    if (!shim || typeof shim.call !== "function") return;
    obj = obj || {};
    obj.kind = "worker-idle";
    obj.step = step;
    obj.at = Date.now();
    obj.workerStartedAt = workerStartedAt;
    shim.call("mybro", "echo", obj).catch(function () { /* absence is the measurement */ });
  };
  const idle = typeof chrome !== "undefined" ? chrome.idle : null;
  report("presence", {
    type: typeof idle,
    queryType: idle ? typeof idle.queryState : null,
    onStateType: idle && idle.onStateChanged ? typeof idle.onStateChanged.addListener : "absent",
  });
  if (!idle || typeof idle.queryState !== "function") return;
  try {
    if (typeof idle.setDetectionInterval === "function") idle.setDetectionInterval(15);
    idle.queryState(15, function (state) {
      report("query", { state: state, interval: 15, lastError: chrome.runtime.lastError ? chrome.runtime.lastError.message : null });
    });
    // The interval genuinely modulating the answer is the deterministic
    // proof the machine's idle clock drives the comparison: no harness
    // machine is ever eleven days idle, so a correct implementation answers
    // "active" here unless the screen is locked.
    idle.queryState(999999, function (state) {
      report("query-huge", { state: state, interval: 999999, lastError: chrome.runtime.lastError ? chrome.runtime.lastError.message : null });
    });
  } catch (error) {
    report("sequence-threw", { error: String(error && error.message || error) });
  }
}
setTimeout(mybroProbeIdle, 10000);
