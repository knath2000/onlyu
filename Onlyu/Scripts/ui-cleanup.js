// Onlyu — ui-cleanup.js
// Injection: document end, all frames, page world.
// Spec: docs/USERSCRIPTS.md §4.
//
// Phase 1: hide "Open in YouTube app" smart banners/interstitials and force the dark theme.
// Phase 2: backup selectors for leftover ad containers in feed/search/watch-next (the main
// ad blocking is response pruning in adblock.js). Shorts hiding and settings come in Phase 6.
(function () {
  'use strict';
  var VERSION = '0.3.0';
  if (window.__onlyuCleanup) { return; }
  window.__onlyuCleanup = { version: VERSION };

  var STYLE_ID = 'onlyu-cleanup-style';

  // Candidate selectors collected from YouTube's mobile web builds. Verify and prune them
  // on the device with Safari Web Inspector (docs/SETUP.md#debugging-with-web-inspector).
  // These are hide rules only, so an unknown selector is harmless.
  var HIDE_CSS = [
    /* "Open in YouTube app" smart banners and interstitials */
    'ytm-smart-app-banner',
    'ytd-smart-app-banner-renderer',
    'smart-app-banner',
    '#smartbanner',
    '.smart-app-banner',
    /* App-promo shelves / mealbar promos */
    'ytm-promo-shelf-renderer',
    'ytd-mealbar-promo-renderer',
    /* Leftover ad containers (backup to adblock.js response pruning) */
    'ytd-ad-slot-renderer',
    'ytd-companion-slot-renderer',
    'ytd-promoted-sparkles-web-renderer',
    'ytd-display-ad-renderer',
    'ytd-promoted-video-renderer',
    'ytd-in-feed-ad-layout-renderer',
    'ytm-companion-slot',
    'ytm-companion-slot-renderer',
    'ytm-ad-slot-renderer',
    'ytm-promoted-video-renderer'
  ].join(', ') + ' { display: none !important; }';

  // The native shell forces dark appearance, so prefers-color-scheme is already dark.
  // This closes the gap for YouTube's web components, which key off <html dark>.
  var DARK_CSS = 'html { color-scheme: dark !important; }';

  function isYouTubeHost() {
    var host = location.hostname;
    return host === 'youtube.com' || /\.youtube\.com$/.test(host) || host === 'youtu.be';
  }

  function installStyle() {
    if (document.getElementById(STYLE_ID)) { return; }
    var style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = HIDE_CSS + '\n' + DARK_CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  function applyDark() {
    try { document.documentElement.setAttribute('dark', ''); } catch (e) {}
  }

  function apply() {
    // Never touch accounts.google.com or any non-YouTube page.
    if (!isYouTubeHost()) { return; }
    installStyle();
    applyDark();
  }

  apply();
  document.addEventListener('yt-navigate-finish', apply, true);
  document.addEventListener('yt-page-data-updated', apply, true);

  // Re-apply if YouTube rewrites the <html> attributes (e.g. after an SPA navigation).
  try {
    new MutationObserver(function () {
      if (isYouTubeHost() && !document.documentElement.hasAttribute('dark')) { applyDark(); }
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['dark'] });
  } catch (e) {}

  try {
    var handlers = window.webkit && window.webkit.messageHandlers;
    if (handlers && handlers.onlyu) {
      handlers.onlyu.postMessage({ type: 'scriptInstalled', script: 'ui-cleanup', version: VERSION });
    }
  } catch (e) { /* bridge unavailable: never break the page */ }
})();
