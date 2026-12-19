// Onlyu — ui-cleanup.js
// Injection: document end, all frames, page world.
// Spec: docs/USERSCRIPTS.md §4.
//
// Phase 1: hide "Open in YouTube app" banners and force the dark theme.
// Phase 2: backup selectors for leftover ad containers.
// v0.4.0: hide the "Open App" pill button in the header. It has no stable tag or class, so it
//         is located by its visible text / aria-label near the top of the page and marked
//         with data-onlyu-hidden="1".
// v0.5.0: never let thumbnails / feed previews play video. Only the main player's video may
//         play; every other <video> is refused synchronously, paused on a play event, and
//         swept back to a paused first frame.
(function () {
  'use strict';
  var VERSION = '0.5.0';
  if (window.__onlyuCleanup) { return; }
  window.__onlyuCleanup = { version: VERSION };

  var STYLE_ID = 'onlyu-cleanup-style';
  var HIDDEN_ATTR = 'data-onlyu-hidden';

  // Candidate selectors collected from YouTube's mobile web builds. Verify and prune them
  // on the device with Safari Web Inspector (docs/SETUP.md#debugging-with-web-inspector).
  // These are hide rules only, so an unknown selector is harmless.
  var HIDE_SELECTORS = [
    /* "Open in YouTube app" smart banners and interstitials */
    'ytm-smart-app-banner',
    'ytm-smart-app-banner-renderer',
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
  ];
  var HIDE_CSS = HIDE_SELECTORS.join(', ') + ', [' + HIDDEN_ATTR + '="1"] { display: none !important; }';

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

  // ---------------------------------------------------------------------------
  // "Open App" pill button hider
  // ---------------------------------------------------------------------------

  var CLICKABLE_SELECTOR = 'a, button, yt-button-renderer, yt-button-shape, tp-yt-paper-button, [role="button"]';
  var OPEN_APP_TEXT_RE = /^(open|get)\s+(in\s+)?(the\s+)?(youtube\s+)?app$/i;
  var OPEN_APP_ARIA_RE = /open\s+(in\s+)?(the\s+)?(youtube\s+)?app$/i;
  var MAX_TEXT_LENGTH = 24;
  var TOP_BAR_MAX_TOP = 160;       // px from the top of the web view: header area only
  var MAX_BUTTON_WIDTH = 260;      // px: a pill button, never a content card
  var MAX_BUTTON_HEIGHT = 90;

  function matchOpenApp(el) {
    var aria = '';
    var text = '';
    try {
      aria = (el.getAttribute && el.getAttribute('aria-label')) || '';
      if (aria && OPEN_APP_ARIA_RE.test(aria)) { return true; }
      text = (el.textContent || '').replace(/\s+/g, ' ').trim();
    } catch (e) {
      return false;
    }
    if (!text || text.length > MAX_TEXT_LENGTH) { return false; }
    return OPEN_APP_TEXT_RE.test(text);
  }

  function hideOpenAppButtons() {
    if (!document.body || !isYouTubeHost()) { return; }
    var nodes;
    try { nodes = document.querySelectorAll(CLICKABLE_SELECTOR); } catch (e) { return; }

    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      try {
        if (el.getAttribute && el.getAttribute(HIDDEN_ATTR) === '1') { continue; }
        if (!matchOpenApp(el)) { continue; }

        var rects = el.getClientRects ? el.getClientRects() : null;
        if (!rects || rects.length === 0) { continue; }
        var rect = el.getBoundingClientRect();
        if (rect.top < -10 || rect.top >= TOP_BAR_MAX_TOP) { continue; }
        if (rect.width <= 0 || rect.width >= MAX_BUTTON_WIDTH || rect.height <= 0 || rect.height >= MAX_BUTTON_HEIGHT) { continue; }

        el.setAttribute(HIDDEN_ATTR, '1');

        // Hide small button wrappers around the matched element too, so no pill background or
        // padding is left behind. Never walk into the header itself.
        var parent = el.parentElement;
        for (var depth = 0; depth < 3 && parent; depth++) {
          if (parent === document.body || parent === document.documentElement) { break; }
          var tag = (parent.tagName || '').toUpperCase();
          if (!/BUTTON/.test(tag)) { break; }
          var prect = parent.getBoundingClientRect();
          if (prect.width > MAX_BUTTON_WIDTH || prect.height > MAX_BUTTON_HEIGHT) { break; }
          parent.setAttribute(HIDDEN_ATTR, '1');
          parent = parent.parentElement;
        }
      } catch (e) {}
    }
  }

  var sweepScheduled = false;
  function scheduleSweep() {
    if (sweepScheduled) { return; }
    sweepScheduled = true;
    setTimeout(function () {
      sweepScheduled = false;
      try { hideOpenAppButtons(); } catch (e) {}
      try { stopThumbnailVideos(); } catch (e) {}
    }, 400);
  }

  // ---------------------------------------------------------------------------
  // Thumbnail / preview video guard
  // ---------------------------------------------------------------------------

  // Containers that legitimately play video: the watch-page main player (also carries the
  // miniplayer) and the Shorts player. Anything else is a thumbnail / inline preview.
  var MAIN_PLAYER_SELECTOR = '#movie_player, .html5-video-player, #shorts-player, ytm-shorts-player, ytd-reel-video-renderer';
  var PREVIEW_ATTR = 'data-onlyu-preview';

  function isMainPlayerVideo(video) {
    try {
      if (video.classList && video.classList.contains('html5-main-video')) { return true; }
      return !!(video.closest && video.closest(MAIN_PLAYER_SELECTOR));
    } catch (e) {
      return true; // when in doubt, do not touch the element
    }
  }

  function stopThumbnailVideo(video) {
    if (!video || video.tagName !== 'VIDEO') { return; }
    if (isMainPlayerVideo(video)) { return; }
    try {
      if (!video.paused) { video.pause(); }
      if (video.autoplay) { video.autoplay = false; }
      try { video.removeAttribute('autoplay'); } catch (e) {}
      if (video.loop) { video.loop = false; }
      if (!video.muted) { video.muted = true; }
      if (video.currentTime > 0.05) { try { video.currentTime = 0; } catch (e) {} }
      if (video.getAttribute && video.getAttribute(PREVIEW_ATTR) !== '1') {
        video.setAttribute(PREVIEW_ATTR, '1');
      }
    } catch (e) {}
  }

  function stopThumbnailVideos() {
    if (!isYouTubeHost() || !document.querySelectorAll) { return; }
    var nodes;
    try { nodes = document.querySelectorAll('video'); } catch (e) { return; }
    for (var i = 0; i < nodes.length; i++) {
      stopThumbnailVideo(nodes[i]);
    }
  }

  // 1. Synchronous refusal: YouTube's own code calls video.play() on preview clips. Refuse
  //    for anything that is not the main player and report success so callers stay quiet.
  try {
    var mediaProto = window.HTMLMediaElement && HTMLMediaElement.prototype;
    if (mediaProto && typeof mediaProto.play === 'function' && !mediaProto.__onlyuPlayGuarded) {
      var originalPlay = mediaProto.play;
      mediaProto.play = function () {
        if (this && this.tagName === 'VIDEO' && !isMainPlayerVideo(this)) {
          stopThumbnailVideo(this);
          return Promise.resolve();
        }
        return originalPlay.apply(this, arguments);
      };
      try { mediaProto.__onlyuPlayGuarded = true; } catch (e) {}
    }
  } catch (e) {}

  // 2. If a preview video starts playing through any other path, pause it immediately.
  try {
    document.addEventListener('play', function (event) {
      var target = event && event.target;
      if (target && target.tagName === 'VIDEO') { stopThumbnailVideo(target); }
    }, true);
  } catch (e) {}

  function apply() {
    // Never touch accounts.google.com or any non-YouTube page.
    if (!isYouTubeHost()) { return; }
    installStyle();
    applyDark();
    hideOpenAppButtons();
    stopThumbnailVideos();
    scheduleSweep();
  }

  apply();
  document.addEventListener('yt-navigate-finish', apply, true);
  document.addEventListener('yt-page-data-updated', apply, true);

  // YouTube re-renders its header on SPA navigation and rewrites <html> attributes; watch both.
  try {
    var root = document.documentElement || document;
    var observer = new MutationObserver(function () {
      if (!isYouTubeHost()) { return; }
      if (!document.documentElement.hasAttribute('dark')) { applyDark(); }
      scheduleSweep();
    });
    observer.observe(root, { attributes: true, attributeFilter: ['dark'] });
    observer.observe(root, { childList: true, subtree: true });
  } catch (e) {}

  try {
    var handlers = window.webkit && window.webkit.messageHandlers;
    if (handlers && handlers.onlyu) {
      handlers.onlyu.postMessage({ type: 'scriptInstalled', script: 'ui-cleanup', version: VERSION });
    }
  } catch (e) { /* bridge unavailable: never break the page */ }
})();
