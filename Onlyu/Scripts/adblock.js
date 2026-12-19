// Onlyu — adblock.js
// Injection: document start, all frames, page world.
// Spec: docs/USERSCRIPTS.md §1.
//
// Phase 0 placeholder: announces itself over the bridge. The response-pruning hooks
// (fetch / XHR / JSON.parse / ytInitialPlayerResponse / ytInitialData), enforcement-dialog
// handling and stats land in Phase 2.
(function () {
  'use strict';
  var VERSION = '0.1.0';
  if (window.__onlyuAds) { return; }
  window.__onlyuAds = { version: VERSION };
  try {
    var handlers = window.webkit && window.webkit.messageHandlers;
    if (handlers && handlers.onlyu) {
      handlers.onlyu.postMessage({ type: 'scriptInstalled', script: 'adblock', version: VERSION });
    }
  } catch (e) { /* bridge unavailable: never break the page */ }
})();
