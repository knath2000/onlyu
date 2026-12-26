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
// v0.6.0: the home-feed scroll preview also uses animated WebP/AVIF thumbnails
//         (i.ytimg.com/an_webp/<id>/..., an_avif, video-preview) and preview videos wrapped in
//         a generic .html5-video-player box. Those are frozen to the static thumbnail and a
//         .html5-video-player wrapper no longer counts as the main player.
// v0.6.2 (app v0.7.0): reduced main-thread work during playback: the "Open App" pill scan is
//         scoped to the header (falling back to the document), mutation sweeps are debounced
//         to 750 ms with at most one header scan per second, the currentSrc <img> verification
//         scan is throttled to 5 s, and the observer no longer wakes on every img src change.
// v0.6.3: a mutation sweep searches only the newly added nodes for preview media; the whole
//         page is checked at most every 5 s and on navigation. A capture-phase `load` listener
//         catches a reused <img> that turns animated.
// v0.6.4 (build 72): feed previews now mount their own #movie_player inside ytm-video-preview /
//         #video-preview-portal, so a video in either is refused before the whitelist.
(function () {
  'use strict';
  var VERSION = '0.6.4';
  if (window.__onlyuCleanup) { return; }
  window.__onlyuCleanup = { version: VERSION };

  var STYLE_ID = 'onlyu-cleanup-style';
  var HIDDEN_ATTR = 'data-onlyu-hidden';

  function log(level, message) {
    try {
      var handlers = window.webkit && window.webkit.messageHandlers;
      if (handlers && handlers.onlyu) {
        handlers.onlyu.postMessage({ type: 'log', script: 'ui-cleanup', level: level, message: String(message).slice(0, 500) });
      }
    } catch (e) { /* bridge unavailable: never break the page */ }
  }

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

  function headerScope() {
    // The pill lives in the top header; scanning only that subtree keeps the sweep cheap on
    // long feeds. Fall back to the document when YouTube's header markup is not present.
    try {
      if (typeof document.querySelector === 'function') {
        var header = document.querySelector('ytm-header, #header, header, ytd-masthead, #masthead-container');
        if (header) { return header; }
      }
    } catch (e) {}
    return document;
  }

  function hideOpenAppButtons() {
    if (!document.body || !isYouTubeHost()) { return; }
    var nodes;
    try { nodes = headerScope().querySelectorAll(CLICKABLE_SELECTOR); } catch (e) { return; }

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
  var lastHideSweepAt = 0;
  function scheduleSweep() {
    if (sweepScheduled) { return; }
    sweepScheduled = true;
    setTimeout(function () {
      sweepScheduled = false;
      var now = Date.now();
      if (now - lastHideSweepAt >= 1000) {
        lastHideSweepAt = now;
        try { hideOpenAppButtons(); } catch (e) {}
      }
      try { stopThumbnailVideos(false); } catch (e) {}
    }, 750);
  }

  // ---------------------------------------------------------------------------
  // Thumbnail / preview media guard
  // ---------------------------------------------------------------------------

  // Containers that legitimately play video: the watch-page main player (the same element
  // also carries the miniplayer) and the Shorts player. A generic `.html5-video-player`
  // wrapper is NOT enough — YouTube wraps inline thumbnail previews in the same class.
  var MAIN_PLAYER_SELECTOR = '#movie_player, #shorts-player, ytm-shorts-player, ytd-shorts-player, ytd-reel-player, ytd-reel-video-renderer, ytm-reel-video-renderer';
  // Kept for documentation/debugging: these tags wrap feed thumbnails. They are NOT used as
  // an exclusion list for the main player (see isMainPlayerVideo).
  var PREVIEW_CONTAINER_SELECTOR = [
    'ytd-video-preview', '.ytd-video-preview', '#video-preview-container', '.video-preview-container',
    'ytd-moving-thumbnail-renderer', '.ytd-moving-thumbnail-renderer', 'yt-thumbnail-view-model',
    'yt-thumbnail', 'ytm-thumbnail', 'ytd-thumbnail', 'ytm-media-item', 'ytm-video-with-context-renderer',
    'ytm-compact-video-renderer', 'ytm-video-renderer', 'ytm-shorts-lockup-view-model', 'ytd-reel-item-renderer',
    'ytd-rich-item-renderer', 'ytd-video-renderer', 'ytd-grid-video-renderer', 'ytd-playlist-video-renderer',
    'yt-lockup-view-model', 'ytd-channel-video-player-renderer', '#c4-player', 'ytm-watch-card-hero-video-renderer'
  ].join(', ');
  // The mobile feed preview reuses the #movie_player id, so these two win over the whitelist.
  // Only these two: a broader exclusion list blocked the real player (v0.6.0).
  var PREVIEW_PLAYER_SELECTOR = 'ytm-video-preview, #video-preview-portal';
  var PREVIEW_ATTR = 'data-onlyu-preview';
  var PREVIEW_SRC_SELECTOR = [
    'img[src*="an_webp"]', 'img[src*="an_avif"]', 'img[src*="video-preview"]', 'img[src*="an_gif"]',
    'img[srcset*="an_webp"]', 'img[srcset*="an_avif"]', 'img[srcset*="video-preview"]',
    'source[src*="an_webp"]', 'source[src*="an_avif"]', 'source[src*="video-preview"]',
    'video[src*="an_webp"]', 'video[src*="an_avif"]', 'video[src*="video-preview"]'
  ].join(', ');
  var ANIMATED_SRC_RE = /(?:an_webp|an_avif|an_gif|video-preview)\/([A-Za-z0-9_-]{11})\//;

  function isMainPlayerVideo(video) {
    try {
      // Whitelist only: on m.youtube.com the watch page mounts #movie_player inside the same
      // renderer tags that also hold feed thumbnails, so a blacklist/exclusion check here
      // wrongly blocked the real player (device log 15:21:21).
      if (video.closest && video.closest(PREVIEW_PLAYER_SELECTOR)) { return false; }
      return !!(video.closest && video.closest(MAIN_PLAYER_SELECTOR));
    } catch (e) {
      return true; // when in doubt, do not touch the element
    }
  }

  function domPath(el) {
    var parts = [];
    var node = el;
    for (var depth = 0; depth < 4 && node && node.tagName; depth++) {
      var name = String(node.tagName).toLowerCase();
      if (node.id) { name += '#' + node.id; }
      var cls = '';
      try { cls = (node.getAttribute && node.getAttribute('class')) || ''; } catch (e) {}
      var first = cls.split(/\s+/)[0];
      if (first) { name += '.' + first; }
      parts.push(name);
      node = node.parentElement;
    }
    return parts.join(' < ');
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
      try { if (video.srcObject) { video.srcObject = null; } } catch (e) {}
      if (video.getAttribute && video.getAttribute(PREVIEW_ATTR) !== '1') {
        video.setAttribute(PREVIEW_ATTR, '1');
        log('debug', 'blocked preview video: ' + domPath(video));
      }
    } catch (e) {}
  }

  // Animated WebP/AVIF/gif "moving thumbnails" (i.ytimg.com/an_webp/<id>/...): replace the
  // animation with the regular static thumbnail for the same video id.
  function staticThumbURL(url) {
    var match = ANIMATED_SRC_RE.exec(url || '');
    if (!match) { return null; }
    return 'https://i.ytimg.com/vi/' + match[1] + '/hqdefault.jpg';
  }

  function freezeAnimatedElement(el) {
    if (!el || !el.tagName) { return; }
    var tag = String(el.tagName).toUpperCase();
    if (tag === 'SOURCE') {
      var parent = el.parentElement;
      try { el.removeAttribute('src'); el.removeAttribute('srcset'); } catch (e) {}
      if (parent) { freezeAnimatedElement(parent); }
      return;
    }
    if (tag !== 'IMG' && tag !== 'VIDEO') { return; }
    var candidate = '';
    try { candidate = el.getAttribute('src') || ''; } catch (e) {}
    if (!ANIMATED_SRC_RE.test(candidate)) {
      try { candidate = el.getAttribute('srcset') || ''; } catch (e) { candidate = ''; }
    }
    if (!ANIMATED_SRC_RE.test(candidate)) { return; }
    var staticUrl = staticThumbURL(candidate);
    if (!staticUrl) { return; }
    try {
      if (tag === 'IMG') {
        el.removeAttribute('srcset');
        el.setAttribute('src', staticUrl);
        if (el.getAttribute(PREVIEW_ATTR) !== '1') {
          el.setAttribute(PREVIEW_ATTR, '1');
          log('debug', 'froze animated thumbnail: ' + domPath(el));
        }
      } else {
        // A <video> whose source is an animated thumbnail: stop it and swap to the still image.
        try { el.pause(); } catch (e) {}
        el.removeAttribute('autoplay');
        el.removeAttribute('src');
        try { el.load(); } catch (e) {}
        if (el.getAttribute(PREVIEW_ATTR) !== '1') {
          el.setAttribute(PREVIEW_ATTR, '1');
          log('debug', 'stopped animated-thumbnail video: ' + domPath(el));
        }
      }
    } catch (e) {}
  }

  var lastFullScanAt = 0;
  var FULL_SCAN_MS = 5000;
  // Elements added since the last sweep. Past the cap, a full scan is cheaper.
  var addedNodes = [];
  var MAX_ADDED_NODES = 200;
  var addedOverflow = false;

  function noteAddedNodes(records) {
    if (!records) { return; }
    for (var r = 0; r < records.length; r++) {
      var added = records[r].addedNodes || [];
      for (var i = 0; i < added.length; i++) {
        if (!added[i] || added[i].nodeType !== 1) { continue; }
        if (addedNodes.length >= MAX_ADDED_NODES) { addedOverflow = true; return; }
        addedNodes.push(added[i]);
      }
    }
  }

  // The matches inside `root`, and `root` itself when it matches.
  function matchesIn(root, selector) {
    var out = [];
    try {
      if (root.matches && root.matches(selector)) { out.push(root); }
      if (root.querySelectorAll) {
        var found = root.querySelectorAll(selector);
        for (var i = 0; i < found.length; i++) { out.push(found[i]); }
      }
    } catch (e) {}
    return out;
  }

  function scanForPreviews(root) {
    var videos = matchesIn(root, 'video');
    for (var i = 0; i < videos.length; i++) { stopThumbnailVideo(videos[i]); }
    var animated = matchesIn(root, PREVIEW_SRC_SELECTOR);
    for (var j = 0; j < animated.length; j++) { freezeAnimatedElement(animated[j]); }
  }

  // currentSrc is checked too: srcset selection can differ from the src attribute.
  function freezeIfShowingAnimation(img) {
    var current = '';
    try { current = (img.currentSrc || img.src || ''); } catch (e) { current = ''; }
    if (current && ANIMATED_SRC_RE.test(current)) { freezeAnimatedElement(img); }
  }

  function stopThumbnailVideos(forceFullScan) {
    if (!isYouTubeHost() || !document.querySelectorAll) { return; }
    var pending = addedNodes;
    var overflow = addedOverflow;
    addedNodes = [];
    addedOverflow = false;
    // Walking the whole feed is expensive, so it runs at most every 5 s (and on the
    // initial/navigation apply); in between only new nodes are searched.
    var now = Date.now();
    if (!forceFullScan && !overflow && now - lastFullScanAt < FULL_SCAN_MS) {
      for (var n = 0; n < pending.length; n++) { scanForPreviews(pending[n]); }
      return;
    }
    lastFullScanAt = now;
    var videos;
    try { videos = document.querySelectorAll('video'); } catch (e) { videos = []; }
    for (var i = 0; i < videos.length; i++) {
      stopThumbnailVideo(videos[i]);
    }
    var animated;
    try { animated = document.querySelectorAll(PREVIEW_SRC_SELECTOR); } catch (e) { animated = []; }
    for (var j = 0; j < animated.length; j++) {
      freezeAnimatedElement(animated[j]);
    }
    var images;
    try { images = document.querySelectorAll('img'); } catch (e) { images = []; }
    for (var k = 0; k < images.length; k++) { freezeIfShowingAnimation(images[k]); }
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

  // A recycled <img> that turns animated adds no node; its load event does fire.
  try {
    document.addEventListener('load', function (event) {
      var target = event && event.target;
      if (target && target.tagName === 'IMG' && isYouTubeHost()) { freezeIfShowingAnimation(target); }
    }, true);
  } catch (e) {}

  function apply() {
    // Never touch accounts.google.com or any non-YouTube page.
    if (!isYouTubeHost()) { return; }
    installStyle();
    applyDark();
    lastHideSweepAt = Date.now();
    hideOpenAppButtons();
    stopThumbnailVideos(true);
    scheduleSweep();
  }

  apply();
  document.addEventListener('yt-navigate-finish', apply, true);
  document.addEventListener('yt-page-data-updated', apply, true);

  // YouTube re-renders its header on SPA navigation and rewrites <html> attributes; watch both.
  // Do not watch img `src`/`srcset`: feed scrolling changes them constantly; new nodes arrive
  // via childList, and reused images are caught by the load listener and the 5 s full scan.
  try {
    var root = document.documentElement || document;
    var observer = new MutationObserver(function (records) {
      if (!isYouTubeHost()) { return; }
      noteAddedNodes(records);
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
