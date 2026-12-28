import { expect, test } from "nsh/test";
import { NOTIFICATION_SCRIPT, installNotificationBridge } from "./src/notificationshim";

// a notification and the window as these tests use them once the shim is
// installed
type ShimNotification = {
  title: string;
  body: string;
  icon: string;
  onshow: unknown;
  onclose: unknown;
  onerror: unknown;
  addEventListener(type: string, listener: () => void): void;
  close(): void;
};
type NotificationWindow = {
  isSecureContext: boolean;
  nsh: { postMessage(message: string): void };
  setTimeout(callback: () => void, delay: number): number;
  Notification: {
    new (title: string, options?: Record<string, unknown>): ShimNotification;
    permission: string;
    requestPermission(callback?: (value: string) => void): Promise<string>;
  };
  __mybroNotifDispatch: (id: unknown, payload: unknown) => void;
};

function installNotification(existing?: unknown, secure = true) {
  const posted: Array<{ type: string; id: number }> = [];
  const timeouts: Array<{ fn: () => void; ms: number }> = [];
  const win = {
    isSecureContext: secure,
    nsh: { postMessage(d: string) { posted.push(JSON.parse(d)); } },
    setTimeout(fn: () => void, ms: number) {
      timeouts.push({ fn, ms });
      return timeouts.length;
    },
  } as NotificationWindow;
  if (existing) win.Notification = existing as NotificationWindow["Notification"];
  installNotificationBridge(win);
  return { win, posted, timeouts };
}

test("notification script embeds the self-contained installer", () => {
  expect(typeof NOTIFICATION_SCRIPT).toBe("string");
  expect(NOTIFICATION_SCRIPT.includes("__mybroNotifDispatch")).toBe(true);
  expect(NOTIFICATION_SCRIPT.includes("mybro:notification:permission")).toBe(true);
  expect(NOTIFICATION_SCRIPT.includes("mybro:notification:show")).toBe(true);
  expect(NOTIFICATION_SCRIPT.includes("mybro:notification:close")).toBe(true);
});

test("notification shim replaces WebKit's nonfunctional native object", () => {
  function NativeNotification() {}
  (NativeNotification as { permission?: string }).permission = "denied";
  const { win } = installNotification(NativeNotification);
  expect(win.Notification).not.toBe(NativeNotification);
  expect(win.Notification.permission).toBe("default");
  expect(typeof win.Notification.requestPermission).toBe("function");
  expect(typeof win.__mybroNotifDispatch).toBe("function");
});

test("insecure contexts start denied without posting a permission request", async () => {
  const { win, posted } = installNotification(undefined, false);
  expect(win.Notification.permission).toBe("denied");
  const value = await win.Notification.requestPermission();
  expect(value).toBe("denied");
  new win.Notification("hidden");
  expect(posted).toEqual([]);
});

test("requestPermission posts once and resolves callback and promise", async () => {
  const { win, posted } = installNotification();
  const callbacks: string[] = [];
  const promise = win.Notification.requestPermission((value: string) => callbacks.push(value));
  expect(posted).toEqual([{ type: "mybro:notification:permission", id: 1 }]);
  win.__mybroNotifDispatch(1, { kind: "permission", permission: "granted" });
  expect(await promise).toBe("granted");
  expect(callbacks).toEqual(["granted"]);
  expect(win.Notification.permission).toBe("granted");
});

test("permission responses with malformed payloads leave the request pending", () => {
  const { win } = installNotification();
  let settled = false;
  void win.Notification.requestPermission().then(() => { settled = true; });
  win.__mybroNotifDispatch(1, { kind: "permission", permission: "sometimes" });
  win.__mybroNotifDispatch("1", { kind: "permission", permission: "granted" });
  expect(settled).toBe(false);
  expect(win.Notification.permission).toBe("default");
});

test("a constructor before permission is granted is inert and posts nothing", () => {
  const { win, posted } = installNotification();
  const events: string[] = [];
  const notification = new win.Notification("queued", { body: "body" });
  notification.onerror = () => events.push("error");
  notification.onshow = () => events.push("show");
  expect(notification.title).toBe("queued");
  expect(notification.body).toBe("body");
  expect(posted).toEqual([]);
  expect(events).toEqual([]);
});

function grantedWindow() {
  const installed = installNotification();
  const promise = installed.win.Notification.requestPermission();
  installed.win.__mybroNotifDispatch(1, { kind: "permission", permission: "granted" });
  return { ...installed, ready: promise };
}

test("granted notifications post spec-shaped fields without the ignored icon", async () => {
  const { win, posted, ready } = grantedWindow();
  await ready;
  const notification = new win.Notification("title", {
    body: "body",
    icon: "https://example.com/icon.png",
    tag: "tag",
    silent: true,
  });
  expect(notification.icon).toBe("https://example.com/icon.png");
  expect(posted[1]).toEqual({
    type: "mybro:notification:show",
    id: 2,
    title: "title",
    body: "body",
    tag: "tag",
    silent: true,
  });
  expect("icon" in posted[1]).toBe(false);
});

test("show events reach listeners before the property handler", async () => {
  const { win, ready } = grantedWindow();
  await ready;
  const events: string[] = [];
  const first = new win.Notification("first");
  first.onshow = () => events.push("show-property");
  first.addEventListener("show", () => events.push("show-listener"));
  win.__mybroNotifDispatch(2, { kind: "show" });
  expect(events).toEqual(["show-listener", "show-property"]);

});

test("close dispatch fires close once and later dispatches are inert", async () => {
  const { win, posted, ready } = grantedWindow();
  await ready;
  const events: string[] = [];
  const notification = new win.Notification("close me");
  notification.onclose = () => events.push("close-property");
  notification.addEventListener("close", () => events.push("close-listener"));
  notification.close();
  notification.close();
  expect(posted.filter((m) => m.type === "mybro:notification:close")).toEqual([{ type: "mybro:notification:close", id: 2 }]);
  win.__mybroNotifDispatch(2, { kind: "close" });
  win.__mybroNotifDispatch(2, { kind: "close" });
  expect(events).toEqual(["close-listener", "close-property"]);
});

test("host failure dispatches error and closes instance state", async () => {
  const { win, ready } = grantedWindow();
  await ready;
  const events: string[] = [];
  const errors: string[] = [];
  const notification = new win.Notification("failed");
  notification.onerror = (event: { message: string }) => {
    events.push("error");
    errors.push(event.message);
  };
  win.__mybroNotifDispatch(2, { kind: "error", message: "host unavailable" });
  win.__mybroNotifDispatch(2, { kind: "show" });
  expect(events).toEqual(["error"]);
  expect(errors).toEqual(["host unavailable"]);
});
