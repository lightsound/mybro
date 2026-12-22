// live webview refs by tab id, in a leaf module so the close-flow state
// machine can reach them without a viewport/closeflow module cycle. the
// viewport keeps re-exporting this map for its existing callers.
import type { MyBroWebViewPopupWindow, MyBroWebViewRef } from "./panels/mybro-webview";

export const webRefs = new Map<string, MyBroWebViewRef>();

// synchronous commit signal for the extension-facing tab model. reactive
// unmount is too late: JS/native ownership can keep the removed component
// alive, while deleting its row also prevents a final prop update from landing.
// Interaction-state capture is explicit opt-in per teardown path: window
// destruction shares this signal but is not a wake/reopen history source.
export function signalBrowserClose(id: string, captureInteractionState = false) {
  try {
    webRefs.get(id)?.browserClose(captureInteractionState ? { interactionStateKey: id } : undefined);
  } catch {
    // a dead or already-unmounted webview cannot carry the signal; native Drop
    // remains the backstop and close bookkeeping must never throw because of it
  }
}

export type PopupWindowDiagnosticListener = (tabId: string, event: MyBroWebViewPopupWindow) => void;

let popupWindowDiagnosticListener: PopupWindowDiagnosticListener | null = null;

// Popup windows are independent native windows outside the NSH surface tree.
// Production leaves this listener unset; the real-machine harness uses it to
// observe lifecycle/focus evidence without making popups browser-shell tabs.
export function setPopupWindowDiagnosticListener(listener: PopupWindowDiagnosticListener | null) {
  popupWindowDiagnosticListener = listener;
}

export function reportPopupWindowDiagnostic(tabId: string, event: MyBroWebViewPopupWindow) {
  try {
    popupWindowDiagnosticListener?.(tabId, event);
  } catch {
    // diagnostics must never affect page or browser lifecycle
  }
}
