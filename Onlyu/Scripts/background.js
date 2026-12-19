// Onlyu — background.js
// Injection: document start, all frames, page world.
// Spec: docs/USERSCRIPTS.md §2.
//
// Phase 0 placeholder: announces itself over the bridge. The visibility spoof,
// lifecycle-event swallowing, pause safety net and window.__onlyuBg.resume() land in Phase 3.
(function () {
  'use strict';
  var VERSION = '0.1.0';
  if (window.__onlyuBg) { return; }
  window.__onlyuBg = { version: VERSION };
  try {
    var handlers = window.webkit && window.webkit.messageHandlers;
    if (handlers && handlers.onlyu) {
      handlers.onlyu.postMessage({ type: 'scriptInstalled', script: 'background', version: VERSION });
    }
  } catch (e) { /* bridge unavailable: never break the page */ }
})();
