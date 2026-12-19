// Onlyu — fullscreen.js
// Injection: document start, all frames, page world.
// Spec: docs/USERSCRIPTS.md §3.
//
// Phase 0 placeholder: announces itself over the bridge. Fullscreen restoration
// (requestFullscreen -> video.webkitEnterFullscreen()) and window.__onlyuFs land in Phase 4.
(function () {
  'use strict';
  var VERSION = '0.1.0';
  if (window.__onlyuFs) { return; }
  window.__onlyuFs = { version: VERSION };
  try {
    var handlers = window.webkit && window.webkit.messageHandlers;
    if (handlers && handlers.onlyu) {
      handlers.onlyu.postMessage({ type: 'scriptInstalled', script: 'fullscreen', version: VERSION });
    }
  } catch (e) { /* bridge unavailable: never break the page */ }
})();
