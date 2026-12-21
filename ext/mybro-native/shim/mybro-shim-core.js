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
  const isExtensionScheme = (function () {
    try {
      return /^(chrome|webkit)-extension:$/.test(String(typeof location !== 'undefined' ? location.protocol : ''));
    } catch (_) {
      return false;
    }
  })();
  // Content-script isolated worlds deliberately have no magic channel: Chrome
  // exposes no connectNative there either. They still need the port surface,
  // but browser-owned channel-backed namespaces must not appear in them.
  const isContentScript = !isWorker && !isExtensionScheme;
  const browserChannelContext = isWorker || isExtensionScheme;
  // High bits random per context: WebKit numbers ports per process, so a
  // colliding number from another context must not deliver here (Lilo's
  // WEBKIT-GAPS 89 workaround, simplified: messages are stamped, foreign
  // stamps dropped).
  const tag = 1 + Math.floor(Math.random() * Math.pow(2, 20));
  let nextId = tag * Math.pow(2, 32) + 1;
  let port = null;
  const pending = new Map();
  const eventListeners = new Map(); // "namespace.event" -> Set<fn>

  // Gap-2 shape (Lilo's WEBKIT-GAPS 2, probe-confirmed on this WebKit in the
  // chrome-fixed6 run): WebKit discovers a context's event listeners by
  // walking the global `browser` — else `chrome` — and skips the context for
  // ALL native event delivery when neither is its own namespace object. The
  // browser root therefore must never be wrapped; the shim interposes on the
  // shared prototype instead. Because the prototype methods are what the
  // shim's own internals resolve too, the pristine natives are captured
  // before any patching and every internal use goes through them.
  const pristineNative = {
    connect: null,
    sendMessage: null,
    onConnectAdd: null,
    onConnectRemove: null,
    onMessageAdd: null,
    onMessageRemove: null,
  };
  // WebKit recreates a collected namespace member or event object without
  // the shim's patches while its namespace lives (Lilo-measured); the
  // interposed objects are pinned so identity — and with it the patches —
  // survives collection.
  const keptNativeObjects = new Set();
  function capturePristineNatives(nativeRuntime) {
    if (!nativeRuntime) return;
    if (!pristineNative.connect && typeof nativeRuntime.connect === 'function' && !nativeRuntime.connect.__mybroShimPort) {
      pristineNative.connect = nativeRuntime.connect;
    }
    if (!pristineNative.sendMessage && typeof nativeRuntime.sendMessage === 'function' && !nativeRuntime.sendMessage.__mybroShimSendMessage) {
      pristineNative.sendMessage = nativeRuntime.sendMessage;
    }
    const onConnect = nativeRuntime.onConnect;
    if (onConnect) {
      if (!pristineNative.onConnectAdd && typeof onConnect.addListener === 'function' && !onConnect.addListener.__mybroInterposed) {
        pristineNative.onConnectAdd = onConnect.addListener;
      }
      if (!pristineNative.onConnectRemove && typeof onConnect.removeListener === 'function' && !onConnect.removeListener.__mybroInterposed) {
        pristineNative.onConnectRemove = onConnect.removeListener;
      }
    }
    const onMessage = nativeRuntime.onMessage;
    if (onMessage) {
      if (!pristineNative.onMessageAdd && typeof onMessage.addListener === 'function' && !onMessage.addListener.__mybroInterposed) {
        pristineNative.onMessageAdd = onMessage.addListener;
      }
      if (!pristineNative.onMessageRemove && typeof onMessage.removeListener === 'function' && !onMessage.removeListener.__mybroInterposed) {
        pristineNative.onMessageRemove = onMessage.removeListener;
      }
    }
  }

  // Worker idle lifecycle, Lilo's measured shape: below Chrome's 30 s so a
  // worker WebKit started unloads at WebKit's first idle check as in Chrome.
  // The close is the broker's only trustworthy death signal on this WebKit,
  // where the channel otherwise outlives the worker and sends black-hole
  // without error (harness-measured). Activity keys on channel traffic —
  // every brokered message, reply and connect rides it; native-only API use
  // does not reset the timer yet (an approximation, annex-recorded).
  const IDLE_MS = 20000;
  let lastActivity = 0;
  let idleTimer = null;
  // Hooks the local-port layer registers: fresh channels re-report listener
  // state, idle closes tear brokered port objects down locally.
  const channelOpenHooks = [];
  const channelIdleHooks = [];

  function checkIdle() {
    const now = Date.now();
    const wait = lastActivity + IDLE_MS - now;
    if (wait > 0 || pending.size > 0) {
      idleTimer = setTimeout(checkIdle, wait > 0 ? wait : IDLE_MS / 4);
      return;
    }
    idleTimer = null;
    const closing = port;
    if (closing) {
      // Fire-and-forget by construction: no pending entry, because the close
      // answers nothing and the reply would land on a dying port anyway.
      try {
        closing.postMessage({ id: (nextId += 1), namespace: 'runtime', method: 'workerIdle', params: {} });
      } catch (_) { /* a resistant port closes all the same */ }
    }
    port = null;
    for (let i = 0; i < channelIdleHooks.length; i++) {
      try { channelIdleHooks[i](); } catch (_) { /* hook faults stay local */ }
    }
  }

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
    lastActivity = Date.now();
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

  // Once the chrome proxy is installed, reading globalThis.chrome.runtime
  // yields the shim's view — correct for extension code, fatal for the
  // channel: WebKit's connectNative must be reached on the NATIVE object.
  // realRuntime resolves through the marker back to the captured native
  // object, which installLocalPorts stores before swapping anything.
  function realRuntime() {
    const c = globalThis.chrome;
    if (!c) return null;
    const r = c.runtime;
    if (r && r.__mybroShimRuntime) return api.nativeRuntime || null;
    return r || null;
  }

  function connect() {
    if (port) return port;
    const runtime = realRuntime();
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
    if (isWorker) {
      lastActivity = Date.now();
      if (!idleTimer) idleTimer = setTimeout(checkIdle, IDLE_MS);
    }
    for (let i = 0; i < channelOpenHooks.length; i++) {
      try { channelOpenHooks[i](); } catch (_) { /* hook faults stay local */ }
    }
    return opened;
  }
  api.connect = connect;

  // The browser's revive signal, Lilo's measured shape: events queued for
  // this worker while its channel was idle-closed make the browser post a
  // broadcast on the background origin. The zombie worker's process is still
  // alive at that point, so the broadcast reaches it and the worker simply
  // reopens its channel — the handshake then flushes the very events that
  // caused the nudge, in order, and the worker keeps its in-memory state
  // instead of paying a cold restart. The kill-and-reload path behind it in
  // the browser covers the case where the process is already gone.
  if (isWorker && typeof BroadcastChannel === 'function') {
    try {
      const reconnect = new BroadcastChannel('mybro-reconnect');
      reconnect.onmessage = function (event) {
        try {
          // The two nudge intents share this broadcast but demand opposite
          // responses, and the broadcast reaches whatever worker hears it —
          // not the one the broker had in mind. A wake nudge fires when the
          // broker sees no channel at all, so the worker simply opens one if
          // absent; dropping a channel that already works is measurably
          // harmful (chrome-fixed7: the wake posted ahead of startup landed
          // right after the fresh handshake, and the drop tore down every
          // port the flush had just delivered). A revive nudge follows a
          // zombie declaration: in the zombie shape the channel still exists
          // even though the process stopped answering it, so the revive
          // signal must replace that channel rather than accepting it as
          // proof of life.
          if ((event && event.data) !== 'revive') {
            if (!port) connect();
            return;
          }
          if (port) {
            try { port.disconnect(); } catch (_) { /* a zombie need not answer its own close */ }
            handleDisconnect();
          }
          connect();
        } catch (_) { /* the browser's fallback covers a refused nudge */ }
      };
    } catch (_) { /* no BroadcastChannel — the browser falls back to restarting */ }
  }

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
      lastActivity = Date.now();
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

  // Browser-owned demand liveness probe. Broker-initiated event pushes are
  // otherwise fire-and-forget, so this ping is the one message the shim answers
  // without depending on any extension listener. It is never periodic: the
  // broker sends it only when a connect or event push needs the worker now.
  api.addEventListener('mybro', 'ping', function (info) {
    api.call('mybro', 'pong', { token: info && info.token }).catch(function () {});
  });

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
    const runtime = realRuntime();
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
  if (browserChannelContext) {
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
  } else {
    api.getContextsInstall = 'skipped-content-context';
  }

  // --- 5. runtime.connect / onConnect local ports ------------------------
  // WebKit's native ports measurably violate Chrome semantics (the probe
  // reproduces gap 43's duplicate delivery; Lilo measured drops, spurious
  // disconnects and cross-process id collisions on top), so between
  // extension pages and the worker the shim owns the port layer and the
  // browser's broker relays it — exactly the division Lilo ships. Content
  // scripts cannot join that channel directly because they have no
  // connectNative; they instead get a sequenced shim Port over one native
  // transport port, while the worker bridges that transport into the same
  // shim-space onConnect event extension code already uses. The replacement
  // is deliberate rather than absence-gated: the native implementation is
  // the thing being corrected.
  function shimEvent() {
    const listeners = new Set();
    return {
      addListener: function (fn) { if (typeof fn === 'function') listeners.add(fn); },
      removeListener: function (fn) { listeners.delete(fn); },
      hasListener: function (fn) { return listeners.has(fn); },
      hasListeners: function () { return listeners.size > 0; },
      _listeners: listeners,
      _fire: function (args, thisArg) {
        listeners.forEach(function (listener) {
          try { listener.apply(thisArg || null, args); } catch (_) { /* listener faults stay local */ }
        });
      },
    };
  }

  const localPortContext = browserChannelContext || isContentScript;

  function documentUrl() {
    try {
      if (typeof location !== 'undefined' && location.href) return location.href;
    } catch (_) { /* opaque origins report nothing */ }
    return undefined;
  }

  if (localPortContext) {
    const portsById = new Map();
    let nextPort = 1;
    const onConnectEvent = shimEvent();
    // runtime.onMessage keeps two audiences at once. Native registration
    // must still reach WebKit so content scripts' native sendMessage wake
    // path sees a listener, while the shim needs the same listener list to
    // dispatch browser-brokered messages that never touch WebKit's broken
    // startup path. The wrapper below therefore mirrors every registration
    // into both planes instead of replacing the native event.
    const onMessageListeners = new Set();
    let onMessageEvent = null;
    const runtimeMessagePrefix = '\u0000mybro-runtime-message-v1:';
    let internalRuntimeMessageHandler = null;
    function isRuntimeMessagePortName(name) {
      return typeof name === 'string' && name.indexOf(runtimeMessagePrefix) === 0;
    }
    function fireOnConnect(port) {
      if (port && isRuntimeMessagePortName(port.name)) {
        if (internalRuntimeMessageHandler) internalRuntimeMessageHandler(port);
        else {
          try { port.disconnect(); } catch (_) { /* already closed */ }
        }
        return;
      }
      onConnectEvent._fire([port], null);
    }

    // The worker event buffer: broker-pushed events can arrive mid-eval —
    // the handshake completes and flushes while the vendor file is still
    // running — and a listener that does not exist yet is a dropped event.
    // Everything fanout-shaped therefore funnels through enqueueOrRun,
    // which holds events until the worker wrapper marks eval done. Pages have
    // no exact eval-completion signal; the one-shot message transport holds
    // only its own requests until the document-boot boundary below instead.
    const eventBuffer = [];
    let eventsOpen = !isWorker;
    // Extension pages have no wrapper-generated eval completion signal the
    // way workers do. Until initial document evaluation settles, an empty
    // listener report is only boot evidence, never authoritative absence;
    // Chrome's registration race lives exactly in that interval.
    // DOMContentLoaded is the closest page boundary because classic, deferred
    // and module scripts have all run by then; the fallback timer bounds the
    // unknown state if the event itself is missed.
    let pageBootComplete = isWorker || !browserChannelContext;
    const pageBootTasks = [];
    const runWhenPageBootSettles = function (fn) {
      if (pageBootComplete) fn();
      else pageBootTasks.push(fn);
    };
    const markPageBootComplete = function () {
      if (pageBootComplete) return;
      pageBootComplete = true;
      reportListeners();
      while (pageBootTasks.length) pageBootTasks.shift()();
    };
    if (!pageBootComplete) {
      try {
        if (typeof document !== 'undefined' && (document.readyState === 'interactive' || document.readyState === 'complete')) {
          setTimeout(markPageBootComplete, 0);
        } else if (typeof window !== 'undefined' && window.addEventListener) {
          window.addEventListener('DOMContentLoaded', markPageBootComplete, { once: true });
          window.addEventListener('load', markPageBootComplete, { once: true });
        }
      } catch (_) { /* the bounded fallback below still settles the report */ }
      setTimeout(markPageBootComplete, 2000);
    }
    const dispatchBufferedEvents = function () {
      if (eventsOpen) return;
      eventsOpen = true;
      while (eventBuffer.length) eventBuffer.shift()();
    };
    if (isWorker) {
      globalThis.__mybroWorkerReady = function () {
        dispatchBufferedEvents();
        // Eval completion is the point at which even an empty listener set
        // becomes authoritative; without this final report the broker would
        // keep treating a listenerless worker as unknown forever.
        reportListeners();
      };
    }
    const enqueueOrRun = function (fn) {
      if (eventsOpen) fn();
      else eventBuffer.push(fn);
    };

    function fireDisconnect(port, lastErrorMessage) {
      if (!portsById.has(port._portId)) {
        // Already torn down locally; a second disconnect is a no-op.
        return;
      }
      portsById.delete(port._portId);
      port._dead = true;
      if (lastErrorMessage) port._lastErrorMessage = lastErrorMessage;
      port.onDisconnect._fire([port], port);
    }

    function createPort(name, portId, sender, transport) {
      const postTransport = transport && transport.postMessage || function (message) {
        // Fire-and-forget with the channel's FIFO carrying the ordering;
        // a rejected call means the broker or channel is gone, which is
        // indistinguishable from the far end closing — the disconnect
        // event that follows is the honest signal, so nothing else fires.
        api.call('runtime', 'portMessage', { portId: portId, message: message }).catch(function () {});
      };
      const disconnectTransport = transport && transport.disconnect || function () {
        api.call('runtime', 'portDisconnect', { portId: portId }).catch(function () {});
      };
      const port = {
        name: name,
        sender: sender,
        onMessage: shimEvent(),
        onDisconnect: shimEvent(),
        _portId: portId,
        _dead: false,
        postMessage: function (message) {
          if (port._dead) {
            throw new Error('Attempting to use a disconnected port object');
          }
          postTransport(message);
        },
        disconnect: function () {
          if (port._dead) return;
          port._dead = true;
          portsById.delete(portId);
          disconnectTransport();
          // Chrome: a port's own disconnect() never fires its onDisconnect.
        },
      };
      return port;
    }

    // Content-script bridge. The content world cannot open the browser-owned
    // magic channel (Chrome likewise exposes no connectNative there), so one
    // native runtime port is the transport and the shim owns the Chrome port
    // semantics around it: a bounded connect handshake covers WebKit's
    // measured pre-connect drop window, application messages carry per-side
    // sequence numbers so native duplication cannot deliver twice, and the
    // worker forwards the accepted connection into the same shim onConnect
    // event extension pages already use. The native port is never exposed to
    // extension code.
    const CONTENT_BRIDGE_MARK = 'mybro-content-port-v1';

    function copyJsonish(value, depth) {
      if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        return value;
      }
      if (!value || typeof value !== 'object' || depth > 4) return undefined;
      try {
        return JSON.parse(JSON.stringify(value));
      } catch (_) {
        return undefined;
      }
    }

    function copySenderShape(sender, fallbackUrl) {
      if (!sender || typeof sender !== 'object') {
        return fallbackUrl ? { url: fallbackUrl } : undefined;
      }
      const copy = {};
      const cloned = copyJsonish(sender, 0);
      if (cloned && typeof cloned === 'object') {
        Object.keys(cloned).forEach(function (key) { copy[key] = cloned[key]; });
      }
      ['id', 'url', 'frameId', 'documentId'].forEach(function (key) {
        try {
          const value = sender[key];
          if (typeof value === 'string' || typeof value === 'number') copy[key] = value;
        } catch (_) { /* host-object getters are best-effort */ }
      });
      try {
        if (sender.tab && typeof sender.tab === 'object') {
          const tab = copyJsonish(sender.tab, 0) || {};
          ['id', 'index', 'windowId', 'groupId'].forEach(function (key) {
            try {
              if (typeof sender.tab[key] === 'number') tab[key] = sender.tab[key];
            } catch (_) { /* same */ }
          });
          ['active', 'audible', 'discarded', 'frozen', 'highlighted', 'incognito', 'pinned', 'selected'].forEach(function (key) {
            try {
              if (typeof sender.tab[key] === 'boolean') tab[key] = sender.tab[key];
            } catch (_) { /* same */ }
          });
          ['status', 'title', 'url'].forEach(function (key) {
            try {
              if (typeof sender.tab[key] === 'string') tab[key] = sender.tab[key];
            } catch (_) { /* same */ }
          });
          copy.tab = tab;
        }
      } catch (_) { /* sender.tab absence is tolerated */ }
      if (!copy.url && fallbackUrl) copy.url = fallbackUrl;
      return Object.keys(copy).length > 0 ? copy : undefined;
    }

    function contentPacket(type, token, extra) {
      const packet = extra || {};
      packet[CONTENT_BRIDGE_MARK] = true;
      packet.type = type;
      packet.token = token;
      return packet;
    }

    function isContentPacket(packet) {
      return !!(packet && typeof packet === 'object' && packet[CONTENT_BRIDGE_MARK] === true);
    }

    function makeSequencedInbound() {
      return { next: 1, buffered: {} };
    }

    function acceptSequenced(inbound, packet, deliver) {
      const sequence = typeof packet.sequence === 'number' ? packet.sequence : -1;
      if (sequence < 1 || sequence < inbound.next) return;
      if (sequence > inbound.next) {
        inbound.buffered[sequence] = packet;
        return;
      }
      deliver(packet.message);
      inbound.next += 1;
      while (inbound.buffered[inbound.next]) {
        const buffered = inbound.buffered[inbound.next];
        delete inbound.buffered[inbound.next];
        deliver(buffered.message);
        inbound.next += 1;
      }
    }

    function createContentBridgePort(connectInfo, nativeRuntime) {
      const name = connectInfo && typeof connectInfo.name === 'string' ? connectInfo.name : '';
      const portId = 'cp-' + tag + '-' + (nextPort += 1);
      // The pristine capture, never the property chain: the interposed
      // connect is the shim itself, and resolving it here would recurse.
      const nativeConnect = pristineNative.connect || (nativeRuntime && nativeRuntime.connect);
      if (typeof nativeConnect !== 'function' || nativeConnect.__mybroShimPort) {
        throw new Error('runtime.connect is unavailable in this content script');
      }
      const nativePort = nativeConnect.call(nativeRuntime, { name: name });
      const state = {
        ready: false,
        helloAttempts: 0,
        pendingOut: [],
        outboundSequence: 0,
        inbound: makeSequencedInbound(),
      };
      let logical = null;
      const postPacket = function (packet) {
        try {
          nativePort.postMessage(packet);
          return true;
        } catch (_) {
          return false;
        }
      };
      const transport = {
        postMessage: function (message) {
          state.outboundSequence += 1;
          const packet = contentPacket('message', portId, {
            sequence: state.outboundSequence,
            message: message,
          });
          // Queueing until the handshake ack is what removes WebKit's
          // measured pre-connect delivery race without relying on native
          // FIFO before the worker endpoint exists.
          if (!state.ready) state.pendingOut.push(packet);
          else postPacket(packet);
        },
        disconnect: function () {
          postPacket(contentPacket('disconnect', portId));
          try { nativePort.disconnect(); } catch (_) { /* already closed */ }
        },
      };
      logical = createPort(name, portId, undefined, transport);
      portsById.set(portId, logical);

      const hello = contentPacket('hello', portId, {
        name: name,
        senderUrl: documentUrl(),
      });
      const sendHello = function () {
        if (logical._dead || state.ready) return;
        state.helloAttempts += 1;
        postPacket(hello);
        // Thirty seconds is still bounded, but long enough for the broker's
        // measured zombie ladder (probe, supervised nudge, kill and reload)
        // when another extension context is what supplies the recovery demand.
        if (state.helloAttempts < 60) {
          setTimeout(sendHello, 500);
        } else {
          fireDisconnect(logical, 'Receiving end does not exist');
          try { nativePort.disconnect(); } catch (_) { /* already closed */ }
        }
      };

      nativePort.onMessage.addListener(function (packet) {
        if (!isContentPacket(packet) || packet.token !== portId || logical._dead) return;
        if (packet.type === 'ack') {
          if (state.ready) return;
          state.ready = true;
          const pending = state.pendingOut.splice(0);
          pending.forEach(function (queued) { postPacket(queued); });
          return;
        }
        if (packet.type === 'refused') {
          fireDisconnect(logical, typeof packet.reason === 'string' ? packet.reason : 'Receiving end does not exist');
          try { nativePort.disconnect(); } catch (_) { /* already closed */ }
          return;
        }
        if (packet.type === 'message') {
          acceptSequenced(state.inbound, packet, function (message) {
            logical.onMessage._fire([message, logical], logical);
          });
          return;
        }
        if (packet.type === 'disconnect') {
          fireDisconnect(logical, null);
        }
      });
      nativePort.onDisconnect.addListener(function () {
        let lastError = null;
        try {
          lastError = nativeRuntime.lastError && nativeRuntime.lastError.message;
        } catch (_) { /* lastError is diagnostic only */ }
        fireDisconnect(logical, lastError || null);
      });
      setTimeout(sendHello, 0);
      return logical;
    }

    function installWorkerContentBridge(nativeRuntime) {
      if (!isWorker || !nativeRuntime || !nativeRuntime.onConnect) return;
      // The bridge listener must land on the native event object itself:
      // after the gap-2 interposition the property chain resolves to the
      // shim-routed method, which would feed the bridge into the shim plane
      // it is the transport for.
      const nativeAddListener = pristineNative.onConnectAdd ||
        (typeof nativeRuntime.onConnect.addListener === 'function' && !nativeRuntime.onConnect.addListener.__mybroInterposed
          ? nativeRuntime.onConnect.addListener
          : null);
      if (!nativeAddListener) return;
      nativeAddListener.call(nativeRuntime.onConnect, function (nativePort) {
        if (!nativePort || !nativePort.onMessage) return;
        const state = {
          token: null,
          helloSeen: false,
          ackSent: false,
          logical: null,
          outboundSequence: 0,
          inbound: makeSequencedInbound(),
        };
        const postPacket = function (packet) {
          try {
            nativePort.postMessage(packet);
            return true;
          } catch (_) {
            return false;
          }
        };
        const closeNative = function () {
          try { nativePort.disconnect(); } catch (_) { /* already closed */ }
        };
        const completeHello = function (packet) {
          if (state.helloSeen) {
            if (state.ackSent) postPacket(contentPacket('ack', state.token));
            return;
          }
          state.helloSeen = true;
          state.token = packet.token;
          const sender = copySenderShape(nativePort.sender, packet.senderUrl);
          const transport = {
            postMessage: function (message) {
              state.outboundSequence += 1;
              postPacket(contentPacket('message', state.token, {
                sequence: state.outboundSequence,
                message: message,
              }));
            },
            disconnect: function () {
              postPacket(contentPacket('disconnect', state.token));
              closeNative();
            },
          };
          const logical = createPort(
            typeof packet.name === 'string' ? packet.name : '',
            state.token,
            sender,
            transport,
          );
          state.logical = logical;
          portsById.set(state.token, logical);
          enqueueOrRun(function () {
            if (logical._dead) return;
            if (!isRuntimeMessagePortName(logical.name) && onConnectEvent._listeners.size === 0) {
              portsById.delete(state.token);
              logical._dead = true;
              postPacket(contentPacket('refused', state.token, { reason: 'Receiving end does not exist' }));
              closeNative();
              return;
            }
            // The extension listener runs before the ack: posts made inside
            // onConnect are sequenced behind it on the content side even if
            // WebKit happens to deliver them first.
            fireOnConnect(logical);
            state.ackSent = true;
            postPacket(contentPacket('ack', state.token));
          });
        };
        nativePort.onMessage.addListener(function (packet) {
          if (!isContentPacket(packet)) return;
          if (packet.type === 'hello' && typeof packet.token === 'string') {
            completeHello(packet);
            return;
          }
          if (!state.logical || packet.token !== state.token || state.logical._dead) return;
          if (packet.type === 'message') {
            acceptSequenced(state.inbound, packet, function (message) {
              state.logical.onMessage._fire([message, state.logical], state.logical);
            });
            return;
          }
          if (packet.type === 'disconnect') {
            fireDisconnect(state.logical, null);
          }
        });
        nativePort.onDisconnect.addListener(function () {
          if (state.logical) fireDisconnect(state.logical, null);
        });
      });
    }

    function reportListeners() {
      const events = [];
      if (onConnectEvent._listeners.size > 0) events.push('runtime.onConnect');
      if (onMessageListeners.size > 0) events.push('runtime.onMessage');
      if (notificationsOnClicked._listeners.size > 0) events.push('notifications.onClicked');
      if (idleOnStateChanged._listeners.size > 0) events.push('idle.onStateChanged');
      api.call('runtime', 'reportListeners', {
        events: events,
        // An early worker report is boot evidence, not authoritative absence:
        // the vendor file may not have reached its listener registrations yet.
        // The broker treats only a settled report as a negative answer. The
        // first onConnect registration is itself settlement for the connect
        // path; worker eval completion covers workers with no such listener.
        bootComplete: isWorker
          ? eventsOpen || onConnectEvent._listeners.size > 0 || onMessageListeners.size > 0
          : pageBootComplete,
      }).catch(function () {});
    }

    // chrome.offscreen: WebKit knows no such namespace at all (probe-measured),
    // so the shim owns the whole surface and the browser hosts the document.
    // Dual promise/callback shape matches Chrome; the native side answers
    // createDocument at navigation completion, so a message sent in .then
    // reaches the document.
    function offscreenCall(method, params, callback, map) {
      const queried = api.call('offscreen', method, params || {}).then(function (result) {
        return map ? map(result) : undefined;
      });
      if (typeof callback === 'function') {
        queried.then(function (value) { callback(value); }, function () { callback(); });
        return undefined;
      }
      return queried;
    }
    const offscreenNamespace = {
      createDocument: function (parameters, callback) {
        return offscreenCall('createDocument', {
          url: parameters && parameters.url,
          reasons: parameters && parameters.reasons,
          justification: parameters && parameters.justification,
        }, callback);
      },
      closeDocument: function (callback) {
        return offscreenCall('closeDocument', {}, callback);
      },
      hasDocument: function (callback) {
        return offscreenCall('hasDocument', {}, callback, function (result) {
          return !!(result && result.present);
        });
      },
    };

    // chrome.notifications: another namespace WebKit lacks entirely. Same
    // dual-shape rule as offscreen; presses arrive as broker-pushed events
    // and fan out through a shim event, and listener presence is reported so
    // the broker's wake gating knows the worker listens — the worker is
    // near-certainly dead when a user presses, and Chrome wakes for it.
    const notificationsOnClicked = shimEvent();
    function notificationsCall(method, params, callback, map) {
      const queried = api.call('notifications', method, params || {}).then(function (result) {
        return map ? map(result) : undefined;
      });
      if (typeof callback === 'function') {
        queried.then(function (value) { callback(value); }, function () { callback(); });
        return undefined;
      }
      return queried;
    }
    const notificationsNamespace = {
      // Chrome's create is overloaded: (options, callback?) or
      // (id, options, callback?). A string first argument is the id shape.
      create: function (first, second, third) {
        let id;
        let options;
        let callback;
        if (typeof first === 'string') {
          id = first;
          options = second;
          callback = third;
        } else {
          options = first;
          callback = second;
        }
        return notificationsCall('create', {
          notificationId: id,
          options: options || {},
        }, callback, function (result) {
          return result && result.notificationId;
        });
      },
      update: function (id, options, callback) {
        return notificationsCall('update', {
          notificationId: id,
          options: options || {},
        }, callback, function (result) {
          return !!(result && result.updated);
        });
      },
      clear: function (id, callback) {
        return notificationsCall('clear', { notificationId: id }, callback, function (result) {
          return !!(result && result.wasCleared);
        });
      },
      getAll: function (callback) {
        return notificationsCall('getAll', {}, callback, function (result) {
          return result || {};
        });
      },
      getPermissionLevel: function (callback) {
        return notificationsCall('getPermissionLevel', {}, callback, function (result) {
          return (result && result.level) || 'granted';
        });
      },
      onClicked: notificationsOnClicked,
      // Buttons are dropped at the platform boundary (M7's documented
      // constraint), but Chrome's namespace carries the event whatever the
      // platform delivers — extensions like Bitwarden subscribe
      // unconditionally, and a missing event object turns their feature
      // detection toward unsupported-browser fallbacks. Inert, never fires.
      onButtonClicked: shimEvent(),
    };
    api.addEventListener('notifications', 'onClicked', function (id) {
      enqueueOrRun(function () {
        notificationsOnClicked._fire([id], null);
      });
    });
    // Listener changes re-report: the broker gates the press's wake on the
    // reported set, and a listener added after the channel opened otherwise
    // never reaches it.
    const clickedAdd = notificationsOnClicked.addListener;
    const clickedRemove = notificationsOnClicked.removeListener;
    notificationsOnClicked.addListener = function (fn) {
      clickedAdd(fn);
      reportListeners();
    };
    notificationsOnClicked.removeListener = function (fn) {
      clickedRemove(fn);
      reportListeners();
    };

    // chrome.idle: detection is browser-owned (IOKit), the shim owns the
    // surface. Listening arms detection — Chrome fires onStateChanged for a
    // listener whether or not the interval was ever set — so registration
    // tells the native side to watch, and the listener report gates the
    // broker's wake for transitions (the worker is essentially always dead
    // when the user goes idle).
    const idleOnStateChanged = shimEvent();
    function idleCall(method, params, callback, map) {
      const queried = api.call('idle', method, params || {}).then(function (result) {
        return map ? map(result) : undefined;
      });
      if (typeof callback === 'function') {
        queried.then(function (value) { callback(value); }, function () { callback(); });
        return undefined;
      }
      return queried;
    }
    const idleNamespace = {
      queryState: function (detectionIntervalInSeconds, callback) {
        return idleCall('queryState', {
          detectionIntervalInSeconds: detectionIntervalInSeconds,
        }, callback, function (result) {
          return result && result.state;
        });
      },
      setDetectionInterval: function (intervalInSeconds) {
        idleCall('setDetectionInterval', { intervalInSeconds: intervalInSeconds }).catch(function () {});
      },
      onStateChanged: idleOnStateChanged,
    };
    api.addEventListener('idle', 'onStateChanged', function (state) {
      enqueueOrRun(function () {
        idleOnStateChanged._fire([state], null);
      });
    });
    const idleAdd = idleOnStateChanged.addListener;
    const idleRemove = idleOnStateChanged.removeListener;
    idleOnStateChanged.addListener = function (fn) {
      idleAdd(fn);
      if (idleOnStateChanged._listeners.size === 1) {
        api.call('idle', 'watch', {}).catch(function () {});
      }
      reportListeners();
    };
    idleOnStateChanged.removeListener = function (fn) {
      idleRemove(fn);
      reportListeners();
    };

    // The broker keys listener state per channel, so a fresh channel knows
    // nothing until the first change re-reports — report at every open.
    // reportListeners rides api.call, which is what opened the channel; the
    // handshake's FIFO ordering ahead of it is the channel's guarantee.
    channelOpenHooks.push(reportListeners);

    // An idle close is the worker stopping as far as the broker is concerned:
    // its port ends are torn down broker-side, and the local objects go dead
    // the same way — silently, because Chrome fires no worker-side disconnect
    // for a stopped worker (there is no worker to fire it in). A worker that
    // WebKit then keeps alive anyway holds dead objects, matching what a
    // restarted worker would see.
    channelIdleHooks.push(function () {
      portsById.forEach(function (port) { port._dead = true; });
      portsById.clear();
    });

    function installLocalPorts() {
      const runtime = globalThis.chrome && chrome.runtime;
      if (!runtime) return false;
      let nextRuntimeMessage = 1;

      // Opens one brokered shim port and exposes the broker's connect answer
      // alongside it. Extension-facing connect callers need only the port;
      // the one-shot message transport below needs the endpoint count to
      // know when every receiving context has answered "no response".
      function openBrokerPort(name, extraParams) {
        const portId = 'lp-' + tag + '-' + (nextPort += 1);
        const port = createPort(name, portId, undefined);
        portsById.set(portId, port);
        const params = {
          portId: portId,
          name: name,
          senderUrl: documentUrl(),
        };
        if (extraParams) {
          Object.keys(extraParams).forEach(function (key) { params[key] = extraParams[key]; });
        }
        const outcome = new Promise(function (resolve, reject) {
          api.call('runtime', 'connect', params).then(function (result) {
            if (result && result.failed) {
              fireDisconnect(port, result.failed);
              resolve(result);
              return;
            }
            resolve(result || {});
          }).catch(function (error) {
            fireDisconnect(port, 'the mybro channel is unavailable');
            reject(error);
          });
        });
        return { port: port, outcome: outcome };
      }

      // One-shot runtime messages ride a short-lived internal shim port.
      // This is the correction for the measured first-load black hole: the
      // broker's connect path owns worker wake, queuing, zombie probing and
      // ordered delivery, none of which native runtime.sendMessage reaches
      // on this WebKit. The port itself is never exposed to extension
      // onConnect listeners; it is only transport for this request.
      function sendBrokeredRuntimeMessage(message) {
        return new Promise(function (resolve, reject) {
          const requestId = 'rm-' + tag + '-' + (nextRuntimeMessage += 1);
          const opened = openBrokerPort(runtimeMessagePrefix + requestId, { forMessage: true });
          const port = opened.port;
          let expectedEndpoints = null;
          let noneCount = 0;
          let settled = false;

          function closeTransport() {
            if (!port._dead) {
              try { port.disconnect(); } catch (_) { /* already closed */ }
            }
          }
          function succeed(response) {
            if (settled) return;
            settled = true;
            closeTransport();
            resolve(response);
          }
          function fail(error) {
            if (settled) return;
            settled = true;
            closeTransport();
            reject(error instanceof Error ? error : new Error(String(error)));
          }
          function finishWithoutResponse() {
            succeed(undefined);
          }
          function countNoResponse() {
            noneCount += 1;
            if (expectedEndpoints !== null && noneCount >= expectedEndpoints) finishWithoutResponse();
          }

          opened.outcome.then(function (result) {
            if (settled) return;
            if (result && result.failed) {
              fail(new Error(String(result.failed)));
              return;
            }
            expectedEndpoints = result && typeof result.endpoints === 'number' ? result.endpoints : 0;
            if (expectedEndpoints === 0) {
              fail(new Error('Receiving end does not exist'));
              return;
            }
            if (noneCount >= expectedEndpoints) finishWithoutResponse();
          }, fail);

          port.onMessage.addListener(function (packet) {
            if (!packet || packet.runtimeMessage !== requestId || settled) return;
            if (packet.type === 'response') {
              succeed(packet.response);
            } else if (packet.type === 'none') {
              countNoResponse();
            }
          });
          port.onDisconnect.addListener(function () {
            // Broker teardown means every endpoint that could still answer
            // is gone. In Chrome that is a no-response completion, not proof
            // of a positive response.
            if (!settled) finishWithoutResponse();
          });
          try {
            port.postMessage({ runtimeMessage: requestId, type: 'request', message: message });
          } catch (error) {
            fail(error);
          }
        });
      }

      // Content scripts cannot reach the browser broker, but they do have
      // the worker-bound sequenced bridge above. A one-shot message uses one
      // internal bridge port, so worker delivery, response ordering and
      // sender shape share exactly the connect path instead of depending on
      // native sendMessage's measured startup black hole. This is honestly
      // scoped to the worker endpoint: content-script broadcast into other
      // extension pages is not implemented and is not claimed here.
      function sendContentRuntimeMessage(message, nativeRuntime) {
        return new Promise(function (resolve, reject) {
          const requestId = 'rmc-' + tag + '-' + (nextRuntimeMessage += 1);
          let port;
          try {
            port = createContentBridgePort({ name: runtimeMessagePrefix + requestId }, nativeRuntime);
          } catch (error) {
            reject(error);
            return;
          }
          let settled = false;
          function closeTransport() {
            if (!port._dead) {
              try { port.disconnect(); } catch (_) { /* already closed */ }
            }
          }
          function succeed(response) {
            if (settled) return;
            settled = true;
            closeTransport();
            resolve(response);
          }
          function fail(error) {
            if (settled) return;
            settled = true;
            closeTransport();
            reject(error instanceof Error ? error : new Error(String(error)));
          }
          port.onMessage.addListener(function (packet) {
            if (!packet || packet.runtimeMessage !== requestId || settled) return;
            if (packet.type === 'response') succeed(packet.response);
            else if (packet.type === 'none') succeed(undefined);
          });
          port.onDisconnect.addListener(function () {
            if (!settled) fail(new Error(port._lastErrorMessage || 'Receiving end does not exist'));
          });
          try {
            port.postMessage({ runtimeMessage: requestId, type: 'request', message: message });
          } catch (error) {
            fail(error);
          }
        });
      }

      const implementation = function (first, second) {
        const connectInfo = typeof first === 'string' ? second : first;
        const name = connectInfo && typeof connectInfo.name === 'string' ? connectInfo.name : '';
        if (isContentScript) {
          return createContentBridgePort(connectInfo, nativeChrome.runtime);
        }
        return openBrokerPort(name, null).port;
      };
      implementation.__mybroShimPort = true;
      // Lilo's measured design, which this project re-implements because the
      // probe confirmed every step of its motivation on this WebKit:
      //   - runtime.onConnect is non-writable, and defineProperty on it
      //     silently does nothing despite configurable:true (probe-measured)
      //   - chrome.runtime on the chrome object behaves exactly the same
      //     (probe-measured: writable:false, defineProperty no-effect)
      //   - patching the native objects is therefore impossible; Lilo's
      //     shipped answer is to never touch them and install a Proxy as
      //     globalThis.chrome instead, which hands out a per-namespace view.
      // The runtime view is a prototype chain over the native object.
      // Assignment can never create its own properties — a non-writable
      // property anywhere on the chain rejects assignment even when the
      // object itself is plain (strict mode throws — this exact throw
      // killed the worker's eval in the first attempt). defineProperty is
      // unaffected by the chain. The native references are captured BEFORE
      // the swap so the shim's own channel keeps resolving connectNative on
      // the native object — extension code sees the view, the shim does not.
      const nativeChrome = globalThis.chrome;
      if (!nativeChrome || !nativeChrome.runtime) return false;
      capturePristineNatives(nativeChrome.runtime);
      api.nativeRuntime = nativeChrome.runtime;
      // The worker's one native onConnect listener is the transport bridge
      // for content scripts. It is browser-owned plumbing, not a mirror of
      // extension listener state: only packets carrying the shim handshake
      // become logical ports, so raw/native uses keep their existing meaning.
      installWorkerContentBridge(nativeChrome.runtime);

      function postRuntimeMessageResult(port, requestId, type, response) {
        try {
          const packet = { runtimeMessage: requestId, type: type };
          if (type === 'response') packet.response = response;
          port.postMessage(packet);
        } catch (_) { /* a dead transport is indistinguishable from no response */ }
        try { port.disconnect(); } catch (_) { /* already closed */ }
      }

      function dispatchRuntimeMessageListeners(message, sender, respond, respondNone) {
        const listeners = Array.from(onMessageListeners);
        if (listeners.length === 0) {
          respondNone();
          return;
        }
        let settled = false;
        let syncPhase = true;
        let asyncHolds = 0;
        let pendingPromises = 0;
        function finishResponse(response) {
          if (settled) return;
          settled = true;
          respond(response);
        }
        function finishNone() {
          if (settled) return;
          settled = true;
          respondNone();
        }
        function maybeFinishNone() {
          if (!settled && !syncPhase && asyncHolds === 0 && pendingPromises === 0) finishNone();
        }
        listeners.forEach(function (listener) {
          let result;
          try {
            result = listener(message, sender, finishResponse);
          } catch (_) {
            result = undefined;
          }
          if (result === true) {
            asyncHolds += 1;
          } else if (result && typeof result.then === 'function') {
            pendingPromises += 1;
            Promise.resolve(result).then(function (response) {
              pendingPromises -= 1;
              if (response !== undefined) finishResponse(response);
              else maybeFinishNone();
            }, function () {
              pendingPromises -= 1;
              maybeFinishNone();
            });
          }
        });
        syncPhase = false;
        maybeFinishNone();
      }

      internalRuntimeMessageHandler = function (port) {
        port.onMessage.addListener(function (packet) {
          if (!packet || packet.type !== 'request' || typeof packet.runtimeMessage !== 'string') return;
          const requestId = packet.runtimeMessage;
          runWhenPageBootSettles(function () {
            dispatchRuntimeMessageListeners(packet.message, port.sender, function (response) {
              postRuntimeMessageResult(port, requestId, 'response', response);
            }, function () {
              postRuntimeMessageResult(port, requestId, 'none');
            });
          });
        });
      };

      const nativeOnMessageEvent = nativeChrome.runtime.onMessage;
      // The dual-plane mirror registers through the pristine methods only:
      // once the gap-2 interposition is in place the property chain resolves
      // back into this shim event, which would recurse.
      const nativeOnMessageAdd = pristineNative.onMessageAdd ||
        (nativeOnMessageEvent && typeof nativeOnMessageEvent.addListener === 'function' && !nativeOnMessageEvent.addListener.__mybroInterposed
          ? nativeOnMessageEvent.addListener
          : null);
      const nativeOnMessageRemove = pristineNative.onMessageRemove ||
        (nativeOnMessageEvent && typeof nativeOnMessageEvent.removeListener === 'function' && !nativeOnMessageEvent.removeListener.__mybroInterposed
          ? nativeOnMessageEvent.removeListener
          : null);
      onMessageEvent = {
        addListener: function (listener) {
          if (typeof listener !== 'function') return;
          if (nativeOnMessageAdd) {
            try {
              nativeOnMessageAdd.call(nativeOnMessageEvent, listener);
            } catch (_) {
              // The brokered plane is the correction plane, not a fallback
              // subordinate to the broken native one: a native registration
              // fault must not make the listener invisible everywhere.
            }
          }
          const before = onMessageListeners.size;
          onMessageListeners.add(listener);
          if (onMessageListeners.size !== before) reportListeners();
        },
        removeListener: function (listener) {
          if (nativeOnMessageRemove) {
            try { nativeOnMessageRemove.call(nativeOnMessageEvent, listener); } catch (_) { /* best effort */ }
          }
          const removed = onMessageListeners.delete(listener);
          if (removed) reportListeners();
        },
        hasListener: function (listener) {
          return onMessageListeners.has(listener);
        },
        hasListeners: function () {
          return onMessageListeners.size > 0;
        },
        _listeners: onMessageListeners,
      };

      const nativeSendMessage = typeof nativeChrome.runtime.sendMessage === 'function'
        ? nativeChrome.runtime.sendMessage.bind(nativeChrome.runtime)
        : null;
      function sendMessageImplementation() {
        const args = Array.prototype.slice.call(arguments);
        const ownId = nativeChrome.runtime && nativeChrome.runtime.id;
        const firstNamesExtension = typeof args[0] === 'string'
          && args.length > 1
          && typeof args[1] !== 'function';
        if (firstNamesExtension && args[0] !== ownId) {
          if (!nativeSendMessage) return Promise.reject(new Error('runtime.sendMessage is unavailable'));
          return nativeSendMessage.apply(null, args);
        }
        if (firstNamesExtension) args.shift();
        const message = args.shift();
        let callback = null;
        if (typeof args[args.length - 1] === 'function') callback = args.pop();
        const options = args[0];
        // TLS channel identity is a native-only input the shim cannot
        // synthesize. That explicit option therefore keeps the native path
        // rather than silently dropping the requested shape.
        if (options && typeof options === 'object' && options.includeTlsChannelId === true && nativeSendMessage) {
          return nativeSendMessage.apply(null, [message, options].concat(callback ? [callback] : []));
        }
        const answered = browserChannelContext
          ? sendBrokeredRuntimeMessage(message)
          : sendContentRuntimeMessage(message, nativeChrome.runtime);
        if (callback) {
          answered.then(function (response) { callback(response); }, function () { callback(); });
          return undefined;
        }
        return answered;
      }

      // WebKit's native methods need their namespace as `this` — measured:
      // connectNative read through the bare chain returns undefined instead
      // of a port. The view therefore owns every inherited method bound to
      // the native runtime (Lilo's view does the same); non-functions get
      // live getter/setter forwarding so identity and later native state
      // changes stay visible. connect/onConnect/marker are installed after
      // and win over the forwarded members.
      const runtimeView = (function buildView(namespace) {
        const skip = { constructor: 1, connect: 1, onConnect: 1, onMessage: 1, sendMessage: 1, __mybroShimRuntime: 1 };
        const own = {};
        for (let object = namespace; object !== null && object !== Object.prototype; object = Object.getPrototypeOf(object)) {
          const names = Object.getOwnPropertyNames(object);
          for (let i = 0; i < names.length; i++) {
            const name = names[i];
            if (skip[name] || Object.prototype.hasOwnProperty.call(own, name)) continue;
            let value;
            try { value = namespace[name]; } catch (_) { continue; }
            if (typeof value === 'function') {
              own[name] = { value: value.bind(namespace), writable: true, configurable: true, enumerable: true };
            } else {
              (function (n) {
                own[n] = {
                  get: function () { return namespace[n]; },
                  set: function (next) { namespace[n] = next; },
                  configurable: true, enumerable: true,
                };
              })(name);
            }
          }
        }
        return Object.create(namespace, own);
      })(nativeChrome.runtime);
      Object.defineProperty(runtimeView, 'connect', { value: implementation, configurable: true, writable: true, enumerable: true });
      Object.defineProperty(runtimeView, 'onConnect', { value: onConnectEvent, configurable: true, writable: true, enumerable: true });
      Object.defineProperty(runtimeView, 'onMessage', { value: onMessageEvent, configurable: true, writable: true, enumerable: true });
      Object.defineProperty(runtimeView, 'sendMessage', {
        value: sendMessageImplementation,
        configurable: true,
        writable: true,
        enumerable: true,
      });
      Object.defineProperty(runtimeView, '__mybroShimRuntime', { value: true, configurable: true });
      // chrome.scripting exists natively but WebKit omits the documented
      // ExecutionWorld enum (measured: typeof undefined in a chrome-route
      // worker on macOS 27). Bitwarden reads `.ISOLATED` off it while
      // building every injection call, so the absence kills the call with
      // a TypeError before WebKit ever sees it — the measured
      // triggerAutofillScriptInjection processing failure. The enum is a
      // pair of constants; the patch prefers defining it on the native
      // object (identity preserved) and falls back to a prototype layer
      // when the native object resists extension.
      const executionWorldEnum = Object.freeze({ ISOLATED: 'ISOLATED', MAIN: 'MAIN' });
      let scriptingFallbackView = null;
      const scriptingViewOf = function (nativeScripting) {
        if (!nativeScripting || typeof nativeScripting !== 'object') return nativeScripting;
        if (nativeScripting.ExecutionWorld) return nativeScripting;
        try {
          Object.defineProperty(nativeScripting, 'ExecutionWorld', {
            value: executionWorldEnum, configurable: true, writable: true, enumerable: true,
          });
          if (nativeScripting.ExecutionWorld) return nativeScripting;
        } catch (_) { /* fall through to the prototype layer */ }
        if (!scriptingFallbackView) {
          scriptingFallbackView = Object.create(nativeScripting, {
            ExecutionWorld: { value: executionWorldEnum, configurable: true, writable: true, enumerable: true },
          });
        }
        return scriptingFallbackView;
      };

      // --- webNavigation corrective layer -------------------------------
      // Measured on macOS 27 (probe beacons webnav-getframe-*): WebKit
      // implements getFrame/getAllFrames and the five core events natively,
      // but answers a missing tab or frame with a lastError rejection where
      // Chrome resolves null/[] — Lilo's shipped patch layer documents the
      // same mismatch. Bitwarden wraps these calls in bare promises, so a
      // rejection shape it never expects poisons overlay frame resolution.
      // The layer also synthesizes onCommitted's transitionType — WebKit
      // omits it and Bitwarden filters reloads on it — and filters
      // extension-page navigations out of the events Chrome never reports
      // them on, both Lilo's measured shapes. What cannot be honestly
      // synthesized stays absent: 'reload' never appears because neither
      // WebKit nor the shim can tell a reload apart from a fresh load.
      const extensionPageScheme = /^(chrome|webkit)-extension:/i;

      function webNavTransformCommitted(details) {
        if (!details || typeof details !== 'object') return details;
        if (details.transitionType !== undefined) return details;
        const synthetic = { transitionType: details.frameId === 0 ? 'link' : 'auto_subframe', transitionQualifiers: [] };
        for (const key in details) synthetic[key] = details[key];
        return synthetic;
      }

      function webNavWrapCommitted(listener) {
        return function (details) {
          listener(webNavTransformCommitted(details));
        };
      }

      function webNavDropExtensionPages(listener) {
        return function (details) {
          if (details && details.url && extensionPageScheme.test(String(details.url))) return;
          listener(details);
        };
      }

      // One wrapper per extension listener, registered on the native event,
      // so removeListener/hasListener keep Chrome's identity semantics while
      // the details fly through the transform. Extra addListener arguments
      // (Chrome's URL filters) pass through to the native registration.
      function wrapWebNavEvent(nativeEvent, wrapListener) {
        if (!nativeEvent || typeof nativeEvent.addListener !== 'function') return nativeEvent;
        const wrappers = new Map();
        return {
          addListener: function (listener) {
            if (typeof listener !== 'function' || wrappers.has(listener)) return;
            const wrapped = wrapListener ? wrapListener(listener) : listener;
            wrappers.set(listener, wrapped);
            const args = [wrapped];
            for (let i = 1; i < arguments.length; i++) args.push(arguments[i]);
            return nativeEvent.addListener.apply(nativeEvent, args);
          },
          removeListener: function (listener) {
            const wrapped = wrappers.get(listener);
            if (!wrapped) return;
            wrappers.delete(listener);
            return nativeEvent.removeListener.call(nativeEvent, wrapped);
          },
          hasListener: function (listener) {
            return wrappers.has(listener);
          },
          hasListeners: function () {
            return wrappers.size > 0;
          },
        };
      }

      function nullishFrameError(message) {
        return typeof message === 'string' &&
          (message.endsWith('Frame not found.') || message.endsWith('Main frame not found.') || message.endsWith('Tab not found.'));
      }

      // WebKit invokes the callback with undefined plus lastError where
      // Chrome resolves null; the wrapper converts the not-found shapes and
      // leaves genuine failures untouched. The promise path maps the same
      // way for callback-free callers.
      function wrapGetFrame(nativeGetFrame, namespace) {
        return function (details, callback) {
          if (typeof callback !== 'function') {
            try {
              return Promise.resolve(nativeGetFrame.call(namespace, details)).then(function (frame) {
                if (frame && typeof frame === 'object' && frame.frameId === undefined && details && typeof details.frameId === 'number') {
                  const copy = { frameId: details.frameId };
                  for (const key in frame) copy[key] = frame[key];
                  return copy;
                }
                return frame === undefined ? null : frame;
              });
            } catch (error) {
              return Promise.reject(error);
            }
          }
          return nativeGetFrame.call(namespace, details, function (frame) {
            const lastError = nativeChrome.runtime && nativeChrome.runtime.lastError;
            if (frame === undefined && nullishFrameError(lastError && (lastError.message || String(lastError)))) {
              callback(null);
              return;
            }
            if (frame && typeof frame === 'object' && frame.frameId === undefined && details && typeof details.frameId === 'number') {
              const copy = { frameId: details.frameId };
              for (const key in frame) copy[key] = frame[key];
              callback(copy);
              return;
            }
            callback(frame);
          });
        };
      }

      function wrapGetAllFrames(nativeGetAllFrames, namespace) {
        return function (details, callback) {
          if (typeof callback !== 'function') {
            try {
              return Promise.resolve(nativeGetAllFrames.call(namespace, details)).then(function (frames) {
                return frames === undefined ? null : frames;
              });
            } catch (error) {
              return Promise.reject(error);
            }
          }
          return nativeGetAllFrames.call(namespace, details, function (frames) {
            const lastError = nativeChrome.runtime && nativeChrome.runtime.lastError;
            if (frames === undefined && nullishFrameError(lastError && (lastError.message || String(lastError)))) {
              // Chrome answers a live tab with no frames as []; a discarded
              // tab's main frame shape needs the tab's url, which the shim
              // cannot see honestly — null is the conservative answer.
              callback(null);
              return;
            }
            callback(frames);
          });
        };
      }

      let webNavigationFallbackView = null;
      const webNavigationViewOf = function (nativeWebNavigation) {
        if (!nativeWebNavigation || typeof nativeWebNavigation !== 'object') return nativeWebNavigation;
        if (webNavigationFallbackView) return webNavigationFallbackView;
        const overrides = {};
        if (typeof nativeWebNavigation.getFrame === 'function') {
          overrides.getFrame = { value: wrapGetFrame(nativeWebNavigation.getFrame, nativeWebNavigation), configurable: true, writable: true, enumerable: true };
        }
        if (typeof nativeWebNavigation.getAllFrames === 'function') {
          overrides.getAllFrames = { value: wrapGetAllFrames(nativeWebNavigation.getAllFrames, nativeWebNavigation), configurable: true, writable: true, enumerable: true };
        }
        if (nativeWebNavigation.onCommitted) {
          overrides.onCommitted = { value: wrapWebNavEvent(nativeWebNavigation.onCommitted, webNavWrapCommitted), configurable: true, writable: true, enumerable: true };
        }
        ['onBeforeNavigate', 'onDOMContentLoaded', 'onCompleted', 'onErrorOccurred'].forEach(function (eventName) {
          if (!nativeWebNavigation[eventName]) return;
          overrides[eventName] = {
            value: wrapWebNavEvent(nativeWebNavigation[eventName], webNavDropExtensionPages),
            configurable: true, writable: true, enumerable: true,
          };
        });
        webNavigationFallbackView = Object.create(nativeWebNavigation, overrides);
        return webNavigationFallbackView;
      };

      const chromeProxy = new Proxy(nativeChrome, {
        // Feature detection with `in` must agree with the get trap below:
        // `"notifications" in chrome` never triggers a proxy's get, so
        // without this trap Bitwarden's detection reads the native object,
        // finds nothing, and instantiates its unsupported-browser fallback
        // service — measured in the M9 round-1 census as the context error
        // "Notification clicked is not supported". Membership answers what
        // the extension will actually receive on access.
        has: function (target, prop) {
          if (browserChannelContext && (prop === 'offscreen' || prop === 'notifications' || prop === 'idle')) {
            const nativeValue = Reflect.get(target, prop, target);
            if (nativeValue === undefined || nativeValue === null) return true;
          }
          return Reflect.has(target, prop);
        },
        get: function (target, prop) {
          if (prop === 'runtime') return runtimeView;
          if (prop === '__mybroChromeProxy') return true;
          const nativeValue = Reflect.get(target, prop, target);
          // Native wins where it exists, matching the rule every augmentation
          // in this file follows; the shim's offscreen fills a total absence.
          if (browserChannelContext && prop === 'offscreen' && (nativeValue === undefined || nativeValue === null)) {
            return offscreenNamespace;
          }
          if (browserChannelContext && prop === 'notifications' && (nativeValue === undefined || nativeValue === null)) {
            return notificationsNamespace;
          }
          if (browserChannelContext && prop === 'idle' && (nativeValue === undefined || nativeValue === null)) {
            return idleNamespace;
          }
          if (prop === 'scripting') {
            return scriptingViewOf(nativeValue);
          }
          if (prop === 'webNavigation') {
            return webNavigationViewOf(nativeValue);
          }
          return nativeValue;
        },
      });
      try { globalThis.chrome = chromeProxy; } catch (_) { /* verified below */ }
      if (globalThis.chrome !== chromeProxy) {
        try {
          Object.defineProperty(globalThis, 'chrome', { value: chromeProxy, configurable: true, writable: true });
        } catch (_) { /* verified below */ }
      }

      // WebKit installs the SAME namespace root at both `browser` and
      // `chrome` (WebExtensionControllerProxy assigns one object to both
      // names), while real extensions — Bitwarden included — feature-detect
      // `browser` first. The browser root must nevertheless never be
      // wrapped: WebKit discovers a context's event listeners by walking
      // the global `browser` — else `chrome` — and skips the context for
      // ALL native event delivery when neither is its own namespace object
      // (Lilo's WEBKIT-GAPS 2; probe-confirmed on this WebKit by the
      // chrome-fixed6 control run, where a registered native onConnect
      // listener never fired while both globals were proxied). The shim
      // therefore interposes on the shared prototype instead: the methods
      // and event registration entry points resolve to the shim through
      // the unmodified native object graph, which is exactly what Lilo
      // ships. This does not create `browser` where WebKit never had one.
      const nativeBrowser = globalThis.browser;
      const homeOf = function (obj) {
        const proto = Object.getPrototypeOf(obj);
        return proto && proto !== Object.prototype ? proto : obj;
      };
      const interposeNativeEvent = function (nativeEvent, shimmedEvent) {
        if (!nativeEvent || typeof nativeEvent !== 'object' || !shimmedEvent) return;
        const home = homeOf(nativeEvent);
        keptNativeObjects.add(nativeEvent);
        keptNativeObjects.add(home);
        let routes = null;
        try { routes = home.__mybroEventRoutes; } catch (_) { return; }
        if (!routes) {
          routes = [];
          const originalAdd = home.addListener;
          const originalRemove = home.removeListener;
          const originalHas = home.hasListener;
          if (typeof originalAdd !== 'function') return;
          try { Object.defineProperty(home, '__mybroEventRoutes', { value: routes, configurable: true }); } catch (_) { return; }
          const findRoute = function (self) {
            for (let i = 0; i < routes.length; i++) {
              if (routes[i].event === self) return routes[i].shimmed;
            }
            return null;
          };
          const patchedAdd = function (listener) {
            const shimmed = findRoute(this);
            if (shimmed) return shimmed.addListener(listener);
            return originalAdd.apply(this, arguments);
          };
          patchedAdd.__mybroInterposed = true;
          patchedAdd.__mybroUnwrapped = originalAdd;
          const patchedRemove = function (listener) {
            const shimmed = findRoute(this);
            if (shimmed) return shimmed.removeListener(listener);
            return originalRemove.apply(this, arguments);
          };
          patchedRemove.__mybroInterposed = true;
          patchedRemove.__mybroUnwrapped = originalRemove;
          const patchedHas = function (listener) {
            const shimmed = findRoute(this);
            if (shimmed) return shimmed.hasListener(listener);
            return originalHas.apply(this, arguments);
          };
          patchedHas.__mybroInterposed = true;
          patchedHas.__mybroUnwrapped = originalHas;
          try {
            Object.defineProperty(home, 'addListener', { value: patchedAdd, configurable: true, writable: true });
            Object.defineProperty(home, 'removeListener', { value: patchedRemove, configurable: true, writable: true });
            Object.defineProperty(home, 'hasListener', { value: patchedHas, configurable: true, writable: true });
          } catch (_) { /* verification below reports the unresolved shape */ }
        }
        for (let i = 0; i < routes.length; i++) {
          if (routes[i].event === nativeEvent) {
            routes[i].shimmed = shimmedEvent;
            return;
          }
        }
        routes.push({ event: nativeEvent, shimmed: shimmedEvent });
      };

      let interpositionOk = true;
      try {
        const runtimeHome = homeOf(nativeChrome.runtime);
        keptNativeObjects.add(nativeChrome.runtime);
        keptNativeObjects.add(runtimeHome);
        if (typeof runtimeHome.connect === 'function' && !runtimeHome.connect.__mybroShimPort) {
          Object.defineProperty(runtimeHome, 'connect', { value: implementation, configurable: true, writable: true });
        }
        if (!sendMessageImplementation.__mybroShimSendMessage) {
          sendMessageImplementation.__mybroShimSendMessage = true;
        }
        if (typeof runtimeHome.sendMessage === 'function' && !runtimeHome.sendMessage.__mybroShimSendMessage) {
          Object.defineProperty(runtimeHome, 'sendMessage', { value: sendMessageImplementation, configurable: true, writable: true });
        }
        interposeNativeEvent(nativeChrome.runtime.onConnect, onConnectEvent);
        interposeNativeEvent(nativeChrome.runtime.onMessage, onMessageEvent);
        // Verification: a silent no-op defineProperty (gap 3's shape on the
        // own-fixed members) leaves the native method in place, which the
        // readback below surfaces instead of trusting.
        if (nativeChrome.runtime.connect !== implementation) interpositionOk = false;
        if (nativeChrome.runtime.sendMessage !== sendMessageImplementation) interpositionOk = false;
        const onConnectAdd = nativeChrome.runtime.onConnect && nativeChrome.runtime.onConnect.addListener;
        if (!onConnectAdd || !onConnectAdd.__mybroInterposed) interpositionOk = false;
      } catch (_) {
        interpositionOk = false;
      }
      api.browserInstall = !nativeBrowser ? 'browser-absent' :
        (interpositionOk ? 'browser-native-shimmed' : 'browser-native-interposition-failed');
      api.localPortsInstall = globalThis.chrome === chromeProxy ? 'chrome-proxy' : 'proxy-install-failed';
      return globalThis.chrome === chromeProxy;
    }

    // onConnect listener bookkeeping reports to the broker so it knows
    // where ports can land; the report rides every change, replacing.
    const baseAddListener = onConnectEvent.addListener;
    const baseRemoveListener = onConnectEvent.removeListener;
    onConnectEvent.addListener = function (fn) {
      baseAddListener(fn);
      reportListeners();
    };
    onConnectEvent.removeListener = function (fn) {
      baseRemoveListener(fn);
      reportListeners();
    };

    // A worker started FOR a connect must dispatch it as Chrome does: after
    // the worker's own scripts evaluate, because the listeners only exist
    // then. The broker's flush can arrive during shim eval — before the
    // vendor worker even started — so in a worker these events buffer until
    // the wrapper reports vendor eval completion (__mybroWorkerReady). Pages
    // dispatch immediately: their listeners exist before any connect can
    // target them.
    // Broker-pushed events: a new incoming port, a message on one of this
    // context's port ends, a far-end teardown.
    api.addEventListener('runtime', 'onConnect', function (info) {
      if (!info || typeof info.portId !== 'string') return;
      enqueueOrRun(function () {
        const port = createPort(typeof info.name === 'string' ? info.name : '', info.portId, info.sender || undefined);
        portsById.set(info.portId, port);
        fireOnConnect(port);
      });
    });
    api.addEventListener('runtime', 'portMessage', function (info) {
      if (!info || typeof info.portId !== 'string') return;
      enqueueOrRun(function () {
        const port = portsById.get(info.portId);
        if (!port || port._dead) return;
        port.onMessage._fire([info.message, port], port);
      });
    });
    api.addEventListener('runtime', 'portDisconnect', function (info) {
      if (!info || typeof info.portId !== 'string') return;
      enqueueOrRun(function () {
        const port = portsById.get(info.portId);
        if (!port) return;
        fireDisconnect(port, null);
      });
    });

    if (!installLocalPorts()) {
      let portAttempts = 0;
      const retryPorts = function () {
        portAttempts += 1;
        if (installLocalPorts()) {
          api.localPortsInstall += ':after-' + portAttempts + '-retries';
          return;
        }
        if (portAttempts < 24) setTimeout(retryPorts, 25 * portAttempts);
        else api.localPortsInstall = 'gave-up:' + api.localPortsInstall;
      };
      setTimeout(retryPorts, 0);
    }
  }
})();
