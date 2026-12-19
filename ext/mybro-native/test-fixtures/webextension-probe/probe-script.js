// WAR page-world script probe: prove execution by writing into the shared DOM.
try {
  document.documentElement.dataset.probeScriptRan = "yes";
  document.documentElement.dataset.probeScriptSrc = document.currentScript && document.currentScript.src ? document.currentScript.src : "no-currentScript";
} catch (error) {
  // a failing probe must not take the page down with it
}
