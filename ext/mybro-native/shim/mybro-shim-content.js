// Content-entry shim: runs after mybro-shim-core.js in content-script
// isolated worlds. Content-script concerns land in later milestones.
(function () {
  'use strict';
  if (!globalThis.__mybroShimCore) return;
  globalThis.__mybroShimCore.contentEntry = true;
})();
