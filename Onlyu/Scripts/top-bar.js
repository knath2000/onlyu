// Onlyu — top-bar.js
// Injection: document end, top YouTube frame only, browse role.
// Spec: docs/USERSCRIPTS.md §8d.
//
// Reports whether YouTube's header shows, and its mode. YouTube slides it away on scroll by adding the class
// `out`. Native then swaps the solid color behind the status bar for a blur over the feed
// (`BrowseTopView`); the page can't draw there, because WebKit clips fixed elements to the area
// below the status bar.
(function () {
  'use strict';
  var VERSION = '0.1.0';
  if (window.__onlyuTopBar) { return; }

  function post(payload) {
    try {
      var handlers = window.webkit && window.webkit.messageHandlers;
      if (handlers && handlers.onlyu) { handlers.onlyu.postMessage(payload); }
    } catch (e) { /* bridge unavailable: never break the page */ }
  }

  // Rests while this web view is covered (page-idle.js).
  function every(fn, ms) {
    var page = window.__onlyuPage;
    if (page && typeof page.every === 'function') { page.every(fn, ms); } else { setInterval(fn, ms); }
  }

  var host = '';
  try { host = String(location.hostname || ''); } catch (e) {}
  if (window.__onlyuRole !== 'browse' || !/(^|\.)youtube\.com$/.test(host)) {
    post({ type: 'scriptInstalled', script: 'top-bar', version: VERSION });
    return;
  }

  var header = null;
  var observer = null;
  var last = null;

  function report() {
    // No header: keep the solid color.
    var visible = !(header && header.classList.contains('out'));
    // YouTube's own name for the page kind; its header color differs for `searching` and `shorts`.
    var bar = header && header.querySelector('[data-mode]');
    var mode = (bar && bar.getAttribute('data-mode')) || '';
    var key = visible + '|' + mode;
    if (key === last) { return; }
    last = key;
    post({ type: 'topBar', visible: visible, mode: mode });
  }

  // YouTube can replace the header element, so look for it again now and then.
  function refresh() {
    try {
      var found = document.getElementById('header-bar');
      if (found !== header) {
        if (observer) { observer.disconnect(); }
        observer = null;
        header = found;
        if (header) {
          observer = new MutationObserver(report);
          observer.observe(header, { attributes: true, attributeFilter: ['class', 'data-mode'], subtree: true });
        }
      }
      report();
    } catch (e) {}
  }

  window.__onlyuTopBar = { version: VERSION, refresh: refresh };
  refresh();
  every(refresh, 1000);
  document.addEventListener('yt-navigate-finish', refresh, true);

  post({ type: 'scriptInstalled', script: 'top-bar', version: VERSION });
})();
