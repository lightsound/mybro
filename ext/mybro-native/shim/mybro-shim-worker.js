// Worker-entry shim: runs after mybro-shim-core.js in the background
// service worker, before the vendor worker. Worker-only concerns land in
// later milestones (lifetime keep-alive is M5); the core already provides
// the channel client and patching.
(function () {
  'use strict';
  if (!globalThis.__mybroShimCore) return;
  globalThis.__mybroShimCore.workerEntry = true;
})();
