// Worker-entry shim: runs after mybro-shim-core.js in the background
// service worker, before the vendor worker. Worker-only concerns land in
// later milestones (lifetime keep-alive is M5); the core already provides
// the channel client and patching.
(function () {
  'use strict';
  if (!globalThis.__mybroShimCore) return;
  globalThis.__mybroShimCore.workerEntry = true;

  // Worker errors otherwise reach the context census only as WebKit's
  // cross-origin-erased "TypeError: Script error". Report the exact object
  // over the shim channel; the channel is fixture-visible but not persisted.
  // This is error-path diagnostics only — no happy-path traffic or keepalive.
  function reportWorkerError(kind, error, extra) {
    try {
      const detail = extra || {};
      detail.kind = kind;
      detail.error = String(error && error.stack || error);
      globalThis.__mybroShimCore.call('mybro', 'echo', detail).catch(function () {});
    } catch (_) { /* diagnostics never take the worker down */ }
  }
  globalThis.addEventListener('error', function (event) {
    reportWorkerError('worker-error-event', event.error || event.message, {
      filename: event.filename || '',
      lineno: event.lineno || 0,
      colno: event.colno || 0,
    });
  });
  globalThis.addEventListener('unhandledrejection', function (event) {
    reportWorkerError('worker-unhandled-rejection', event.reason, {});
  });
})();
