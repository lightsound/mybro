import { expect, test } from "nsh/test";
import { GEOLOCATION_SCRIPT, installGeolocationBridge } from "./src/geolocation";

type GeoError = { code: number; message: string };
type Geolocation = {
  getCurrentPosition(success: (position: unknown) => void, error?: (error: GeoError) => void, options?: unknown): void;
  watchPosition(success: (position: unknown) => void, error?: (error: GeoError) => void, options?: unknown): number;
  clearWatch(id: number): void;
};
// the window as these tests use it once the shim is installed
type GeoWindow = {
  navigator: { geolocation: Geolocation };
  nsh: { postMessage(message: string): void };
  setTimeout(callback: () => void, delay: number): number;
  __mybroGeoDispatch: (id: number, payload: unknown) => void;
};

function installGeo(existing?: unknown) {
  const posted: Array<{ type: string; id: number; options?: unknown }> = [];
  const timeouts: Array<{ fn: () => void; ms: number }> = [];
  const win = {
    navigator: existing ? { geolocation: existing } : {},
    nsh: { postMessage(d: string) { posted.push(JSON.parse(d)); } },
    setTimeout(fn: () => void, ms: number) {
      timeouts.push({ fn, ms });
      return timeouts.length;
    },
  } as GeoWindow;
  installGeolocationBridge(win);
  return { win, posted, timeouts };
}

test("geolocation script embeds the self-contained installer", () => {
  expect(typeof GEOLOCATION_SCRIPT).toBe("string");
  expect(GEOLOCATION_SCRIPT.includes("__mybroGeoDispatch")).toBe(true);
  expect(GEOLOCATION_SCRIPT.includes("mybro:geolocation:get")).toBe(true);
  expect(GEOLOCATION_SCRIPT.includes("mybro:geolocation:watch")).toBe(true);
  expect(GEOLOCATION_SCRIPT.includes("mybro:geolocation:clear")).toBe(true);
});

test("geolocation shim installs only when the platform API is absent", () => {
  const clean = installGeo();
  expect(typeof clean.win.navigator.geolocation?.getCurrentPosition).toBe("function");
  expect(typeof clean.win.__mybroGeoDispatch).toBe("function");

  const native = { getCurrentPosition() {}, watchPosition() {}, clearWatch() {} };
  const deferred = installGeo(native);
  expect(deferred.win.navigator.geolocation).toBe(native);
  expect(typeof deferred.win.__mybroGeoDispatch).toBe("undefined");
});

test("getCurrentPosition posts sanitized options and dispatch answers once", () => {
  const { win, posted } = installGeo();
  const geo = win.navigator.geolocation;
  const successes: unknown[] = [];
  const errors: GeoError[] = [];
  geo.getCurrentPosition(
    (position) => successes.push(position),
    (error) => errors.push(error),
    { enableHighAccuracy: 1, timeout: 1500.5, maximumAge: Infinity, ignored: "x" },
  );
  expect(posted).toEqual([{
    type: "mybro:geolocation:get",
    id: 1,
    options: { enableHighAccuracy: true, timeout: 1500.5, maximumAge: 3600000 },
  }]);

  const position = {
    coords: {
      latitude: 35.0,
      longitude: 139.0,
      accuracy: 10,
      altitude: null,
      altitudeAccuracy: null,
      heading: null,
      speed: null,
    },
    timestamp: 1730000000000,
  };
  win.__mybroGeoDispatch(1, { position });
  win.__mybroGeoDispatch(1, { position });
  expect(successes).toEqual([position]);
  expect(errors).toEqual([]);
});

test("geolocation dispatch errors keep the specified error-code shape", () => {
  const { win } = installGeo();
  const geo = win.navigator.geolocation;
  const errors: GeoError[] = [];
  geo.getCurrentPosition(() => {}, (error) => errors.push(error));
  win.__mybroGeoDispatch(1, { error: { code: 1, message: "denied" }, fatal: true });
  expect(errors).toEqual([{ code: 1, message: "denied" }]);
});

test("malformed dispatch payloads become POSITION_UNAVAILABLE errors", () => {
  const { win } = installGeo();
  const geo = win.navigator.geolocation;
  const errors: GeoError[] = [];
  geo.getCurrentPosition(() => {}, (error) => errors.push(error));
  win.__mybroGeoDispatch(1, { position: { coords: { latitude: "bad" }, timestamp: 1 } });
  expect(errors.length).toBe(1);
  expect(errors[0].code).toBe(2);
  expect(typeof errors[0].message).toBe("string");
});

test("watchPosition posts, receives repeated positions, and clearWatch cancels it", () => {
  const { win, posted } = installGeo();
  const geo = win.navigator.geolocation;
  const successes: unknown[] = [];
  const id = geo.watchPosition((position) => successes.push(position), () => {}, { maximumAge: 250 });
  expect(id).toBe(1);
  expect(posted).toEqual([{ type: "mybro:geolocation:watch", id: 1, options: { maximumAge: 250 } }]);
  const position = {
    coords: { latitude: 1, longitude: 2, accuracy: 3, altitude: 4, altitudeAccuracy: 5, heading: 6, speed: 7 },
    timestamp: 8,
  };
  win.__mybroGeoDispatch(id, { position });
  win.__mybroGeoDispatch(id, { position });
  expect(successes.length).toBe(2);

  geo.clearWatch(id);
  expect(posted[1]).toEqual({ type: "mybro:geolocation:clear", id });
  win.__mybroGeoDispatch(id, { position });
  expect(successes.length).toBe(2);
});

test("clearWatch does not cancel a getCurrentPosition request id", () => {
  const { win, posted } = installGeo();
  const geo = win.navigator.geolocation;
  geo.getCurrentPosition(() => {}, () => {});
  geo.clearWatch(1);
  expect(posted.length).toBe(1);
  expect(posted[0].type).toBe("mybro:geolocation:get");
});

test("nonfatal watch errors do not remove the watch", () => {
  const { win } = installGeo();
  const geo = win.navigator.geolocation;
  const errors: GeoError[] = [];
  const successes: unknown[] = [];
  const id = geo.watchPosition((position) => successes.push(position), (error) => errors.push(error));
  win.__mybroGeoDispatch(id, { error: { code: 2, message: "unavailable" }, fatal: false });
  const position = {
    coords: { latitude: 1, longitude: 2, accuracy: 3, altitude: null, altitudeAccuracy: null, heading: null, speed: null },
    timestamp: 8,
  };
  win.__mybroGeoDispatch(id, { position });
  expect(errors).toEqual([{ code: 2, message: "unavailable" }]);
  expect(successes).toEqual([position]);
});
