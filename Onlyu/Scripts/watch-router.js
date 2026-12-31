// Onlyu — watch-router.js
// Injection: document end, top YouTube frame only.
// Spec: docs/USERSCRIPTS.md §8.
//
// Connects the two web views of Stage 2 to the native shell:
//  - browse role (`window.__onlyuRole === "browse"`): a tap on a /watch link (thumbnail, search
//    result, channel video, …) is swallowed and posted as `openWatch`; the browse page is never
//    navigated, so the home feed keeps its DOM and scroll position behind the video.
//  - watch role (`window.__onlyuRole === "watch"`): the watch page's own back button posts
//    `watchExit` so native dismisses the watch web view (the watch page was loaded directly,
//    so its browser history has nowhere useful to go back to).
(function () {
  'use strict';

  var VERSION = '0.4.0';
  var SCRIPT = 'watch-router';

  function post(payload) {
    try {
      var handlers = window.webkit && window.webkit.messageHandlers;
      if (handlers && handlers.onlyu) { handlers.onlyu.postMessage(payload); }
    } catch (e) { /* bridge unavailable: never break the page */ }
  }

  function log(level, message) {
    post({ type: 'log', script: SCRIPT, level: level, message: String(message).slice(0, 500) });
  }

  if (window.__onlyuRouter) { return; }

  var HOST_RE = /(^|\.)youtube\.com$|(^|\.)youtube-nocookie\.com$|^youtu\.be$/;
  function onYouTubeHost() {
    try { return HOST_RE.test(location.hostname); } catch (e) { return false; }
  }

  var isTopFrame = false;
  try { isTopFrame = window.top === window; } catch (e) { isTopFrame = false; }

  if (!onYouTubeHost() || !isTopFrame) {
    post({ type: 'scriptInstalled', script: SCRIPT, version: VERSION });
    return;
  }

  var role = String(window.__onlyuRole || 'browse');
  // Fallback when the native bootstrap is missing: a watch URL behaves as the watch view.
  if (!window.__onlyuRole) {
    try { role = /^\/(watch|shorts)\b/.test(String(location.pathname || '')) ? 'watch' : 'browse'; } catch (e) { role = 'browse'; }
  }

  function parseHref(anchor) {
    try {
      var raw = String(anchor.getAttribute('href') || '').trim();
      if (!raw || raw.charAt(0) === '#') { return null; }
      var url = new URL(raw, location.href);
      if (url.hostname !== location.hostname) { return null; }
      return url;
    } catch (e) { return null; }
  }

  // ===========================================================================
  // Browse role: intercept /watch link taps → native opens the watch web view
  // ===========================================================================

  function onBrowseClick(event) {
    if (role !== 'browse') { return; }
    var target = event && event.target;
    var anchor = null;
    try {
      if (target && target.closest) { anchor = target.closest('a[href]'); }
      else {
        var n = target;
        while (n && n.nodeType === 1 && !anchor) {
          if (String(n.tagName || '').toUpperCase() === 'A' && n.getAttribute && n.getAttribute('href')) { anchor = n; }
          n = n.parentElement;
        }
      }
    } catch (e) { anchor = null; }
    if (!anchor) { return; }
    var url = parseHref(anchor);
    if (!url) { return; }
    if (url.pathname !== '/watch') { return; }
    var videoId = '';
    try { videoId = url.searchParams.get('v') || ''; } catch (e2) { videoId = ''; }
    if (!videoId) {
      var m = String(url.search || '').match(/[?&]v=([A-Za-z0-9_-]{6,20})/);
      videoId = m ? m[1] : '';
    }
    if (!videoId) { return; }
    try { event.preventDefault(); } catch (e3) { /* ignore */ }
    try { event.stopPropagation(); } catch (e4) { /* ignore */ }
    try { if (typeof event.stopImmediatePropagation === 'function') { event.stopImmediatePropagation(); } } catch (e5) { /* ignore */ }
    var meta = anchorMeta(anchor);
    post({
      type: 'openWatch',
      videoId: videoId,
      href: String(url.pathname || '/watch') + String(url.search || ''),
      title: meta.title,
      thumbnailURL: meta.thumbnailURL,
      hasProgress: meta.hasProgress
    });
    log('info', 'browse tap → openWatch ' + videoId);
  }

  // Best-effort details for the native loading cover and start. All are optional, so a changed
  // YouTube card layout only means a plainer cover and a start at 0.
  var CARD = 'ytm-rich-item-renderer, ytm-video-with-context-renderer, ytm-compact-video-renderer, ' +
    'ytm-playlist-video-renderer, ytm-video-card-renderer, yt-lockup-view-model';
  var TITLES = ['h3', '.media-item-headline', '[class*="MetadataViewModelTitle"]', '#video-title',
    '[class*="video-title"]', '.yt-core-attributed-string'];
  var PROGRESS = '[class*="WatchedProgressBar"], [class*="resume-playback"], ' +
    'ytm-thumbnail-overlay-resume-playback-renderer, yt-thumbnail-overlay-progress-bar-view-model';
  var SPOKEN = '\\d+ (?:hours?|minutes?|seconds?)(?:,? (?:and )?\\d+ (?:minutes?|seconds?))*';
  var BADGE_RE = new RegExp('^(?:\\d+(?::\\d{2})+(?: ' + SPOKEN + ')?|' + SPOKEN + '|live|upcoming|now playing)$', 'i');
  var SPOKEN_END_RE = new RegExp(' ' + SPOKEN + '$', 'i');

  // Empty for the duration badge on a thumbnail, which looks like any other text there.
  function cleanTitle(value) {
    var text = String(value || '').replace(/\s+/g, ' ').trim();
    if (BADGE_RE.test(text)) { return ''; }
    return text.replace(SPOKEN_END_RE, '').slice(0, 160);
  }

  function titleIn(node) {
    for (var i = 0; i < TITLES.length; i++) {
      try {
        var found = node.querySelector(TITLES[i]);
        var title = cleanTitle(found && found.textContent);
        if (title) { return title; }
      } catch (e) { /* try the next */ }
    }
    return '';
  }

  function anchorMeta(anchor) {
    var card = null;
    var title = '';
    var thumbnailURL = null;
    var hasProgress = false;
    try { card = anchor.closest(CARD); } catch (e) { card = null; }
    title = titleIn(anchor) || (card ? titleIn(card) : '');
    if (!title) {
      try { title = cleanTitle(anchor.getAttribute('aria-label') || anchor.getAttribute('title')); } catch (e2) { title = ''; }
    }
    try {
      var img = anchor.querySelector('img');
      var raw = img ? String(img.currentSrc || img.src || img.getAttribute('src') || '') : '';
      if (/^https?:\/\//i.test(raw)) { thumbnailURL = raw; }
    } catch (e3) { thumbnailURL = null; }
    try { hasProgress = !!(card || anchor).querySelector(PROGRESS); } catch (e4) { hasProgress = false; }
    return { title: title || null, thumbnailURL: thumbnailURL, hasProgress: hasProgress };
  }

  // ===========================================================================
  // Watch role: the watch page's own back control dismisses to browse
  // ===========================================================================

  function findBackControl(event) {
    var n = event && event.target;
    while (n && n.nodeType === 1) {
      try {
        var tag = String(n.tagName || '').toUpperCase();
        var label = String((n.getAttribute && (n.getAttribute('aria-label') || n.getAttribute('title'))) || '').trim();
        if (/^(back|go back|navigate back)$/i.test(label)) { return n; }
        var cls = String(n.className || '');
        if (/back[-_]?(button|icon|arrow)/i.test(cls) && (tag === 'BUTTON' || tag === 'A' || tag === 'YTM-BUTTON-SHAPE' || (n.getAttribute && n.getAttribute('role') === 'button'))) { return n; }
        if (tag === 'YTM-MOBILE-TOPBAR-RENDERER' || tag === 'YTM-TOPBAR') { return null; }
      } catch (e) { /* ignore */ }
      n = n.parentElement;
    }
    return null;
  }

  function swallow(event) {
    try { event.preventDefault(); } catch (e) { /* ignore */ }
    try { event.stopPropagation(); } catch (e2) { /* ignore */ }
    try { if (typeof event.stopImmediatePropagation === 'function') { event.stopImmediatePropagation(); } } catch (e3) { /* ignore */ }
  }

  // The direct-loaded watch page's top-left YouTube logo is a <button> inside
  // <ytm-home-logo>, not an anchor with href="/". Catch it here so it switches to the
  // native Home tab instead of navigating the watch web view to `/`.
  function findHomeLogo(event) {
    var n = event && event.target;
    while (n && n.nodeType === 1) {
      try {
        var tag = String(n.tagName || '').toUpperCase();
        var cls = String(n.className || '');
        var label = String((n.getAttribute && (n.getAttribute('aria-label') || n.getAttribute('title'))) || '');
        if (tag === 'YTM-HOME-LOGO' || /mobile-topbar-header-endpoint/.test(cls) ||
            /^youtube home$/i.test(label.trim())) { return n; }
        if (tag === 'YTM-MOBILE-TOPBAR-RENDERER' || tag === 'YTM-TOPBAR') { return null; }
      } catch (e) { /* ignore */ }
      n = n.parentElement;
    }
    return null;
  }

  function onWatchClick(event) {
    if (role !== 'watch') { return; }
    var back = findBackControl(event);
    if (back) {
      swallow(event);
      post({ type: 'watchExit' });
      log('info', 'watch back → watchExit');
      return;
    }
    var logo = findHomeLogo(event);
    if (logo) {
      swallow(event);
      post({ type: 'tabSelect', tab: 'home' });
      log('info', 'watch home logo → tabSelect home');
      return;
    }
    // Any non-video link to `/` in the watch view should switch to the native Home tab
    // instead of navigating this web view to home.
    var target = event && event.target;
    var anchor = null;
    try {
      if (target && target.closest) { anchor = target.closest('a[href]'); }
      else {
        var n = target;
        while (n && n.nodeType === 1 && !anchor) {
          if (String(n.tagName || '').toUpperCase() === 'A' && n.getAttribute && n.getAttribute('href')) { anchor = n; }
          n = n.parentElement;
        }
      }
    } catch (e) { anchor = null; }
    if (!anchor) { return; }
    var url = parseHref(anchor);
    if (url && url.pathname === '/' && !/[?&]v=/.test(String(url.search || ''))) {
      swallow(event);
      post({ type: 'tabSelect', tab: 'home' });
      log('info', 'watch home link → tabSelect home');
    }
  }

  try {
    document.addEventListener('click', onBrowseClick, true);
    document.addEventListener('click', onWatchClick, true);
    window.__onlyuRouter = {
      version: VERSION,
      role: role
    };
  } catch (e) {
    log('warn', 'watch-router setup failed: ' + e);
  }

  post({ type: 'scriptInstalled', script: SCRIPT, version: VERSION });
})();
