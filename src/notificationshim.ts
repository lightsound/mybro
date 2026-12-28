// window.Notification for WKWebView pages: a document-start replacement whose
// requests cross the same window.nsh.postMessage bridge as the other shims.
// The native component answers through window.__mybroNotifDispatch. WebKit's
// own Notification object is replaced rather than wrapped: on this runtime it
// constructs objects that immediately fire error and requestPermission always
// resolves denied because WKWebView has no notification permission delegate.
// The installer body must stay self-contained because the injected source is
// its compiled .toString().
import { serializedInstallerSource, type BridgeWindow, type PageObject } from "./injectedscript";

type NotificationPermission = "default" | "granted" | "denied";

// What the installer touches of the page's window. Every field may be
// missing or replaced: the page owns the object.
export type NotificationWindow = BridgeWindow & {
  __mybroNotif?: boolean;
  isSecureContext?: boolean;
  // a page can remove or replace it: newEvent below survives both
  Event?: new (type: string) => NotificationEvent;
};

export type NotificationEvent = { type?: unknown };

type NotificationInstance = {
  title: string;
  body: string;
  icon: string;
  tag: string;
  silent: boolean;
  onclick: unknown;
  onshow: unknown;
  onclose: unknown;
  onerror: unknown;
  __mybroNotifId?: number;
  __mybroNotifListeners?: Record<string, unknown[]>;
  [handler: string]: unknown;
};

type NotificationState = {
  id: number;
  instance: NotificationInstance;
  active: boolean;
  closed: boolean;
};

type PermissionRequest = {
  callback: unknown;
  resolve: (permission: NotificationPermission) => void;
};

// one answer from the app, already validated, on its way to what it is for
type Dispatch = (id: number, payload: PageObject, kind: string) => void;

type NotificationConstructor = {
  (this: NotificationInstance, title: unknown, options?: PageObject): void;
  prototype: {
    addEventListener(this: NotificationInstance, type: string, listener: unknown): void;
    removeEventListener(this: NotificationInstance, type: string, listener: unknown): void;
    dispatchEvent(this: NotificationInstance, event: NotificationEvent | null | undefined): boolean;
    close(this: NotificationInstance): void;
  };
  permission: NotificationPermission;
  requestPermission(callback?: unknown): Promise<NotificationPermission>;
};

export function installNotificationBridge(win: NotificationWindow): void {
  if (win.__mybroNotif) return;
  win.__mybroNotif = true;
  var install = function() {
    var permission: NotificationPermission = win.isSecureContext === false ? "denied" : "default";
    var permissionRequests: Record<number, PermissionRequest> = Object.create(null);
    var instances: Record<number, NotificationState> = Object.create(null);
    var nextId = 1;
    var post = function(m: PageObject) {
      try { win.nsh!.postMessage!(JSON.stringify(m)); } catch (e) {}
    };
    var validPermission = function(value: unknown): value is NotificationPermission {
      return value === "default" || value === "granted" || value === "denied";
    };
    var validId = function(id: unknown): id is number {
      if (typeof id !== "number") return false;
      return isFinite(id);
    };
    var objectValue = function(value: unknown): PageObject | null {
      if (!value) return null;
      if (typeof value !== "object") return null;
      return value as PageObject;
    };
    var call = function(fn: unknown, thisValue: unknown, value: unknown) {
      if (typeof fn !== "function") return;
      try { fn.call(thisValue, value); } catch (e) {}
    };
    var defineValue = function(object: PageObject, name: string, value: unknown, enumerable: boolean) {
      try {
        Object.defineProperty(object, name, {
          value: value,
          writable: name !== "__mybroNotifDispatch",
          enumerable: enumerable,
          configurable: name !== "__mybroNotifDispatch",
        });
      } catch (e) {
        object[name] = value;
      }
    };
    var listenersOf = function(instance: NotificationInstance): Record<string, unknown[]> {
      if (!instance.__mybroNotifListeners) {
        try {
          Object.defineProperty(instance, "__mybroNotifListeners", {
            value: Object.create(null),
            writable: false,
            enumerable: false,
            configurable: false,
          });
        } catch (e) {
          instance.__mybroNotifListeners = Object.create(null);
        }
      }
      return instance.__mybroNotifListeners!;
    };
    var newEvent = function(type: string) {
      try { return new win.Event!(type); } catch (e) { return null; }
    };
    var usableEvent = function(event: NotificationEvent | null, type: string): event is NotificationEvent {
      if (!event) return false;
      return event.type === type;
    };
    var defineEventField = function(event: NotificationEvent, name: string, value: unknown) {
      try {
        Object.defineProperty(event, name, { value: value, configurable: true });
      } catch (e) {}
    };
    var eventFor = function(instance: NotificationInstance, type: string) {
      var event = newEvent(type);
      if (!usableEvent(event, type)) event = { type: type };
      defineEventField(event, "target", instance);
      return event;
    };
    var eventWithMessage = function(instance: NotificationInstance, type: string, message: unknown) {
      var event = eventFor(instance, type);
      if (typeof message === "string") defineEventField(event, "message", message);
      return event;
    };
    var notify = function(instance: NotificationInstance, type: string, message?: unknown) {
      var event = eventWithMessage(instance, type, message);
      var listeners = listenersOf(instance)[type];
      if (listeners) {
        listeners = listeners.slice();
        for (var index = 0; index < listeners.length; index += 1) call(listeners[index], instance, event);
      }
      call(instance["on" + type], instance, event);
    };
    var stateFor = function(id: unknown) {
      if (!validId(id)) return null;
      return instances[id] || null;
    };
    var finish = function(state: NotificationState, type: string, message?: unknown) {
      state.active = false;
      state.closed = true;
      delete instances[state.id];
      notify(state.instance, type, message);
    };
    var notificationKinds: Record<string, boolean> = Object.create(null);
    notificationKinds.permission = true;
    notificationKinds.show = true;
    notificationKinds.error = true;
    notificationKinds.close = true;
    var validKind = function(payload: unknown): string {
      var object = objectValue(payload);
      if (!object) return "";
      var kind = object.kind as string;
      if (notificationKinds[kind] === true) return kind;
      return "";
    };
    var dispatchPermission = function(id: number, payload: PageObject) {
      var entry = permissionRequests[id];
      if (!entry || !validPermission(payload.permission)) return;
      delete permissionRequests[id];
      permission = payload.permission;
      call(entry.callback, win, permission);
      entry.resolve(permission);
    };
    var errorMessage = function(payload: PageObject) {
      if (payload && typeof payload.message === "string") return payload.message;
      return "The notification could not be shown";
    };
    var instanceHandlers: Record<string, (state: NotificationState, payload: PageObject) => void> = Object.create(null);
    instanceHandlers.show = function(state) {
      notify(state.instance, "show");
    };
    instanceHandlers.close = function(state) {
      finish(state, "close");
    };
    instanceHandlers.error = function(state, payload) {
      finish(state, "error", errorMessage(payload));
    };
    var dispatchInstance: Dispatch = function(id, payload, kind) {
      var state = stateFor(id);
      if (!state) return;
      var handler = instanceHandlers[kind];
      if (!handler) return;
      handler(state, payload);
    };
    var dispatchKnown: Dispatch = function(id, payload, kind) {
      if (kind === "permission") {
        dispatchPermission(id, payload);
        return;
      }
      dispatchInstance(id, payload, kind);
    };
    var dispatch = function(id: unknown, payload: unknown) {
      if (!validId(id)) return;
      var kind = validKind(payload);
      if (!kind) return;
      dispatchKnown(id, payload as PageObject, kind);
    };
    var textOption = function(options: PageObject | undefined, name: string) {
      if (!options || options[name] === undefined) return "";
      return String(options[name]);
    };
    var defineInstanceId = function(instance: NotificationInstance, id: number) {
      try {
        Object.defineProperty(instance, "__mybroNotifId", {
          value: id,
          writable: false,
          enumerable: false,
          configurable: false,
        });
      } catch (e) {
        instance.__mybroNotifId = id;
      }
    };
    var writeInstanceFields = function(instance: NotificationInstance, title: unknown, options: PageObject | undefined, id: number) {
      instance.title = String(title);
      instance.body = textOption(options, "body");
      instance.icon = textOption(options, "icon");
      instance.tag = textOption(options, "tag");
      instance.silent = !!(options && options.silent);
      instance.onclick = null;
      instance.onshow = null;
      instance.onclose = null;
      instance.onerror = null;
      defineInstanceId(instance, id);
    };
    var postShow = function(instance: NotificationInstance, id: number) {
      instances[id] = { id: id, instance: instance, active: true, closed: false };
      // v1 deliberately drops icon: the host notification API has no image
      // field here, and fetching page-selected images would be a separate trust decision.
      post({
        type: "mybro:notification:show",
        id: id,
        title: instance.title,
        body: instance.body,
        tag: instance.tag,
        silent: instance.silent,
      });
    };
    var assertConstruction = function(instance: NotificationInstance, argc: number) {
      if (!(instance instanceof MyBroNotification)) throw new TypeError("Notification constructor requires new");
      if (argc < 1) throw new TypeError("Notification requires a title");
    };
    var MyBroNotification = function(this: NotificationInstance, title: unknown, options?: PageObject) {
      assertConstruction(this, arguments.length);
      var id = nextId++;
      writeInstanceFields(this, title, options, id);
      if (permission !== "granted") return;
      postShow(this, id);
    } as NotificationConstructor;
    var validListenerInput = function(type: unknown, listener: unknown) {
      if (typeof type !== "string") return false;
      return typeof listener === "function";
    };
    var listenerList = function(instance: NotificationInstance, type: string) {
      var listeners = listenersOf(instance);
      if (!listeners[type]) listeners[type] = [];
      return listeners[type];
    };
    MyBroNotification.prototype.addEventListener = function(type, listener) {
      if (!validListenerInput(type, listener)) return;
      var list = listenerList(this, type);
      if (list.indexOf(listener) < 0) list.push(listener);
    };
    var listenerIndex = function(instance: NotificationInstance, type: string, listener: unknown) {
      var list = listenersOf(instance)[type];
      if (!list) return -1;
      return list.indexOf(listener);
    };
    MyBroNotification.prototype.removeEventListener = function(type, listener) {
      if (typeof type !== "string") return;
      var index = listenerIndex(this, type, listener);
      if (index >= 0) listenersOf(this)[type].splice(index, 1);
    };
    MyBroNotification.prototype.dispatchEvent = function(event) {
      if (!event || typeof event.type !== "string") return false;
      notify(this, event.type);
      return true;
    };
    var closeStateFor = function(instance: NotificationInstance) {
      var state = stateFor(instance.__mybroNotifId);
      if (!state) return null;
      if (state.closed) return null;
      return state;
    };
    MyBroNotification.prototype.close = function() {
      var state = closeStateFor(this);
      if (!state) return;
      state.closed = true;
      if (state.active) post({ type: "mybro:notification:close", id: state.id });
    };
    try {
      Object.defineProperty(MyBroNotification, "permission", {
        get: function() { return permission; },
        enumerable: true,
        configurable: false,
      });
    } catch (e) {
      MyBroNotification.permission = permission;
    }
    var validCallback = function(callback: unknown) {
      if (callback === undefined) return true;
      return typeof callback === "function";
    };
    var immediatePermission = function(callback: unknown) {
      var immediate = Promise.resolve(permission);
      if (callback) immediate.then(function(value) { call(callback, win, value); });
      return immediate;
    };
    var pendingPermission = function(callback: unknown) {
      var id = nextId++;
      var resolvePromise = null as PermissionRequest["resolve"] | null;
      var promise = new Promise<NotificationPermission>(function(resolve) { resolvePromise = resolve; });
      permissionRequests[id] = { callback: callback, resolve: resolvePromise! };
      post({ type: "mybro:notification:permission", id: id });
      return promise;
    };
    MyBroNotification.requestPermission = function(callback) {
      if (!validCallback(callback)) throw new TypeError("callback must be a function");
      if (permission !== "default") return immediatePermission(callback);
      return pendingPermission(callback);
    };
    defineValue(win, "__mybroNotifDispatch", dispatch, false);
    defineValue(win, "Notification", MyBroNotification, false);
  };
  var tries = 0;
  var bridgeReady = function() {
    return !!(win.nsh && win.nsh.postMessage);
  };
  var retry = function() {
    tries += 1;
    if (tries >= 100) return;
    if (win.setTimeout) win.setTimeout(boot, 50);
  };
  var boot = function() {
    if (bridgeReady()) {
      install();
      return;
    }
    retry();
  };
  boot();
}

export const NOTIFICATION_SCRIPT = `(${serializedInstallerSource(installNotificationBridge)})(window);`;
