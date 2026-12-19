// WAR iframe probe: report what an extension page framed inside a web page sees.
try {
  parent.postMessage({
    probe: "page",
    href: location.href,
    origin: location.origin,
    ua: navigator.userAgent,
    hasRuntime: typeof chrome !== "undefined" && !!(chrome.runtime && chrome.runtime.id) || typeof browser !== "undefined" && !!(browser.runtime && browser.runtime.id),
    hasBrowser: typeof browser !== "undefined",
    runtimeId: (typeof browser !== "undefined" && browser.runtime && browser.runtime.id) || (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id) || null,
    symbolDispose: typeof Symbol.dispose + "/" + typeof Symbol.asyncDispose,
  }, "*");
} catch (error) {
  try { parent.postMessage({ probe: "page", error: String(error) }, "*"); } catch {}
}
