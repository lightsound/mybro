// navigation error pages: pure classification, human-readable reasons, and
// the self-contained HTML shown in place of a page whose main load failed.

export type NavigationErrorEvent = {
  message: string;
  code?: string;
  domain?: string;
  nsError?: number;
  url?: string;
  provisional?: boolean;
};

export type ErrorPageDetails = {
  url: string;
  message: string;
  domain: string;
  nsError: number;
  // Single-use bearer capability generated with the error state. Null means
  // the action has already been consumed; such a page must become inert.
  nonce: string | null;
};

export type InsecureExceptionTarget = {
  host: string;
  port?: number;
};

// The native layer already suppresses these; keep the classification safe
// for older components and for unit-level callers.
const SUPPRESSED_ERROR_KEYS: readonly (readonly [string, number])[] = [
  ["NSURLErrorDomain", -999],
  ["WebKitErrorDomain", 102],
];

// One rule per line: the shape a navigation failure must have before it may
// replace the page. Component-level coded errors (process termination/
// unavailability) arrive with a code string and are owned by their own
// recovery paths, so their presence disqualifies the event instead.
const ERROR_PAGE_SHAPE_RULES: readonly ((e: NavigationErrorEvent) => boolean)[] = [
  (e) => typeof e.message === "string",
  (e) => typeof e.domain === "string" && e.domain.length > 0,
  (e) => typeof e.nsError === "number" && Number.isFinite(e.nsError),
  (e) => typeof e.provisional === "boolean",
  (e) => typeof e.code !== "string" || e.code.length === 0,
  (e) => !SUPPRESSED_ERROR_KEYS.some(([domain, code]) => e.domain === domain && e.nsError === code),
];

// A navigation failure replaces the page when it is a real main-frame load
// failure. Both provisional and post-commit failures qualify: after commit the
// main document can still fail before becoming usable, and real browsers show
// their error page in that case too.
export function errorPageDecision(e: NavigationErrorEvent | null | undefined): boolean {
  return !!e && ERROR_PAGE_SHAPE_RULES.every((rule) => rule(e));
}

// Only certificate-validation failures get a proceed-anyway path. Other
// secure-transport policy failures (notably ATS) are not user-bypassable here.
export function errorPageAllowsInsecure(domain: string, nsError: number): boolean {
  return domain === "NSURLErrorDomain" && (nsError === -1200 || nsError === -1202);
}

// The native challenge keys exceptions by an unbracketed lowercase host plus
// the non-default HTTPS port. Keep this extraction exactly aligned with it.
export function errorPageInsecureTarget(error: Pick<ErrorPageDetails, "url" | "domain" | "nsError">): InsecureExceptionTarget | null {
  if (!errorPageAllowsInsecure(error.domain, error.nsError)) return null;
  try {
    const parsed = new URL(error.url);
    if (parsed.protocol !== "https:") return null;
    const hostname = parsed.hostname.toLowerCase();
    const host = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
    if (!host) return null;
    const port = insecureExceptionPort(parsed.port);
    return port === undefined ? { host } : { host, port };
  } catch {
    return null;
  }
}

function insecureExceptionPort(port: string): number | undefined {
  if (!port) return undefined;
  const value = Number(port);
  if (!Number.isInteger(value) || value < 1 || value > 65535 || value === 443) return undefined;
  return value;
}

export type ErrorPageCommandView = {
  load(options: { src: string }): void;
  allowInsecure?(target: InsecureExceptionTarget): void;
};

function errorPageFailingUrl(error: Pick<ErrorPageDetails, "url"> | null | undefined, fallbackUrl: string): string {
  return error?.url || fallbackUrl;
}

// Retry/proceed both deliberately perform an explicit load: the failed
// navigation may never have committed, and removing the generated HTML must
// not fall back to the component's stale declarative src. Returning true means
// the replacement load was commanded; callers use that to re-arm loadStart.
export function retryErrorPageLoad(
  view: ErrorPageCommandView | null,
  error: Pick<ErrorPageDetails, "url"> | null | undefined,
  fallbackUrl: string,
): boolean {
  const url = errorPageFailingUrl(error, fallbackUrl);
  if (!view || !error || !url) return false;
  try {
    view.load({ src: url });
    return true;
  } catch {
    return false;
  }
}

export function proceedInsecureErrorPageLoad(
  view: ErrorPageCommandView | null,
  error: Pick<ErrorPageDetails, "url" | "domain" | "nsError"> | null | undefined,
  fallbackUrl: string,
): boolean {
  const url = errorPageFailingUrl(error, fallbackUrl);
  const target = error ? errorPageInsecureTarget({ ...error, url }) : null;
  if (!view || !error || !url || !target || typeof view.allowInsecure !== "function") return false;
  try {
    view.allowInsecure(target);
    view.load({ src: url });
    return true;
  } catch {
    return false;
  }
}

const NSURL_ERROR_REASONS: Readonly<Record<number, string>> = {
  [-1009]: "You are not connected to the internet.",
  [-1003]: "The server could not be found.",
  [-1006]: "The server could not be found.",
  [-1004]: "The server could not be reached.",
  [-1001]: "The connection timed out.",
  [-1200]: "The secure connection failed.",
  [-1202]: "The secure connection failed.",
  [-1005]: "The network connection was lost.",
  [-1007]: "The server redirected too many times.",
  [-1011]: "The server returned an invalid response.",
  [-1022]: "The connection is not secure enough to load this page.",
  [-1100]: "The file does not exist.",
};

const GENERIC_ERROR_REASON = "The page could not be loaded.";

export function errorPageReason(domain: string, nsError: number): string {
  if (domain !== "NSURLErrorDomain") return GENERIC_ERROR_REASON;
  return NSURL_ERROR_REASONS[nsError] ?? GENERIC_ERROR_REASON;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function displayName(url: string): string {
  if (!url) return "This page";
  try {
    const parsed = new URL(url);
    return parsed.host || parsed.hostname || url;
  } catch {
    return url;
  }
}

// Generated nonces are lowercase hex. Keep the script interpolation constrained
// to that alphabet rather than HTML-escaping arbitrary text: script elements do
// not decode HTML entities, and JSON string escaping alone would not stop a
// literal </script> breakout if a future caller supplied a malformed nonce.
function errorPageNonceForScript(nonce: string | null): string {
  return nonce && /^[0-9a-f]{32,128}$/.test(nonce) ? nonce : "";
}

// Self-contained by design: no network access, no external fonts, and no app
// chrome assumptions. The retry button uses the same window.nsh bridge that
// the native component installs in every document.
export function errorPageHtml({ url, message, domain, nsError, nonce }: ErrorPageDetails): string {
  const name = escapeHtml(displayName(url));
  const reason = escapeHtml(errorPageReason(domain, nsError));
  const shownUrl = escapeHtml(url);
  const detail = escapeHtml(`${message} (${domain} ${nsError})`);
  const insecure = errorPageAllowsInsecure(domain, nsError);
  const actionNonce = errorPageNonceForScript(nonce);
  const proceedAction = insecure
    ? `<p class="risk">Proceeding bypasses certificate checks for this host in this tab, so attackers could intercept or alter your connection.</p><button id="proceed-insecure" class="secondary" type="button">Proceed anyway (unsafe)</button>`
    : "";
  const proceedScript = insecure
    ? `document.getElementById('proceed-insecure').addEventListener('click',function(){
  window.nsh.postMessage(JSON.stringify({type:"mybro:proceed-insecure",nonce:"${actionNonce}"}));
});
`
    : "";
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${name} failed to load</title><style>
:root{color-scheme:light dark;font-family:-apple-system,BlinkMacSystemFont,"Helvetica Neue",Arial,sans-serif;background:#fff;color:#1d1d1f}
body{margin:0;min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:32px;box-sizing:border-box}
main{max-width:520px;text-align:center}
h1{margin:0 0 12px;font-size:24px;line-height:1.2;font-weight:600;overflow-wrap:anywhere}
p{margin:0 0 18px;font-size:15px;line-height:1.45}
.url{color:#666;font-size:13px;overflow-wrap:anywhere}
button{appearance:none;border:0;border-radius:8px;background:#0a6cff;color:white;font:inherit;font-weight:600;padding:8px 18px;cursor:pointer}
button.secondary{display:block;margin:10px auto 0;background:transparent;color:#b3261e;border:1px solid currentColor;font-weight:500}
.risk{margin:18px 0 0;color:#b3261e;font-size:13px;line-height:1.4}
button:focus-visible{outline:2px solid #77aaff;outline-offset:2px}
button:active{opacity:.82}
.details{margin-top:24px;color:#777;font-size:12px;overflow-wrap:anywhere}
@media (prefers-color-scheme:dark){:root{background:#17181a;color:#f2f2f5}.url,.details{color:#a0a0a6}button{background:#2f7dff}button.secondary{background:transparent;color:#ff8a80}.risk{color:#ff8a80}}
</style></head><body><main><h1>${name} failed to load</h1><p>${reason}</p>${url ? `<p class="url">${shownUrl}</p>` : ""}<button id="retry" type="button">Try Again</button>${proceedAction}<p class="details">${detail}</p></main><script>
document.getElementById('retry').addEventListener('click',function(){
  window.nsh.postMessage(JSON.stringify({type:"mybro:retry-error-page",nonce:"${actionNonce}"}));
});
${proceedScript}</script></body></html>`;
}
