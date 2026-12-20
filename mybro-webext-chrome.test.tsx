import { expect, open, test } from "nsh/test";
import * as MyBroNative from "mybro-native";

const Extensions = (MyBroNative as unknown as { Extensions?: { testStatus(): Promise<string> } }).Extensions;

type HarnessApp = {
  texts(): string[];
  wait(ms: number): Promise<void>;
};

async function waitForHarnessLine(app: HarnessApp): Promise<string> {
  let line: string | undefined;
  // 150 s: the worker-lifetime phase waits for the probe's own 45 s
  // idle timer plus wake margin, on top of the earlier phases.
  for (let step = 0; step < 1500 && !line; step += 1) {
    line = app.texts().find((text) => text.startsWith("CHROMEWEBEXT PASS") || text.startsWith("CHROMEWEBEXT FAIL") || text.startsWith("CHROMEWEBEXT SKIP"));
    if (!line) await app.wait(100);
  }
  if (!line) throw new Error(`timed out waiting for CHROMEWEBEXT result: ${JSON.stringify(app.texts())}`);
  return line;
}

test("chrome-route shim injection and magic channel evidence", async () => {
  if (!Extensions) {
    console.log("CHROMEWEBEXT SKIP: fixture environment is not configured");
    return;
  }

  const app = await open("./mybro-webext-chrome.harness.tsx", { width: 720, height: 480, platform: "macos" });
  const line = await waitForHarnessLine(app);
  const texts = app.texts();
  if (line.startsWith("CHROMEWEBEXT SKIP")) {
    console.log(line);
    return;
  }
  const details = texts.find((text) => text.startsWith("CHROMEWEBEXT DETAILS") || text.startsWith("CHROMEWEBEXT ERROR"));
  if (details) {
    console.log(details.slice(0, 4000));
    // The details line is width-capped, so the getContexts evidence — the
    // part most likely to need reading when diagnosing — gets its own line.
    try {
      const evidence = JSON.parse(details.replace(/^CHROMEWEBEXT (DETAILS|ERROR) /, ""));
      console.log("CHROMEWEBEXT CTX " + JSON.stringify({
        popupRounds: evidence.popupContextsRounds,
        popup: evidence.popupContexts,
        page: evidence.pageContexts,
        workerRounds: evidence.workerContextsRounds,
        workerPopupSeen: evidence.workerContextsPopupSeen,
      }));
    } catch { /* the main line still carries the prefix of the evidence */ }
  }
  if (line.startsWith("CHROMEWEBEXT FAIL")) {
    throw new Error(line);
  }
  expect(line).toBe("CHROMEWEBEXT PASS");
  console.log(line);
}, 240_000);
