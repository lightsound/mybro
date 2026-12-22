import { expect, open, test } from "nsh/test";
import * as MyBroNative from "mybro-native";

const Extensions = (MyBroNative as unknown as { Extensions?: { testStatus(): Promise<string> } }).Extensions;

type HarnessApp = {
  texts(): string[];
  wait(ms: number): Promise<void>;
};

async function waitForHarnessLine(app: HarnessApp): Promise<string> {
  let line: string | undefined;
  // 180 s: the worker observation window is 30 s alone, the content and
  // popup phases follow, and the install itself takes seconds on a package
  // this size.
  for (let step = 0; step < 1800 && !line; step += 1) {
    line = app.texts().find((text) => text.startsWith("BITWARDEN PASS") || text.startsWith("BITWARDEN FAIL") || text.startsWith("BITWARDEN SKIP"));
    if (!line) await app.wait(100);
  }
  if (!line) throw new Error(`timed out waiting for BITWARDEN result: ${JSON.stringify(app.texts())}`);
  return line;
}

test("bitwarden M9 round-1 census", async () => {
  // This census measures a pinned real-store package prepared by
  // mybro-webext-bitwarden.test.sh. Plain headless/CI discovery sees the test
  // file without that wrapper environment; native status is the reliable gate
  // because the app itself has no process.env capability for the fixture path.
  if (!Extensions) {
    console.log("BITWARDEN SKIP: fixture environment is not configured");
    return;
  }
  const status = JSON.parse(await Extensions.testStatus()) as { chromeProbeCrx?: unknown };
  const fixtureConfigured = typeof status.chromeProbeCrx === "string" && status.chromeProbeCrx.length > 0;
  if (!fixtureConfigured) {
    console.log("BITWARDEN SKIP: fixture environment is not configured");
    return;
  }

  const app = await open("./mybro-webext-bitwarden.harness.tsx", { width: 720, height: 480, platform: "macos" });
  const line = await waitForHarnessLine(app);
  console.log(line);
  expect(line.startsWith("BITWARDEN PASS")).toBe(true);
}, 150_000);
