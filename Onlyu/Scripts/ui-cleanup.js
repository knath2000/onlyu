// Onlyu — ui-cleanup.js
// Injection: document end, all frames, page world.
// Spec: docs/USERSCRIPTS.md §4.
//
// Phase 0 placeholder: announces itself over the bridge. The injected stylesheet
// (open-in-app banners, leftover ad containers, optional Shorts hiding) lands in Phase 1/2.
(function () {
  'use strict';
  var VERSION = '0.1.0';
  if (window.__onlyuCleanup) { return; }
  window.__onlyuCleanup = { version: VERSION };
  try {
    var handlers = window.webkit && window.webkit.messageHandlers;
    if (handlers && handlers.onlyu) {
      handlers.onlyu.postMessage({ type: 'scriptInstalled', script: 'ui-cleanup', version: VERSION });
    }
  } catch (e) { /* bridge unavailable: never break the page */ }
})();
