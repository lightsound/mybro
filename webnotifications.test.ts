import { expect, test } from "nsh/test";
import { handleWebNotification, webNotificationDiagnostics, type WebNotificationAck } from "./src/webnotifications";

test("web notification show reaches the host seam and acknowledges exactly once", async () => {
  const acks: WebNotificationAck[] = [];
  const before = webNotificationDiagnostics().length;
  handleWebNotification({
    action: "show",
    requestId: 7,
    hostId: "unit-host-7",
    origin: "http://127.0.0.1:18080",
    title: "unit title",
    body: "unit body",
    silent: true,
  }, (ack) => acks.push(ack));
  await new Promise<void>((resolve) => {
    const started = Date.now();
    const poll = () => {
      if (acks.length || Date.now() - started > 3000) resolve();
      else setTimeout(poll, 10);
    };
    poll();
  });
  expect(acks.length).toBe(1);
  expect(acks[0].requestId).toBe(7);
  expect(acks[0].hostId).toBe("unit-host-7");
  expect(typeof acks[0].shown).toBe("boolean");
  const diagnostic = webNotificationDiagnostics().slice(0, webNotificationDiagnostics().length - before)
    .find((entry) => entry.hostId === "unit-host-7" && entry.action === "show");
  expect(diagnostic?.origin).toBe("http://127.0.0.1:18080");
  expect(diagnostic?.title).toBe("unit title");
  expect(diagnostic?.posted).toBe(acks[0].shown);
});

test("malformed web notification events do not acknowledge or record diagnostics", async () => {
  const acks: WebNotificationAck[] = [];
  const before = webNotificationDiagnostics();
  handleWebNotification({ action: "show", hostId: "missing-request" }, (ack) => acks.push(ack));
  handleWebNotification({ action: "close", hostId: "" }, (ack) => acks.push(ack));
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(acks).toEqual([]);
  expect(webNotificationDiagnostics().length).toBe(before.length);
});
