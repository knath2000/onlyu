// Onlyu — queue-bridge.js
// Injection: document end, all frames, page world.
// Spec: docs/USERSCRIPTS.md §5.
//
// Phase 0 placeholder: announces itself over the bridge. Video event tracking,
// player state messages and window.__onlyuQueue land in Phase 5.
(function () {
  'use strict';
  var VERSION = '0.1.0';
  if (window.__onlyuQueue) { return; }
  window.__onlyuQueue = { version: VERSION };
  try {
    var handlers = window.webkit && window.webkit.messageHandlers;
    if (handlers && handlers.onlyu) {
      handlers.onlyu.postMessage({ type: 'scriptInstalled', script: 'queue-bridge', version: VERSION });
    }
  } catch (e) { /* bridge unavailable: never break the page */ }
})();
