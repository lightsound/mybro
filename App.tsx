// mybro — a malleable browser. Root composition: bootstrap, application menu, window registry.
import { mount, effect } from "nsh";
import { Window, Menu, Application } from "nsh/desktop";
import {
  booted, bootstrap, closedStack, focusedActiveTabId, reopenClosedTab, startAutoSleep, tabIdOf,
} from "./src/store";
import { findBar, openCommandBar } from "./src/ui";
import {
  BrowserWindow, closeActiveOrSleep, fillPasswordFocused, focusAddressBarActive, focusedTabIncognito, focusedTabKey, webCommand, zoomFocusedTab,
} from "./src/browser-window";
import { handleQuitRequest } from "./src/closeflow";
import { initExtensionTabCreation } from "./src/extensions";
import { saveNow } from "./src/persist";
import {
  closeTabMenuShortcut, focusedBrowserWindowId, noteBrowserWindowFocused, reconcileTabOwners, setBrowserWindowRef,
  suppressImplicitMainBrowserWindow, targetWindowId, windowModels,
} from "./src/windows";
import {
  closeBrowserWindow, handleApplicationReopen, mainBrowserWindowOpen, openNewBrowserWindow,
  openRestoredBrowserWindows,
} from "./src/window-lifecycle";

const MAIN_WINDOW_ID = "main";

Application.setQuitMode("explicit");
suppressImplicitMainBrowserWindow();
initExtensionTabCreation();

function App() {
  // application menu: the macOS menu bar, whose shortcuts work app-wide.
  // reactive — the reopen item dims when there is nothing to reopen.
  effect(() => {
    const menuTargetWindowId = targetWindowId();
    const closeTabShortcut = closeTabMenuShortcut(focusedBrowserWindowId());
    Menu.setApplicationMenu([
      {
        label: "File",
        submenu: [
          { label: "New Window", shortcut: "mod+n", disabled: !booted(), onSelect: () => openNewBrowserWindow() },
          { label: "New Tab", shortcut: "mod+t", onSelect: () => openCommandBar(targetWindowId()) },
          { label: "New Private Tab", shortcut: "mod+shift+n", onSelect: () => openCommandBar(targetWindowId(), { incognito: true }) },
          { type: "separator" },
          {
            label: "Reopen Closed Tab",
            shortcut: "mod+shift+t",
            disabled: closedStack().length === 0,
            onSelect: () => reopenClosedTab(targetWindowId()),
          },
          { type: "separator" },
          {
            label: "Close Tab",
            ...(closeTabShortcut ? { shortcut: closeTabShortcut } : {}),
            disabled: !focusedTabKey(menuTargetWindowId),
            onSelect: () => closeActiveOrSleep(targetWindowId()),
          },
          { label: "Close Window", role: "close", shortcut: "mod+shift+w" },
        ],
      },
      {
        label: "Edit",
        submenu: [
          { role: "undo" },
          { role: "redo" },
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "selectAll" },
          { type: "separator" },
          {
            label: "Find…",
            shortcut: "mod+f",
            disabled: !focusedTabKey(menuTargetWindowId),
            onSelect: () => {
              const key = focusedTabKey(targetWindowId());
              const id = key ? tabIdOf(key) : null;
              if (id) findBar.set({ tabId: id, open: true });
            },
          },
          { type: "separator" },
          {
            label: "Fill Password",
            shortcut: "mod+shift+p",
            disabled: !focusedTabKey(menuTargetWindowId) || focusedTabIncognito(menuTargetWindowId),
            onSelect: () => fillPasswordFocused(targetWindowId()),
          },
        ],
      },
      {
        label: "View",
        submenu: [
          { label: "Back", shortcut: "mod+[", disabled: !focusedTabKey(menuTargetWindowId), onSelect: () => webCommand(targetWindowId(), "back") },
          { label: "Forward", shortcut: "mod+]", disabled: !focusedTabKey(menuTargetWindowId), onSelect: () => webCommand(targetWindowId(), "forward") },
          { type: "separator" },
          { label: "Reload", shortcut: "mod+r", disabled: !focusedTabKey(menuTargetWindowId), onSelect: () => webCommand(targetWindowId(), "reload") },
          { type: "separator" },
          { label: "Zoom In", shortcut: "mod+plus", disabled: !focusedTabKey(menuTargetWindowId), onSelect: () => zoomFocusedTab(targetWindowId(), "in") },
          { label: "Zoom Out", shortcut: "mod+minus", disabled: !focusedTabKey(menuTargetWindowId), onSelect: () => zoomFocusedTab(targetWindowId(), "out") },
          { label: "Reset Zoom", shortcut: "mod+0", disabled: !focusedTabKey(menuTargetWindowId), onSelect: () => zoomFocusedTab(targetWindowId(), "reset") },
          { type: "separator" },
          { label: "Focus Address Bar", shortcut: "mod+l", disabled: !focusedActiveTabId(menuTargetWindowId), onSelect: () => focusAddressBarActive(targetWindowId()) },
        ],
      },
      {
        label: "Window",
        submenu: [
          { role: "minimize" },
          { role: "zoom" },
          { type: "separator" },
          { role: "toggleFullScreen" },
        ],
      },
    ]);
  });

  // macOS Dock menu: process-wide window creation entries, without key
  // equivalents because the application menu owns those shortcuts.
  effect(() => {
    const dockTargetWindowId = targetWindowId();
    const dockTargetRegistered = windowModels()[dockTargetWindowId] != null;
    const ready = booted();
    Menu.setDockMenu([
      { label: "New Window", disabled: !ready, onSelect: () => openNewBrowserWindow() },
      {
        label: "New Tab",
        disabled: !ready || !dockTargetRegistered,
        onSelect: () => openCommandBar(targetWindowId()),
      },
      {
        label: "New Private Tab",
        disabled: !ready || !dockTargetRegistered,
        onSelect: () => openCommandBar(targetWindowId(), { incognito: true }),
      },
    ]);
  });

  // application quit interception: batch-probe every awake live document
  // before the quit proceeds. repeated quit requests coalesce inside closeflow.
  effect(() => {
    return Application.on("quitRequest", () => {
      handleQuitRequest(
        () => {
          saveNow();
          Application.quit();
        },
        () => Application.cancelQuitRequest(),
      );
    });
  });

  effect(() => {
    return Application.on("quit", () => saveNow());
  });

  effect(() => {
    return Application.on("reopen", () => handleApplicationReopen());
  });

  // ownership is a registry-wide invariant spanning every browser window model.
  effect(() => {
    if (!booted()) return;
    reconcileTabOwners();
  });

  return (
    <Window
      id="main"
      title="MyBro"
      open={mainBrowserWindowOpen()}
      defaultSize={{ width: 1680, height: 1050 }}
      titleBar={{ style: "hidden" }}
      restoreBounds
      closeOnPress={false}
      onOpenChange={(event) => { if (!event.open) mainBrowserWindowOpen.set(false); }}
      onClosePress={() => closeBrowserWindow(MAIN_WINDOW_ID)}
      ref={(ref) => setBrowserWindowRef(MAIN_WINDOW_ID, ref)}
      onFocusChange={(event) => { if (event.focused) noteBrowserWindowFocused(MAIN_WINDOW_ID); }}
    >
      {mainBrowserWindowOpen() ? <BrowserWindow windowId={MAIN_WINDOW_ID} /> : null}
    </Window>
  );
}

bootstrap().then((restoredWindows) => {
  openRestoredBrowserWindows(restoredWindows);
  startAutoSleep();
});

mount(() => <App />);
