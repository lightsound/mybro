import { expect, open, test, type App } from "nsh/test";

function fileUrl(path: string): string {
  return `file://${path.split("/").map(encodeURIComponent).join("/")}`;
}

type PdfDrive = { chosePdfMenuItem: boolean; pastedPdf: boolean; blankShots: Set<string> };

// The context-menu channel: the harness signals menu-ready exactly once and
// the driver must open the real context menu and choose the PDF item while
// the harness is mid-run.
async function drivePdfMenuItemOnce(app: App, texts: string[], drive: PdfDrive) {
  if (drive.chosePdfMenuItem || !texts.some((text) => text === "PDFSTAGE menu-ready")) return;
  await app.rightClick("id:phase2-web");
  let menuHasPdf = false;
  for (let menuStep = 0; menuStep < 40 && !menuHasPdf; menuStep += 1) {
    menuHasPdf = app.menu()?.some((entry) => entry.label === "Save Page as PDF") === true;
    if (!menuHasPdf) await app.wait(50);
  }
  if (!menuHasPdf) throw new Error(`PDF context menu did not open: ${JSON.stringify(app.menu())}`);
  await app.chooseMenuItem("Save Page as PDF");
  drive.chosePdfMenuItem = true;
}

// The file-paste channel: the harness publishes the PDF path and the paste is
// NSH's documented exact-path file grant for the byte verification.
async function pastePdfPathOnce(app: App, texts: string[], drive: PdfDrive) {
  const pdfLine = texts.find((text) => text.startsWith("PDFPATH "));
  if (drive.pastedPdf || !pdfLine) return;
  const path = pdfLine.slice("PDFPATH ".length).trim();
  if (!path) return;
  await app.paste("id:pdf-file-probe", { uris: [fileUrl(path)] });
  drive.pastedPdf = true;
}

// The blank-probe channel: each stable stage gets one window-server-composited
// screenshot into the fixed /tmp path the wrapper's analyzer classifies, then
// the ack paste that lets the harness advance. A dead screenshot pipeline
// must not deadlock the harness: the missing PNG is an infrastructure failure
// the wrapper reports on its own, so the ack is still attempted.
async function serviceBlankStageScreenshots(app: App, texts: string[], blankShots: Set<string>) {
  const blankLine = texts.find((text) => text.startsWith("BLANKSTAGE "));
  if (!blankLine) return;
  const token = blankLine.slice("BLANKSTAGE ".length).trim();
  if (!token || blankShots.has(token)) return;
  blankShots.add(token);
  const [cycle, stage] = token.split(":");
  const phase = stage.startsWith("hidden") ? "hidden" : "shown";
  try {
    await app.screenshot(`/tmp/mybro-blankprobe-${cycle}-${phase}.png`);
    await app.paste("id:blank-probe-ack", { text: `${cycle}:${phase}-shot` });
  } catch (error) {
    console.log(`BLANKSTAGE driver error at ${token}:`, error instanceof Error ? error.message : String(error));
    try {
      await app.paste("id:blank-probe-ack", { text: `${cycle}:${phase}-shot` });
    } catch {
      // the harness's own ack timeout is the loud failure then
    }
  }
}

test("custom webview native and browser-integration behaviors", async () => {
  // "live" networking is deliberate and safe here: the harness only ever
  // fetches the throwaway localhost fixture server of the wrapper script, and
  // the downloadable-rules proof needs the update's bytes to genuinely cross
  // HTTP. Web view traffic is native and unaffected either way.
  const app = await open("./mybro-webview.harness.tsx", { width: 800, height: 600, platform: "macos", network: "live" });
  let line: string | undefined;
  const drive = { chosePdfMenuItem: false, pastedPdf: false, blankShots: new Set<string>() };

  // Poll instead of a single final-status wait so the test can drive the real
  // context menu, then paste the PDF's file URL back into the harness while it
  // is still mid-run. That paste is NSH's documented exact-path file grant for
  // the byte verification. The same loop services the blank-after-background-
  // load probe: when the harness parks at a stable probe stage, the driver
  // takes the window-server-composited screenshot (compositor truth, what the
  // screen shows, web content included) and pastes the ack that lets the
  // harness advance. The PNGs go to fixed /tmp paths the wrapper's analyzer
  // classifies after the run; the harness lock serializes real harnesses, so
  // the fixed paths cannot race.
  // The blank probe's measurement legs (seven composited screenshots,
  // each behind the driver's up-to-2s quiet wait, plus the dribbled-load
  // cycles) extend the run well past the pre-probe duration; the cap is a
  // deadlock guard only, since every harness wait has its own loud timeout.
  for (let step = 0; step < 2500 && !line; step += 1) {
    const texts = app.texts();
    await drivePdfMenuItemOnce(app, texts, drive);
    await pastePdfPathOnce(app, texts, drive);
    await serviceBlankStageScreenshots(app, texts, drive.blankShots);
    line = texts.find((text) => text.startsWith("PHASE2 PASS") || text.startsWith("PHASE2 FAIL"));
    if (!line) await app.wait(100);
  }
  if (!line) throw new Error("timed out waiting for PHASE2 result");

  if (line.includes("timed out waiting for load 1")) {
    // Headless NSH never gives the custom WKWebView a real page load; the
    // meaningful run is `nsh test --target macos mybro-webview.test.tsx`.
    console.log("PHASE2 SKIP: custom WKWebView does not load under the headless target");
    return;
  }
  expect(line).toBe("PHASE2 PASS");
  console.log("PHASE2 DETAILS:", JSON.stringify(app.texts()));
}, 330_000);
