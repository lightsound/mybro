// Offscreen document probe, the shape Bitwarden's clipboard/localStorage
// reasons exercise: DOM clipboard access and localStorage in a non-worker
// context, plus the runtime messaging every offscreen flow depends on.
// Every measurement is defensive: a throwing probe is itself the measurement.
function mybroOffscreenBeacon(payload) {
  try {
    fetch("http://127.0.0.1:18082/probe-beacon", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify(payload),
    }).catch(function () { /* best-effort */ });
  } catch (_) { /* absence is the measurement */ }
}

mybroOffscreenBeacon({
  kind: "offscreen-alive",
  shimPresent: !!globalThis.__mybroShimCore,
  visibility: typeof document !== "undefined" ? document.visibilityState : "no-document",
});

// The DOM measurements the document exists for: localStorage works (the
// LOCAL_STORAGE reason) and the clipboard surface is what it is (the
// CLIPBOARD reason — Bitwarden writes through it; what shape WebKit gives
// it is exactly what this probe exists to measure).
const domFacts = { kind: "offscreen-dom" };
try {
  localStorage.setItem("mybro-offscreen-probe", "1");
  domFacts.localStorage = localStorage.getItem("mybro-offscreen-probe") === "1" ? "works" : "silent-miss";
} catch (error) {
  domFacts.localStorage = "threw:" + String(error);
}
domFacts.clipboardType = typeof navigator !== "undefined" && navigator.clipboard ? typeof navigator.clipboard.writeText : "absent";
domFacts.execCommandType = typeof document !== "undefined" ? typeof document.execCommand : "no-document";
mybroOffscreenBeacon(domFacts);

// Echo service: the worker's offscreen measurement messages this document
// and reads what comes back. Clipboard write attempts happen ON DEMAND so
// their timing is the measurement, not a side effect of eval.
try {
  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || message.type !== "mybro-offscreen-ping") return false;
    mybroOffscreenBeacon({ kind: "offscreen-pinged", op: message.op || null });
    if (message.op === "clipboard-write") {
      try {
        navigator.clipboard.writeText("mybro-probe-copy").then(function () {
          mybroOffscreenBeacon({ kind: "offscreen-clipboard", outcome: "writeText-resolved" });
          sendResponse({ pong: true, clipboard: "writeText-resolved" });
        }, function (error) {
          mybroOffscreenBeacon({ kind: "offscreen-clipboard", outcome: "writeText-rejected:" + String(error && error.name || error) });
          sendResponse({ pong: true, clipboard: "rejected:" + String(error && error.name || error) });
        });
        return true;
      } catch (error) {
        sendResponse({ pong: true, clipboard: "threw:" + String(error) });
        return false;
      }
    }
    sendResponse({ pong: true, from: "offscreen" });
    return false;
  });
  mybroOffscreenBeacon({ kind: "offscreen-listening" });
} catch (error) {
  mybroOffscreenBeacon({ kind: "offscreen-listen-threw", error: String(error) });
}
