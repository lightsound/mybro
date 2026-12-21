// Content-entry shim: runs after mybro-shim-core.js in content-script
// isolated worlds. The core owns the content-port bridge; this entry is the
// explicit injection marker that distinguishes that world in probe evidence.
(function () {
  'use strict';
  if (!globalThis.__mybroShimCore) return;
  globalThis.__mybroShimCore.contentEntry = true;
})();
