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
      reconnect.onmessage = function () {
        try {
          // The browser nudges only after delivery is already in doubt. In the
          // idle-close shape port is null; in the zombie shape it still exists
          // even though the process stopped answering it, so the revive signal
          // must replace that channel rather than accepting it as proof of life.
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

  // --- 5. runtime.connect / onConnect local ports ------------------------
  // WebKit's native ports measurably violate Chrome semantics (the probe
  // reproduces gap 43's duplicate delivery; Lilo measured drops, spurious
  // disconnects and cross-process id collisions on top), so between
  // extension pages and the worker the shim owns the port layer and the
  // browser's broker relays it — exactly the division Lilo ships. Content
  // scripts keep WebKit's native ports: no magic channel exists there, and
  // Bitwarden's content scripts never open ports. The replacement is
  // deliberate rather than absence-gated: the native implementation is the
  // thing being fixed.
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

  const isExtensionScheme = (function () {
    try {
      return /^(chrome|webkit)-extension:$/.test(String(typeof location !== 'undefined' ? location.protocol : ''));
    } catch (_) {
      return false;
    }
  })();
  const localPortContext = isWorker || isExtensionScheme;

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

    // The worker event buffer: broker-pushed events can arrive mid-eval —
    // the handshake completes and flushes while the vendor file is still
    // running — and a listener that does not exist yet is a dropped event.
    // Everything fanout-shaped therefore funnels through enqueueOrRun,
    // which holds events until the worker wrapper marks eval done (or the
    // first listener registration, whichever is earlier); pages never
    // buffer because their listeners register before any push can arrive.
    const eventBuffer = [];
    let eventsOpen = !isWorker;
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
      }
      portsById.delete(port._portId);
      port._dead = true;
      if (lastErrorMessage) port._lastErrorMessage = lastErrorMessage;
      port.onDisconnect._fire([port], port);
    }

    function createPort(name, portId, sender) {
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
          // Fire-and-forget with the channel's FIFO carrying the ordering;
          // a rejected call means the broker or channel is gone, which is
          // indistinguishable from the far end closing — the disconnect
          // event that follows is the honest signal, so nothing else fires.
          api.call('runtime', 'portMessage', { portId: portId, message: message }).catch(function () {});
        },
        disconnect: function () {
          if (port._dead) return;
          port._dead = true;
          portsById.delete(portId);
          api.call('runtime', 'portDisconnect', { portId: portId }).catch(function () {});
          // Chrome: a port's own disconnect() never fires its onDisconnect.
        },
      };
      return port;
    }

    function reportListeners() {
      const events = [];
      if (onConnectEvent._listeners.size > 0) events.push('runtime.onConnect');
      if (notificationsOnClicked._listeners.size > 0) events.push('notifications.onClicked');
      if (idleOnStateChanged._listeners.size > 0) events.push('idle.onStateChanged');
      api.call('runtime', 'reportListeners', {
        events: events,
        // An early worker report is boot evidence, not authoritative absence:
        // the vendor file may not have reached its listener registrations yet.
        // The broker treats only a settled report as a negative answer. The
        // first onConnect registration is itself settlement for the connect
        // path; worker eval completion covers workers with no such listener.
        bootComplete: !isWorker || eventsOpen || onConnectEvent._listeners.size > 0,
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
      const implementation = function (connectInfo) {
        const name = connectInfo && typeof connectInfo.name === 'string' ? connectInfo.name : '';
        const portId = 'lp-' + tag + '-' + (nextPort += 1);
        const port = createPort(name, portId, undefined);
        portsById.set(portId, port);
        api.call('runtime', 'connect', {
          portId: portId,
          name: name,
          senderUrl: documentUrl(),
        }).then(function (result) {
          if (result && result.failed) {
            fireDisconnect(port, result.failed);
          }
        }).catch(function () {
          fireDisconnect(port, 'the mybro channel is unavailable');
        });
        return port;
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
      api.nativeRuntime = nativeChrome.runtime;
      // WebKit's native methods need their namespace as `this` — measured:
      // connectNative read through the bare chain returns undefined instead
      // of a port. The view therefore owns every inherited method bound to
      // the native runtime (Lilo's view does the same); non-functions get
      // live getter/setter forwarding so identity and later native state
      // changes stay visible. connect/onConnect/marker are installed after
      // and win over the forwarded members.
      const runtimeView = (function buildView(namespace) {
        const skip = { constructor: 1, connect: 1, onConnect: 1, __mybroShimRuntime: 1 };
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
          if (prop === 'offscreen' || prop === 'notifications' || prop === 'idle') {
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
          if (prop === 'offscreen' && (nativeValue === undefined || nativeValue === null)) {
            return offscreenNamespace;
          }
          if (prop === 'notifications' && (nativeValue === undefined || nativeValue === null)) {
            return notificationsNamespace;
          }
          if (prop === 'idle' && (nativeValue === undefined || nativeValue === null)) {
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
      dispatchBufferedEvents();
    };
    onConnectEvent.removeListener = function (fn) {
      baseRemoveListener(fn);
      reportListeners();
    };

    // A worker started FOR a connect must dispatch it as Chrome does: after
    // the worker's own scripts evaluate, because the listeners only exist
    // then. The broker's flush can arrive during shim eval — before the
    // vendor worker even started — so in a worker these events buffer until
    // the wrapper reports vendor eval completion (__mybroWorkerReady) or the
    // first onConnect listener registers, whichever comes first. Pages
    // dispatch immediately: their listeners exist before any connect can
    // target them, and a module worker without the wrapper still flushes at
    // its first listener.
    // Broker-pushed events: a new incoming port, a message on one of this
    // context's port ends, a far-end teardown.
    api.addEventListener('runtime', 'onConnect', function (info) {
      if (!info || typeof info.portId !== 'string') return;
      enqueueOrRun(function () {
        const port = createPort(typeof info.name === 'string' ? info.name : '', info.portId, info.sender || undefined);
        portsById.set(info.portId, port);
        onConnectEvent._fire([port], null);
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
