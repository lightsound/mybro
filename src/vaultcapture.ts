// Password-vault capture shim: a document-start, main-frame-only listener that
// reports at most a bounded username/password pair to native code. It carries
// no origin or URL fields: WebKit frameInfo is the only trusted origin source
// on the native side. The installer body must stay self-contained because the
// injected source is its compiled .toString().
import { serializedInstallerSource, type BridgeWindow, type PageObject } from "./injectedscript";

// What the installer reads of a page's element. The page owns every one of
// them, so a member may be missing or be something else than the DOM says.
export type VaultElement = {
  tagName?: unknown;
  form?: VaultElement | null;
  parentElement?: VaultElement | null;
  closest?: (selector: string) => VaultElement | null;
  getAttribute?: (name: string) => string | null;
  querySelectorAll?: (selector: string) => ArrayLike<VaultElement | null | undefined>;
  dispatchEvent: (event: object) => unknown;
  disabled?: unknown;
  readOnly?: unknown;
  value?: unknown;
  action?: unknown;
  method?: unknown;
};

export type VaultEvent = {
  target?: VaultElement | null;
  key?: unknown;
  keyCode?: unknown;
};

export type VaultWindow = BridgeWindow & {
  __mybroVaultCapture?: boolean;
  __mybroVaultFill?: unknown;
  HTMLInputElement?: { prototype?: object };
  top?: unknown;
  location?: { protocol?: unknown; hostname?: unknown; port?: unknown };
  document: VaultElement;
  Event: new (type: string, init: { bubbles: boolean }) => object;
  addEventListener: (type: string, listener: (event: VaultEvent) => void, capture: boolean) => void;
};

type UsernameBuckets = {
  hinted: VaultElement[];
  strong: VaultElement[];
  ordinary: VaultElement[];
};

// What the native side passes to __mybroVaultFill. Each field is checked
// before use: the page can call the function too.
type VaultFillPayload = {
  origin?: unknown;
  username?: unknown;
  password?: unknown;
};

export function installVaultCaptureBridge(win: VaultWindow): void {
  if (win.__mybroVaultCapture) return;
  win.__mybroVaultCapture = true;
  var install = function() {
    var stringToLowerCase = String.prototype.toLowerCase;
    var stringReplace: (searchValue: string | RegExp, replaceValue: string) => string = String.prototype.replace;
    var stringSlice = String.prototype.slice;
    var stringCharAt = String.prototype.charAt;
    var stringIndexOf = String.prototype.indexOf;
    var objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
    var captureInputValueDescriptor = function() {
      var prototype = win.HTMLInputElement && win.HTMLInputElement.prototype;
      return prototype ? objectGetOwnPropertyDescriptor(prototype, "value") : undefined;
    };
    var inputValueDescriptor = captureInputValueDescriptor();
    try {
      if (win.top && win.top !== win) return;
    } catch (e) {
      return;
    }
    var post = function(m: PageObject) {
      try { win.nsh!.postMessage!(JSON.stringify(m)); } catch (e) {}
    };
    var lower = function(value: unknown) {
      return typeof value === "string" ? stringToLowerCase.call(value) : "";
    };
    var elementOf = function(value: VaultElement | null | undefined) {
      if (!value || !value.tagName) return null;
      return value;
    };
    var closestForm = function(element: VaultElement | null) {
      if (!element) return null;
      if (element.form && element.form.tagName && lower(element.form.tagName) === "form") return element.form;
      if (!element.closest) return null;
      try { return element.closest("form"); } catch (e) { return null; }
    };
    // a control's own type decides whether activating it submits: a button
    // with no type submits, an input with no type is a text field and does
    // not. any other buttonish element ends the climb as a non-submit.
    var isSubmitControlType = function(tag: string, type: string) {
      if (tag === "button") return !type || type === "submit" || type === "image";
      return type === "submit" || type === "image";
    };
    var submitButton = function(element: VaultElement | null | undefined) {
      var node: VaultElement | null | undefined = elementOf(element);
      while (node && node.tagName) {
        var tag = lower(node.tagName);
        if (tag === "form" || tag === "body" || tag === "html") return null;
        if (tag === "button" || tag === "input") {
          var type = lower(node.getAttribute && node.getAttribute("type"));
          return isSubmitControlType(tag, type) ? node : null;
        }
        node = node.parentElement;
      }
      return null;
    };
    var passwordInputs = function(form: VaultElement | null) {
      var out: VaultElement[] = [];
      if (!form || !form.querySelectorAll) return out;
      var nodes: ArrayLike<VaultElement | null | undefined>;
      try {
        nodes = form.querySelectorAll('input[type="password" i]');
      } catch (e) {
        try { nodes = form.querySelectorAll('input[type="password"]'); } catch (e2) { return out; }
      }
      for (var index = 0; index < nodes.length; index += 1) {
        var input = nodes[index];
        if (!input || input.disabled) continue;
        out.push(input);
      }
      return out;
    };
    var autocompleteHas = function(input: VaultElement, token: string) {
      var value = lower(input.getAttribute && input.getAttribute("autocomplete"));
      if (!value) return false;
      var parts = value.split(/\s+/);
      for (var index = 0; index < parts.length; index += 1) {
        if (parts[index] === token) return true;
      }
      return false;
    };
    var textLike = function(input: VaultElement) {
      var type = lower(input.getAttribute && input.getAttribute("type"));
      return !type || type === "text" || type === "email" || type === "tel";
    };
    // a missing attribute joins the text as "null" or "undefined", which
    // none of the patterns the text is tested against matches.
    var identityText = function(input: VaultElement) {
      return lower(
        (input.getAttribute && input.getAttribute("name"))! + " " +
        (input.getAttribute && input.getAttribute("id"))! + " " +
        (input.getAttribute && input.getAttribute("placeholder"))! + " " +
        (input.getAttribute && input.getAttribute("aria-label"))!,
      );
    };
    var usernameInputs = function(form: VaultElement | null) {
      var out: VaultElement[] = [];
      if (!form || !form.querySelectorAll) return out;
      var nodes: ArrayLike<VaultElement | null | undefined>;
      try { nodes = form.querySelectorAll("input"); } catch (e) { return out; }
      for (var index = 0; index < nodes.length; index += 1) {
        var input = nodes[index];
        if (!input || input.disabled || input.readOnly || !textLike(input)) continue;
        out.push(input);
      }
      return out;
    };
    var firstNonempty = function(inputs: VaultElement[]) {
      for (var index = 0; index < inputs.length; index += 1) {
        if (typeof inputs[index].value === "string" && inputs[index].value) return inputs[index].value as string;
      }
      return "";
    };
    // the shared username heuristic: an autocomplete hint always counts, a
    // one-time-code or search-like field never does, an identity-looking or
    // email-typed field is a strong candidate and everything else ordinary.
    var usernameBucketsOf = function(inputs: VaultElement[]) {
      var buckets: UsernameBuckets = { hinted: [], strong: [], ordinary: [] };
      for (var index = 0; index < inputs.length; index += 1) {
        var input = inputs[index];
        if (autocompleteHas(input, "username")) buckets.hinted.push(input);
        var text = identityText(input);
        if (/otp|2fa|pass|search|query|captcha|token|code/.test(text)) continue;
        if (/user|login|email|e-mail|mail|account/.test(text) || lower(input.getAttribute && input.getAttribute("type")) === "email") buckets.strong.push(input);
        else buckets.ordinary.push(input);
      }
      return buckets;
    };
    var plausibleUsername = function(inputs: VaultElement[]) {
      var buckets = usernameBucketsOf(inputs);
      var hinted = firstNonempty(buckets.hinted);
      if (hinted) return hinted;
      var strongValue = firstNonempty(buckets.strong);
      if (strongValue) return strongValue;
      if (buckets.ordinary.length === 1 && typeof buckets.ordinary[0].value === "string") return buckets.ordinary[0].value;
      return "";
    };
    var capturePair = function(form: VaultElement) {
      var passwords = passwordInputs(form);
      var nonempty: VaultElement[] = [];
      for (var index = 0; index < passwords.length; index += 1) {
        if (typeof passwords[index].value === "string" && passwords[index].value) nonempty.push(passwords[index]);
      }
      // Multiple password fields are usually change/reset forms rather than a
      // simple sign-in. M2 deliberately stays conservative and ignores them.
      if (nonempty.length !== 1) return null;
      var password = nonempty[0].value as string;
      var username = plausibleUsername(usernameInputs(form));
      if (!password || password.length > 1024 || username.length > 512) return null;
      return { username: username, password: password };
    };
    var lastKey = "";
    var lastAt = 0;
    var submitCapture = function(form: VaultElement | null) {
      if (!form) return;
      var pair = capturePair(form);
      if (!pair) return;
      // Click/Enter are commonly followed by the submit event for the same
      // activation. Dedupe without retaining or hashing either secret value.
      var now = Date.now ? Date.now() : 0;
      var key = String(form.action || "") + "|" + String(form.method || "") + "|" +
        pair.username.length + "|" + pair.password.length;
      if (key === lastKey && now - lastAt < 700) return;
      lastKey = key;
      lastAt = now;
      post({ type: "mybro:vaultSubmit", username: pair.username, password: pair.password });
    };
    var onSubmit = function(event: VaultEvent) {
      try { submitCapture(elementOf(event.target)); } catch (e) {}
    };
    var onClick = function(event: VaultEvent) {
      try {
        var button = submitButton(event.target);
        if (!button || button.disabled) return;
        submitCapture(closestForm(button));
      } catch (e) {}
    };
    var onKeyDown = function(event: VaultEvent) {
      try {
        if (event.key !== "Enter" && event.keyCode !== 13) return;
        var target = elementOf(event.target);
        if (!target || lower(target.tagName) !== "input") return;
        if (lower(target.getAttribute && target.getAttribute("type")) !== "password") return;
        submitCapture(closestForm(target));
      } catch (e) {}
    };
    // host normalization with captured pristine string functions only: strip
    // one trailing root dot and re-bracket a bare IPv6 literal.
    var normalizedHostOf = function(host: string) {
      if (host.length > 1 && stringCharAt.call(host, host.length - 1) === ".") host = stringSlice.call(host, 0, -1);
      if (stringIndexOf.call(host, ":") !== -1 && stringCharAt.call(host, 0) !== "[") host = "[" + host + "]";
      return host;
    };
    var canonicalPageOrigin = function() {
      try {
        var protocol = stringReplace.call(lower(win.location && win.location.protocol), /:$/, "");
        var host = lower(win.location && win.location.hostname);
        if (!protocol || !host) return "";
        var port = String((win.location && win.location.port) || "");
        return protocol + "://" + normalizedHostOf(host) + (port ? ":" + port : "");
      } catch (e) {
        return "";
      }
    };
    var fillPasswordInput = function() {
      var current: VaultElement[] = [];
      var ordinary: VaultElement[] = [];
      var inputs = passwordInputs(win.document);
      for (var index = 0; index < inputs.length; index += 1) {
        var input = inputs[index];
        if (input.readOnly || autocompleteHas(input, "new-password")) continue;
        if (autocompleteHas(input, "current-password")) current.push(input);
        else ordinary.push(input);
      }
      if (current.length === 1) return current[0];
      if (current.length === 0 && ordinary.length === 1) return ordinary[0];
      return null;
    };
    var fillUsernameInput = function(password: VaultElement) {
      var inputs = usernameInputs(closestForm(password) || win.document);
      var buckets = usernameBucketsOf(inputs);
      if (buckets.hinted.length) return buckets.hinted[0];
      if (buckets.strong.length) return buckets.strong[0];
      if (buckets.ordinary.length === 1) return buckets.ordinary[0];
      return null;
    };
    var writeInput = function(input: VaultElement, value: string) {
      if (!inputValueDescriptor || !inputValueDescriptor.set) throw new Error("native input setter unavailable");
      inputValueDescriptor.set.call(input, value);
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
      input.dispatchEvent(new win.Event("change", { bubbles: true }));
    };
    // the fields a fill would write, or null when the page has no unique
    // target: one password input and, only when the payload carries a
    // username, one username input.
    var fillTargetsFor = function(payload: VaultFillPayload) {
      var password = fillPasswordInput();
      if (!password) return null;
      var username = typeof payload.username === "string" ? payload.username : "";
      var user = null;
      if (username) {
        user = fillUsernameInput(password);
        if (!user) return null;
      }
      return { user: user, username: username, password: password };
    };
    // The fill preconditions as one auditable chain, in exact priority order:
    // shape, then origin (a missing/empty origin is a mismatch), then password.
    // Every rejection fails closed before any field is touched.
    var fillRejection = function(payload: VaultFillPayload | null | undefined): string | null {
      if (!payload || typeof payload !== "object") return "fill-error";
      var expectedOrigin = typeof payload.origin === "string" ? lower(payload.origin) : "";
      if (!expectedOrigin || canonicalPageOrigin() !== expectedOrigin) return "origin-mismatch";
      if (typeof payload.password !== "string" || !payload.password) return "fill-error";
      return null;
    };
    var fillPayload = function(payload: VaultFillPayload) {
      try {
        var rejection = fillRejection(payload);
        if (rejection) return rejection;
        var expectedOrigin = lower(payload.origin);
        var targets = fillTargetsFor(payload);
        if (!targets) return "no-fields";
        // The native side re-checks WebKit's committed URL before dispatch;
        // this is the final in-page exact-origin check immediately before
        // writing. A mismatch fails closed without touching either field.
        if (canonicalPageOrigin() !== expectedOrigin) return "origin-mismatch";
        if (targets.user) writeInput(targets.user, targets.username);
        writeInput(targets.password, payload.password as string);
        return "filled";
      } catch (e) {
        return "fill-error";
      }
    };
    try {
      Object.defineProperty(win, "__mybroVaultFill", {
        value: fillPayload,
        configurable: false,
        writable: false,
      });
    } catch (e) {
      try { win.__mybroVaultFill = fillPayload; } catch (e2) {}
    }
    win.addEventListener("submit", onSubmit, true);
    win.addEventListener("click", onClick, true);
    win.addEventListener("keydown", onKeyDown, true);
  };
  var tries = 0;
  var boot = function() {
    if (win.nsh && win.nsh.postMessage) { install(); return; }
    if (++tries < 100 && win.setTimeout) win.setTimeout(boot, 50);
  };
  boot();
}

export const VAULT_CAPTURE_SCRIPT = `(${serializedInstallerSource(installVaultCaptureBridge)})(window);`;
