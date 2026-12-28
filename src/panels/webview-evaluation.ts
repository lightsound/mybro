// One evaluateJavaScript call of the webview wrapper: what waits for its
// answer, and how the native side's reply becomes a value or an error.

export type EvaluationValue = null | boolean | number | string | unknown[] | { [key: string]: unknown };

export type Evaluation = {
  resolve: (value: { value: EvaluationValue }) => void;
  reject: (error: Error) => void;
  timer: number;
};

// the native side's answer to one evaluation, as parsed: each field is
// checked before it is used
export type EvaluationReply = { status?: unknown; value?: unknown; code?: unknown; message?: unknown };

function textOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value ? value : fallback;
}

export function evaluationError(code: string, message: string): Error {
  const error = new Error(message) as Error & { code?: string };
  error.code = code;
  return error;
}

// evaluation results are page-controlled JSON: keep the core's nesting bound
function boundedJson(value: unknown, depth = 0): value is EvaluationValue {
  if (depth > 64) return false;
  if (Array.isArray(value)) return value.every((item) => boundedJson(item, depth + 1));
  if (value && typeof value === "object") return Object.values(value).every((item) => boundedJson(item, depth + 1));
  return true;
}

// the parsed reply's outcome: ok with a bounded value resolves, a
// structured error rejects with its code, anything else — missing status or
// an unbounded value — is the same invalid-result error malformed json is
export function evaluationOutcomeOf(reply: EvaluationReply | null): { value: EvaluationValue } | { error: Error } {
  if (reply?.status === "ok" && "value" in reply && boundedJson(reply.value)) {
    return { value: reply.value };
  }
  if (reply?.status === "error") {
    return { error: evaluationError(textOr(reply.code, "ERR_NSH_WEBVIEW_SCRIPT"), textOr(reply.message, "WebView evaluation failed")) };
  }
  return { error: evaluationError("ERR_NSH_WEBVIEW_SCRIPT", "the WebView returned an invalid result") };
}
