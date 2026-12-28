// navigator.geolocation for WKWebView pages: a document-start shim whose
// requests cross the same window.nsh.postMessage bridge as the navigation
// messages. Native CoreLocation answers through window.__mybroGeoDispatch.
// The installer body must stay self-contained because the injected source is
// its compiled .toString().
import { serializedInstallerSource, type BridgeWindow, type PageObject } from "./injectedscript";

export type GeolocationWindow = BridgeWindow & {
  __mybroGeo?: boolean;
  navigator?: PageObject;
};

// One getCurrentPosition or watchPosition call waiting for its answer.
type GeolocationRequest = {
  success: unknown;
  error: unknown;
  watch: boolean;
};

type CleanPositionOptions = {
  enableHighAccuracy?: boolean;
  timeout?: number;
  maximumAge?: number;
};

// What the native side sends to __mybroGeoDispatch: a position, or an error
// that ends the request unless it says otherwise.
type GeolocationPayload = {
  position?: unknown;
  error?: PageObject | null;
  fatal?: unknown;
};

export function installGeolocationBridge(win: GeolocationWindow): void {
  if (win.__mybroGeo) return;
  win.__mybroGeo = true;
  var install = function() {
    if (!win.navigator || win.navigator.geolocation) return;
    var callbacks: Record<number, GeolocationRequest> = Object.create(null);
    var nextId = 1;
    var finiteNumber = function(value: unknown): value is number {
      return typeof value === "number" && isFinite(value);
    };
    var objectValue = function(value: unknown): PageObject | null {
      if (!value) return null;
      if (typeof value !== "object") return null;
      return value as PageObject;
    };
    var post = function(m: PageObject) {
      try { win.nsh!.postMessage!(JSON.stringify(m)); } catch (e) {}
    };
    var infiniteMilliseconds = function(maximumAge: boolean) {
      if (maximumAge) return 3600000;
      return undefined;
    };
    var milliseconds = function(value: unknown, maximumAge: boolean) {
      var n = Number(value);
      if (n === Infinity) return infiniteMilliseconds(maximumAge);
      if (!isFinite(n)) return undefined;
      return Math.max(0, n);
    };
    var copyMilliseconds = function(out: CleanPositionOptions, options: PageObject, key: "timeout" | "maximumAge", maximumAge: boolean) {
      if (options[key] === undefined) return;
      var value = milliseconds(options[key], maximumAge);
      if (value !== undefined) out[key] = value;
    };
    var cleanOptions = function(options: unknown) {
      var out: CleanPositionOptions = {};
      var source = objectValue(options);
      if (!source) return out;
      if (source.enableHighAccuracy !== undefined) out.enableHighAccuracy = !!source.enableHighAccuracy;
      copyMilliseconds(out, source, "timeout", false);
      copyMilliseconds(out, source, "maximumAge", true);
      return out;
    };
    var positionError = function(code: number, message: string) {
      return { code: code, message: message };
    };
    var call = function(fn: unknown, value: unknown) {
      if (typeof fn !== "function") return;
      try { fn(value); } catch (e) {}
    };
    var validNumberOrNull = function(value: unknown) {
      if (value === null) return true;
      return finiteNumber(value);
    };
    var allValues = function(object: PageObject, keys: string[], valid: (value: unknown) => boolean) {
      for (var index = 0; index < keys.length; index += 1) {
        if (!valid(object[keys[index]])) return false;
      }
      return true;
    };
    var allFinite = function(object: PageObject, keys: string[]) {
      return allValues(object, keys, finiteNumber);
    };
    var allNullable = function(object: PageObject, keys: string[]) {
      return allValues(object, keys, validNumberOrNull);
    };
    var validCoords = function(coords: PageObject) {
      return allFinite(coords, ["latitude", "longitude", "accuracy"]) &&
        allNullable(coords, ["altitude", "altitudeAccuracy", "heading", "speed"]);
    };
    var validPositionFields = function(position: PageObject, coords: PageObject) {
      return validCoords(coords) && finiteNumber(position.timestamp);
    };
    var validPosition = function(position: unknown) {
      if (!objectValue(position)) return false;
      var coords = objectValue((position as PageObject).coords);
      if (!coords) return false;
      return validPositionFields(position as PageObject, coords);
    };
    var positionOf = function(payload: GeolocationPayload | null | undefined) {
      if (!payload) return null;
      if (!validPosition(payload.position)) return null;
      return payload.position;
    };
    var validErrorCode = function(code: unknown): code is 1 | 2 | 3 {
      return code === 1 || code === 2 || code === 3;
    };
    var errorCode = function(error: PageObject | null | undefined) {
      if (error && validErrorCode(error.code)) return error.code;
      return 2;
    };
    var stringValue = function(value: unknown) {
      if (typeof value !== "string") return "";
      return value;
    };
    var errorMessageText = function(error: PageObject | null | undefined) {
      if (!error) return "";
      return stringValue(error.message);
    };
    var errorMessage = function(error: PageObject | null | undefined) {
      var message = errorMessageText(error);
      if (!message) return "The location could not be determined";
      return message;
    };
    var normalizedError = function(error: PageObject | null | undefined) {
      return positionError(errorCode(error), errorMessage(error));
    };
    var forget = function(id: number, entry: GeolocationRequest, fatal: boolean) {
      if (!entry.watch || fatal) delete callbacks[id];
    };
    var deliverPosition = function(id: number, entry: GeolocationRequest, position: unknown) {
      if (!entry.watch) delete callbacks[id];
      call(entry.success, position);
    };
    var deliverError = function(id: number, entry: GeolocationRequest, payload: GeolocationPayload | null | undefined) {
      var fatal = !payload || payload.fatal !== false;
      forget(id, entry, fatal);
      call(entry.error, normalizedError(payload && payload.error));
    };
    var entryFor = function(id: unknown) {
      if (!finiteNumber(id)) return null;
      return callbacks[id] || null;
    };
    var dispatchPosition = function(id: number, entry: GeolocationRequest, payload: GeolocationPayload | null | undefined) {
      var position = positionOf(payload);
      if (!position) return false;
      deliverPosition(id, entry, position);
      return true;
    };
    var dispatch = function(id: number, payload: GeolocationPayload | null | undefined) {
      var entry = entryFor(id);
      if (!entry) return;
      if (dispatchPosition(id, entry, payload)) return;
      deliverError(id, entry, payload);
    };
    var defineValue = function(object: PageObject, name: string, value: unknown, enumerable: boolean) {
      try {
        Object.defineProperty(object, name, {
          value: value,
          writable: false,
          enumerable: enumerable,
          configurable: name !== "__mybroGeoDispatch",
        });
      } catch (e) {
        object[name] = value;
      }
    };
    var request = function(type: string, success: unknown, error: unknown, options: unknown) {
      if (typeof success !== "function") throw new TypeError("success callback is required");
      var id = nextId++;
      callbacks[id] = { success: success, error: error, watch: type === "mybro:geolocation:watch" };
      post({ type: type, id: id, options: cleanOptions(options) });
      return id;
    };
    var api = {
      getCurrentPosition: function(success: unknown, error: unknown, options: unknown) {
        request("mybro:geolocation:get", success, error, options);
      },
      watchPosition: function(success: unknown, error: unknown, options: unknown) {
        return request("mybro:geolocation:watch", success, error, options);
      },
      clearWatch: function(id: number) {
        var entry = callbacks[id];
        if (!entry || !entry.watch) return;
        delete callbacks[id];
        post({ type: "mybro:geolocation:clear", id: id });
      },
    };
    defineValue(win, "__mybroGeoDispatch", dispatch, false);
    defineValue(win.navigator, "geolocation", api, true);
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

export const GEOLOCATION_SCRIPT = `(${serializedInstallerSource(installGeolocationBridge)})(window);`;
