// mybro chrome-compat shim core. Runs before any extension code in every
// extension context (service worker, extension pages, content-script
// isolated worlds). Worker-safe, window-safe, isolated-world-safe: no DOM,
// no window, no document assumptions. Idempotent per world.
//
// Ported principles (not code) from Lilo's bridge-src, which is the
// measured reference implementation on the same WebKit:
//  - chrome-version.ts UA spoofing shape
//  - ipc.ts connectNative magic-channel client shape
(function () {
  'use strict';
  if (globalThis.__mybroShimCore) return;
  const api = {};
  globalThis.__mybroShimCore = api;

  // --- 1. Symbol.dispose / Symbol.asyncDispose -------------------------
  // WebKit lacks both (measured 2026-12-19 probe); Bitwarden's vendor worker
  // uses explicit resource management and dies during evaluation without it.
  if (typeof Symbol.dispose !== 'symbol') {
    try {
      Symbol.dispose = Symbol('Symbol.dispose');
    } catch (_) { /* a frozen Symbol is left as-is; measured in harness */ }
  }
  if (typeof Symbol.asyncDispose !== 'symbol') {
    try {
      Symbol.asyncDispose = Symbol('Symbol.asyncDispose');
    } catch (_) { /* same */ }
  }

  // --- 2. Chrome UA spoofing -------------------------------------------
  // Bitwarden branches hard on browser detection; a Safari-shaped UA sends
  // it down paths that are wrong here (measured spam-loop risk in Search's
  // notes). Patch per-world before any extension code reads it.
  const CHROME_MAJOR = '155';
  const CHROME_VERSION = CHROME_MAJOR + '.0.0.0';
  api.chromeVersion = CHROME_VERSION;
  function chromeUserAgent(base) {
    if (base.indexOf(' Chrome/') !== -1) return base;
    return base.replace(/ Version\/[\d.]+ Safari\/[\d.]+$/, '') +
      ' Chrome/' + CHROME_VERSION + ' Safari/537.36';
  }
  try {
    const nav = globalThis.navigator;
    if (nav && typeof nav.userAgent === 'string') {
      const brands = [
        { brand: 'Chromium', version: CHROME_MAJOR },
        { brand: 'Google Chrome', version: CHROME_MAJOR },
        { brand: 'Not?A_Brand', version: '99' },
      ];
      const fullVersionList = [
        { brand: 'Chromium', version: CHROME_VERSION },
        { brand: 'Google Chrome', version: CHROME_VERSION },
        { brand: 'Not?A_Brand', version: '99.0.0.0' },
      ];
      if (!nav.userAgentData) {
        const userAgentData = {
          brands: brands, mobile: false, platform: 'macOS',
          getHighEntropyValues: function () {
            return Promise.resolve({
              architecture: 'x86', bitness: '64', brands: brands,
              fullVersionList: fullVersionList, mobile: false, model: '',
              platform: 'macOS', platformVersion: '15.0.0',
              uaFullVersion: CHROME_VERSION, wow64: false,
              formFactors: ['Desktop'],
            });
          },
          toJSON: function () {
            return { brands: brands, mobile: false, platform: 'macOS' };
          },
        };
        Object.defineProperty(nav, 'userAgentData', {
          get: function () { return userAgentData; }, configurable: true,
        });
      }
      const userAgent = chromeUserAgent(nav.userAgent);
      if (userAgent !== nav.userAgent) {
        Object.defineProperty(nav, 'userAgent', {
          get: function () { return userAgent; }, configurable: true,
        });
        Object.defineProperty(nav, 'appVersion', {
          get: function () { return userAgent.replace(/^Mozilla\//, ''); },
          configurable: true,
        });
        if ('vendor' in nav) {
          Object.defineProperty(nav, 'vendor', {
            get: function () { return 'Google Inc.'; }, configurable: true,
          });
        }
      }
    }
  } catch (_) { /* a navigator that resists patching is recorded, not fatal */ }

  // --- 3. Magic native channel client ----------------------------------
  // One native port per context over chrome.runtime.connectNative with the
  // reserved host name mybro answers itself. WebKit exposes connectNative
  // only when the nativeMessaging permission is granted (Lilo-measured; the
  // browser grants it internally to every chrome-route extension while real
  // native hosts stay gated by the browser-owned permission record).
  const CHANNEL_HOST = 'app.mybro.channel';
  const TIMEOUT_MS = 30000;
  const isWorker = typeof globalThis.ServiceWorkerGlobalScope === 'function' &&
    globalThis instanceof globalThis.ServiceWorkerGlobalScope;
  // High bits random per context: WebKit numbers ports per process, so a
  // colliding number from another context must not deliver here (Lilo's
  // WEBKIT-GAPS 89 workaround, simplified: messages are stamped, foreign
  // stamps dropped).
  const tag = 1 + Math.floor(Math.random() * Math.pow(2, 20));
  let nextId = tag * Math.pow(2, 32) + 1;
  let port = null;
  const pending = new Map();
  const eventListeners = new Map(); // "namespace.event" -> Set<fn>

  function dispatchEvent(envelope) {
    if (!envelope || typeof envelope.namespace !== 'string' ||
        typeof envelope.event !== 'string') return;
    const key = envelope.namespace + '.' + envelope.event;
    const listeners = eventListeners.get(key);
    if (!listeners) return;
    const args = Array.isArray(envelope.args) ? envelope.args : [];
    listeners.forEach(function (listener) {
      try { listener.apply(null, args); } catch (_) { /* listener faults stay local */ }
    });
  }

  function handleMessage(message) {
    if (!message || message.mybroChannel !== tag) return;
    if (typeof message.reply === 'number') {
      const call = pending.get(message.reply);
      if (!call) return;
      pending.delete(message.reply);
      clearTimeout(call.timer);
      if (message.error != null) call.reject(new Error(String(message.error)));
      else call.resolve(message.result);
    } else if (Array.isArray(message.events)) {
      message.events.forEach(dispatchEvent);
    } else {
      dispatchEvent(message);
    }
  }

  function handleDisconnect() {
    port = null;
    for (const entry of pending) {
      clearTimeout(entry[1].timer);
      entry[1].reject(new Error('the mybro channel disconnected'));
    }
    pending.clear();
  }

  function connect() {
    if (port) return port;
    const runtime = globalThis.chrome && chrome.runtime;
    if (!runtime || typeof runtime.connectNative !== 'function') return null;
    let opened;
    try {
      opened = runtime.connectNative(CHANNEL_HOST);
    } catch (_) {
      return null;
    }
    opened.onMessage.addListener(handleMessage);
    opened.onDisconnect.addListener(handleDisconnect);
    port = opened;
    opened.postMessage({ role: isWorker ? 'worker' : 'page', tag: tag });
    return opened;
  }
  api.connect = connect;

  api.call = function (namespace, method, params, timeoutMs) {
    const channel = connect();
    if (!channel) {
      return Promise.reject(new Error('the mybro channel is unavailable in this context'));
    }
    const id = nextId++;
    return new Promise(function (resolve, reject) {
      const timer = setTimeout(function () {
        pending.delete(id);
        reject(new Error(namespace + '.' + method + ' timed out'));
      }, timeoutMs || TIMEOUT_MS);
      pending.set(id, { timer: timer, resolve: resolve, reject: reject });
      channel.postMessage({ id: id, namespace: namespace, method: method, params: params || {} });
    });
  };

  // Event registration used by namespace implementations in later
  // milestones: events arrive over the channel and dispatch here.
  api.addEventListener = function (namespace, event, listener) {
    const key = namespace + '.' + event;
    let listeners = eventListeners.get(key);
    if (!listeners) {
      listeners = new Set();
      eventListeners.set(key, listeners);
    }
    listeners.add(listener);
    return function () { listeners.delete(listener); };
  };

  api.isWorker = isWorker;
  api.tag = tag;

  // --- 4. runtime.getContexts augmentation ------------------------------
  // WebKit implements neither runtime.getContexts nor exposes worker-running
  // state, so this composition is shim-shaped from the start: the native
  // side surveys live state (popup presentations, extension-page tabs, the
  // manifest's declared worker), the shim filters client-side exactly as
  // Chrome's filter object specifies. Installed only when WebKit lacks the
  // API — a future native implementation wins, matching the rule every
  // augmentation in this file follows.
  function matchesFilter(entry, filter) {
    if (!filter) return true;
    function listMatch(values, actual) {
      if (!Array.isArray(values) || values.length === 0) return true;
      return values.indexOf(actual) !== -1;
    }
    if (!listMatch(filter.contextTypes, entry.contextType)) return false;
    if (!listMatch(filter.contextIds, entry.contextId)) return false;
    if (!listMatch(filter.documentIds, entry.documentId)) return false;
    if (!listMatch(filter.documentUrls, entry.documentUrl)) return false;
    if (!listMatch(filter.documentOrigins, entry.documentOrigin)) return false;
    if (!listMatch(filter.tabIds, entry.tabId)) return false;
    if (!listMatch(filter.frameIds, entry.frameId)) return false;
    if (!listMatch(filter.windowIds, entry.windowId)) return false;
    if (typeof filter.incognito === 'boolean' && entry.incognito !== filter.incognito) return false;
    return true;
  }

  function installGetContexts() {
    const runtime = globalThis.chrome && chrome.runtime;
    if (!runtime) {
      api.getContextsInstall = globalThis.chrome ? 'retry:chrome-no-runtime' : 'retry:no-chrome';
      return false;
    }
    if (typeof runtime.getContexts === 'function') {
      api.getContextsInstall = api.getContextsInstall || 'native-or-already-present';
      return true;
    }
    if (!api.getContextsRuntimeObject) {
      api.getContextsRuntimeObject = runtime;
      try {
        api.getContextsRuntimeExtensible = Object.isExtensible(runtime);
      } catch (_) {
        api.getContextsRuntimeExtensible = 'throws';
      }
    }
    const implementation = function (filter, callback) {
      const queried = api.call('runtime', 'getContexts', {}).then(function (result) {
        const contexts = (result && Array.isArray(result.contexts)) ? result.contexts : [];
        return contexts.filter(function (entry) { return matchesFilter(entry, filter); });
      });
      if (typeof callback === 'function') {
        queried.then(function (contexts) { callback(contexts); }, function () { callback([]); });
        return undefined;
      }
      return queried;
    };
    try {
      runtime.getContexts = implementation;
    } catch (_) { /* measured below; defineProperty is the fallback */ }
    if (typeof runtime.getContexts !== 'function') {
      try {
        Object.defineProperty(runtime, 'getContexts', {
          value: implementation, configurable: true, writable: true,
        });
      } catch (_) { /* a frozen namespace keeps Bitwarden's getViews fallback */ }
    }
    api.getContextsInstall = typeof runtime.getContexts === 'function' ? 'installed' : 'failed';
    return typeof runtime.getContexts === 'function';
  }
  // The chrome namespace can appear after this script in some contexts:
  // measured in the action popup, whose webview preloads and evaluates the
  // shim before WebKit has exposed chrome.runtime there, while tab-hosted
  // pages already have it. Installation therefore retries briefly — the
  // diagnostic string records exactly which path reality took.
  if (!installGetContexts()) {
    let attempts = 0;
    const retry = function () {
      attempts += 1;
      if (installGetContexts()) {
        api.getContextsInstall += ':after-' + attempts + '-retries';
        return;
      }
      if (attempts < 24) setTimeout(retry, 25 * attempts);
      else api.getContextsInstall = 'gave-up:' + api.getContextsInstall;
    };
    setTimeout(retry, 0);
  }
})();
