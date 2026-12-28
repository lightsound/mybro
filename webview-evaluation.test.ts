import { test, expect } from "nsh/test";
import { evaluationOutcomeOf } from "./src/panels/webview-evaluation";

// an outcome as plain data: the value, or the error's code and message
const outcomeOf = (reply: Parameters<typeof evaluationOutcomeOf>[0]) => {
  const outcome = evaluationOutcomeOf(reply);
  if (!("error" in outcome)) return outcome;
  return { code: (outcome.error as Error & { code?: unknown }).code, message: outcome.error.message };
};

test("an ok reply resolves to its value, null and nested JSON included", () => {
  const nested = { list: [1, "two", { three: true }] };
  expect([null, nested].map((value) => outcomeOf({ status: "ok", value }))).toEqual([{ value: null }, { value: nested }]);
});

test("an error reply rejects with its own code and message, or the defaults where one is empty or not text", () => {
  const defaults = { code: "ERR_NSH_WEBVIEW_SCRIPT", message: "WebView evaluation failed" };
  const replies = [
    { status: "error", code: "ERR_PAGE", message: "the page threw" },
    { status: "error" },
    { status: "error", code: "", message: "" },
    { status: "error", code: 7, message: { text: "the page threw" } },
  ];
  expect(replies.map((reply) => outcomeOf(reply))).toEqual([{ code: "ERR_PAGE", message: "the page threw" }, defaults, defaults, defaults]);
});

test("a reply that is missing, has no value or nests past the bound is an invalid result", () => {
  let deep: unknown = 1;
  for (let depth = 0; depth < 70; depth += 1) deep = [deep];
  const invalid = { code: "ERR_NSH_WEBVIEW_SCRIPT", message: "the WebView returned an invalid result" };
  const replies = [null, {}, { status: "ok" }, { status: "done", value: 1 }, { status: "ok", value: deep }];
  expect(replies.map((reply) => outcomeOf(reply))).toEqual(replies.map(() => invalid));
});
