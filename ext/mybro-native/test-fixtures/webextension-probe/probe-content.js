// WebKit capability probe, content-script side. Writes every measurement into
// document.documentElement.dataset progressively so a harness can read partial
// evidence even when a later step hangs or crashes.
(() => {
  if (window.top !== window) return; // main frame only; subframes would race the dataset
  const root = document.documentElement;
  const write = (key, value) => {
    try {
      root.dataset[key] = typeof value === "string" ? value : JSON.stringify(value);
    } catch (error) {
      root.dataset[key] = "write-error:" + String(error && error.message ? error.message : error);
    }
  };

  const facts = {};
  facts.ua = navigator.userAgent;
  facts.vendor = navigator.vendor;
  try {
    facts.userAgentData = navigator.userAgentData
      ? { brands: navigator.userAgentData.brands || null, mobile: navigator.userAgentData.mobile, platform: navigator.userAgentData.platform || null }
      : null;
  } catch (error) {
    facts.userAgentData = "throws";
  }
  facts.symbolDispose = typeof Symbol.dispose;
  facts.symbolAsyncDispose = typeof Symbol.asyncDispose;
  facts.hasBrowser = typeof browser !== "undefined";
  facts.hasChrome = typeof chrome !== "undefined";
  const nsRoot = typeof browser !== "undefined" ? browser : typeof chrome !== "undefined" ? chrome : null;
  facts.namespaces = {};
  if (nsRoot) {
    for (const ns of ["runtime", "storage", "i18n", "extension", "tabs", "scripting", "permissions", "dom", "notifications", "idle", "offscreen", "webNavigation", "alarms"]) {
      facts.namespaces[ns] = typeof nsRoot[ns];
    }
  }
  facts.chromeNamespaces = {};
  if (typeof chrome !== "undefined") {
    for (const ns of ["runtime", "storage", "i18n", "extension", "tabs", "scripting", "permissions", "dom", "app", "csi", "loadTimes"]) {
      facts.chromeNamespaces[ns] = typeof chrome[ns];
    }
  }
  facts.runtimeMembers = {};
  const runtime = nsRoot && nsRoot.runtime;
  if (runtime) {
    for (const member of ["id", "getURL", "sendMessage", "connect", "onMessage", "getContexts", "getFrameId", "getDocumentId", "getManifest", "lastError"]) {
      try {
        facts.runtimeMembers[member] = typeof runtime[member];
      } catch (error) {
        facts.runtimeMembers[member] = "throws";
      }
    }
  }
  facts.isSecureContext = window.isSecureContext;
  facts.evalResult = (() => {
    try {
      return "executed:" + eval("1+1");
    } catch (error) {
      return "threw:" + String(error && error.message ? error.message : error);
    }
  })();
  write("probeContent", facts);

  const api = typeof browser !== "undefined" ? browser : typeof chrome !== "undefined" ? chrome : null;
  if (!api || !api.runtime) {
    write("probeDone", "no-runtime");
    return;
  }

  // --- runtime.getURL surface, before any DOM insertion ---
  const urlFacts = {};
  try {
    urlFacts.pageUrl = api.runtime.getURL("probe-page.html");
  } catch (error) {
    urlFacts.pageUrlError = String(error && error.message ? error.message : error);
  }
  try {
    urlFacts.scriptUrl = api.runtime.getURL("probe-script.js");
  } catch (error) {
    urlFacts.scriptUrlError = String(error && error.message ? error.message : error);
  }
  write("probeUrls", urlFacts);

  // --- worker round-trip ---
  const workerReport = Promise.resolve()
    .then(() => api.runtime.sendMessage({ type: "probe-report" }))
    .then((response) => {
      write("probeWorker", response || { error: "empty-response" });
      return true;
    })
    .catch((error) => {
      write("probeWorker", { error: String(error && error.message ? error.message : error) });
      return false;
    });

  // --- WAR iframe test ---
  const iframeTest = new Promise((resolve) => {
    if (!urlFacts.pageUrl) {
      write("probeIframe", { outcome: "no-url" });
      resolve();
      return;
    }
    const done = (outcome, extra) => {
      write("probeIframe", { outcome, ...extra });
      window.removeEventListener("message", onMessage);
      resolve();
    };
    const timer = setTimeout(() => done("timeout-no-message", {}), 3000);
    const onMessage = (event) => {
      const data = event.data;
      if (!data || data.probe !== "page") return;
      clearTimeout(timer);
      done("message-received", {
        href: data.href || null,
        origin: data.origin || null,
        ua: data.ua || null,
        hasRuntime: data.hasRuntime,
        hasBrowser: data.hasBrowser,
        runtimeId: data.runtimeId || null,
        symbolDispose: data.symbolDispose || null,
      });
    };
    window.addEventListener("message", onMessage);
    let frame;
    try {
      frame = document.createElement("iframe");
      frame.src = urlFacts.pageUrl;
      frame.style.cssText = "width:10px;height:10px;position:absolute;left:-100px;top:0;";
      (document.body || document.documentElement).appendChild(frame);
    } catch (error) {
      clearTimeout(timer);
      done("insert-threw", { error: String(error && error.message ? error.message : error) });
      return;
    }
    // read back what the DOM attributes became after insertion (masking evidence)
    setTimeout(() => {
      try {
        write("probeIframeAttrs", {
          srcAttr: frame.getAttribute("src"),
          srcProp: frame.src,
          contentWindowType: typeof frame.contentWindow,
        });
      } catch (error) {
        write("probeIframeAttrs", { error: String(error && error.message ? error.message : error) });
      }
    }, 400);
  });

  // --- WAR script-in-page test ---
  const scriptTest = new Promise((resolve) => {
    if (!urlFacts.scriptUrl) {
      write("probeScript", { outcome: "no-url" });
      resolve();
      return;
    }
    const started = Date.now();
    const check = () => {
      if (root.dataset.probeScriptRan) {
        write("probeScript", {
          outcome: "executed",
          elapsedMs: Date.now() - started,
          currentScriptSrc: root.dataset.probeScriptSrc || null,
        });
        resolve();
        return;
      }
      if (Date.now() - started > 3000) {
        write("probeScript", { outcome: "timeout-not-executed" });
        resolve();
        return;
      }
      setTimeout(check, 100);
    };
    let script;
    try {
      script = document.createElement("script");
      script.src = urlFacts.scriptUrl;
      script.onerror = () => {
        write("probeScriptError", "error-event");
      };
      (document.head || document.documentElement).appendChild(script);
    } catch (error) {
      write("probeScript", { outcome: "insert-threw", error: String(error && error.message ? error.message : error) });
      resolve();
      return;
    }
    setTimeout(() => {
      try {
        write("probeScriptAttrs", {
          srcAttr: script.getAttribute("src"),
          srcProp: script.src,
        });
      } catch {}
    }, 400);
    check();
  });

  // --- worker WebSocket test, driven after the base report is safe in the DOM ---
  const wsTest = (async () => {
    await workerReport;
    const result = await Promise.race([
      Promise.resolve()
        .then(() => api.runtime.sendMessage({ type: "probe-ws", url: "ws://127.0.0.1:18081/ws" }))
        .then((response) => ({ outcome: "answered", response })),
      new Promise((resolve) => setTimeout(() => resolve({ outcome: "no-answer-timeout" }), 7000)),
    ]).catch((error) => ({ outcome: "threw", error: String(error && error.message ? error.message : error) }));
    write("probeWs", result);
  })();

  // a second report read, after async worker probes have had time to settle
  const secondReport = (async () => {
    await workerReport;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    try {
      const again = await api.runtime.sendMessage({ type: "probe-report-again" });
      write("probeWorkerAsync", again || { error: "empty-response" });
    } catch (error) {
      write("probeWorkerAsync", { error: String(error && error.message ? error.message : error) });
    }
  })();

  Promise.allSettled([workerReport, iframeTest, scriptTest, wsTest, secondReport]).then(() => {
    write("probeDone", "yes");
  });
})();
