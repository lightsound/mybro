// Page-entry shim: runs after mybro-shim-core.js in extension document
// contexts (popup, options, offscreen, sandbox pages). Page-only concerns
// land in later milestones (popup layout is M4).
(function () {
  'use strict';
  if (!globalThis.__mybroShimCore) return;
  globalThis.__mybroShimCore.pageEntry = true;
})();
