// Onlyu — miniplayer.js
// Injection: document end, all frames, page world.
// Spec: docs/USERSCRIPTS.md §6.
//
// In-page miniplayer: the watch player shrinks into a floating card at the bottom-right of
// the page while YouTube's own UI keeps working. The player is never duplicated — this module
// only asks WebKit's own player to minimize (`movie_player.setMinimized(true)`, which shows
// `ytp-player-miniplayer-ui`) and pins YouTube's body-level player container
// (`#player-container-id`) with a fixed position. The host page (YouTube's mobile web client)
// owns the card; the native shell only supplies the swipe gesture.
//
// v0.1.0 (app v0.9.0):
//   - window.__onlyuMini API: prepare(x, y), canStartAt(x, y), commit(), enter(x, y),
//     exit(focus), cancel(), isActive(). The native shell resolves its swipe only after the
//     scroll freeze and the synchronous commit, so the video never scrolls away underneath.
//   - CSS: `<html class="onlyu-miniplayer">` pins `#player-container-id` bottom-right with
//     `!important` (YouTube writes inline position/top/height as the page scrolls).
//   - Watches YouTube's own miniplayer controls: close stops playback, expand returns to the
//     watch page or restores the normal watch layout.
//   - Keeps the watch page alive across SPA navigation where YouTube allows it, re-applies
//     `setMinimized`/`setActiveMiniplayer` if YouTube re-renders the player container, and
//     restores the watch layout on SPA navigation to a watch page.
(function () {
  'use strict';

  var VERSION = '0.1.0';
  var SCRIPT = 'miniplayer';

  function post(payload) {
    try {
      var handlers = window.webkit && window.webkit.messageHandlers;
      if (handlers && handlers.onlyu) { handlers.onlyu.postMessage(payload); }
    } catch (e) { /* bridge unavailable: never break the page */ }
  }

  function log(level, message) {
    post({ type: 'log', script: SCRIPT, level: level, message: String(message).slice(0, 500) });
  }

  if (window.__onlyuMini) { return; }

  var HOST_RE = /(^|\.)youtube\.com$|(^|\.)youtube-nocookie\.com$|^youtu\.be$/;
  function onYouTubeHost() {
    try { return HOST_RE.test(location.hostname); } catch (e) { return false; }
  }

  var isTopFrame = false;
  try { isTopFrame = window.top === window; } catch (e) { isTopFrame = false; }

  // Announce in every frame; only the top YouTube frame drives the miniplayer.
  if (!onYouTubeHost() || !isTopFrame) {
    post({ type: 'scriptInstalled', script: SCRIPT, version: VERSION });
    return;
  }

  var HTML_CLASS = 'onlyu-miniplayer';
  var STYLE_ID = 'onlyu-miniplayer-style';
  var PLAYER_CONTAINER_ID = 'player-container-id';
  var WATCH_RE = /^\/(watch|shorts)\b/;
  // YouTube's own miniplayer controls (rendered by the player's "miniplayer" module).
  var CLOSE_SELECTOR = '.ytp-miniplayer-close-button, .ytp-gated-actions-overlay-miniplayer-close-button';
  var EXPAND_SELECTOR = '.ytp-miniplayer-expand-watch-page-button';
  var MINI_UI_SELECTOR = '.ytp-miniplayer-ui';

  var state = {
    active: false,
    preparedAt: 0,
    scrollY: 0,
    videoId: null,
    watchHref: null,
    enterTimer: null,
    kickTimer: null,
  };

  // ===========================================================================
  // DOM helpers
  // ===========================================================================

  function schedule(fn, delay) {
    if (!delay) { setTimeout(function () { try { fn(); } catch (e) { /* ignore */ } }, 0); return; }
    return setTimeout(function () { try { fn(); } catch (e) { /* ignore */ } }, delay);
  }

  function isVisible(el) {
    if (!el) { return false; }
    try {
      if (!(el.offsetWidth || el.offsetHeight || el.getClientRects().length)) { return false; }
      var style = window.getComputedStyle(el);
      return style.visibility !== 'hidden' && style.display !== 'none';
    } catch (e) { return false; }
  }

  function isPreview(node) {
    var el = node;
    while (el && el.nodeType === 1) {
      var tag = String(el.tagName || '').toUpperCase();
      var id = el.id || '';
      var cls = String(el.className || '');
      if (tag === 'YTM-VIDEO-PREVIEW' || tag === 'YTD-VIDEO-PREVIEW' ||
          tag === 'YTM-SHORTS-PLAYER' || id === 'shorts-player' || id === 'video-preview-container' ||
          id === 'video-preview-portal' ||
          (id === PLAYER_CONTAINER_ID && cls.indexOf('sticky-player') < 0)) {
        return true;
      }
      el = el.parentElement;
    }
    return false;
  }

  function getMainPlayer() {
    var candidates = document.querySelectorAll(
      '#player-container-id.sticky-player #movie_player, ytm-watch #movie_player, ytd-watch-flexy #movie_player, ytd-app #movie_player'
    );
    for (var i = 0; i < candidates.length; i++) {
      if (!isPreview(candidates[i])) { return candidates[i]; }
    }
    return null;
  }

  function getMainVideo(player) {
    if (!player) { return null; }
    var video = player.querySelector('video.html5-main-video') || player.querySelector('video');
    if (video) { return video; }
    var all = document.querySelectorAll('#movie_player video');
    for (var i = 0; i < all.length; i++) {
      if (!isPreview(all[i])) { return all[i]; }
    }
    return null;
  }

  function playerContainer() {
    return document.getElementById(PLAYER_CONTAINER_ID);
  }

  function playerRect(player) {
    if (!player) { return null; }
    try {
      var rect = player.getBoundingClientRect();
      if (!rect || !rect.width || !rect.height) { return null; }
      return rect;
    } catch (e) { return null; }
  }

  function isPlaying(player, video) {
    try {
      if (player && typeof player.getPlayerState === 'function') {
        var playerState = player.getPlayerState();
        if (playerState === 1 || playerState === 3) { return true; }
      }
    } catch (e) { /* fall through */ }
    return !!(video && !video.paused && !video.ended);
  }

  function currentVideoId() {
    try {
      var player = getMainPlayer();
      if (player && typeof player.getVideoData === 'function') {
        var data = player.getVideoData();
        if (data && data.video_id) { return String(data.video_id); }
      }
    } catch (e) { /* fall through */ }
    var match = String(location.href || '').match(/[?&]v=([A-Za-z0-9_-]{6,20})/);
    return match ? match[1] : null;
  }

  function currentSearch() {
    try { return String(location.pathname || '') + String(location.search || ''); } catch (e) { return '/'; }
  }

  function onWatchPage() {
    try { return WATCH_RE.test(String(location.pathname || '')); } catch (e) { return false; }
  }

  // ===========================================================================
  // Styles
  // ===========================================================================

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) { return; }
    var style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = [
      // Keep the page from jumping underneath the pinned card.
      'html.' + HTML_CLASS + ' { scroll-padding-bottom: 0 !important; }',
      // The card: YouTube's body-level player container, pinned bottom-right. YouTube sets
      // inline position/top/height/transform on this element as the page scrolls, so every
      // property that positions it needs !important.
      'html.' + HTML_CLASS + ' #' + PLAYER_CONTAINER_ID + ' {',
      '  position: fixed !important;',
      '  left: auto !important;',
      '  right: max(12px, env(safe-area-inset-right)) !important;',
      '  bottom: calc(64px + env(safe-area-inset-bottom)) !important;',
      '  top: auto !important;',
      '  width: min(46vw, 260px) !important;',
      '  height: auto !important;',
      '  min-width: 0 !important;',
      '  max-width: 46vw !important;',
      '  margin: 0 !important;',
      '  padding: 0 !important;',
      '  transform: none !important;',
      '  z-index: 2147482000 !important;',
      '  border-radius: 12px !important;',
      '  overflow: hidden !important;',
      '  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.65) !important;',
      '  background: #000 !important;',
      '  will-change: auto !important;',
      '  transition: opacity 160ms ease-out, transform 160ms ease-out;',
      '}',
      // The player fills the card at 16:9 (YouTube keeps sizing it for the watch page).
      'html.' + HTML_CLASS + ' #' + PLAYER_CONTAINER_ID + ' #movie_player,',
      'html.' + HTML_CLASS + ' #' + PLAYER_CONTAINER_ID + ' .html5-video-player {',
      '  width: 100% !important;',
      '  height: auto !important;',
      '  aspect-ratio: 16 / 9 !important;',
      '  position: relative !important;',
      '  top: auto !important;',
      '  left: auto !important;',
      '}',
      // YouTube's own miniplayer UI sits inside the card; keep its close/expand reachable.
      'html.' + HTML_CLASS + ' ' + MINI_UI_SELECTOR + ' { z-index: 5 !important; }',
      'html.' + HTML_CLASS + ' .ytp-miniplayer-close-button,',
      'html.' + HTML_CLASS + ' .ytp-gated-actions-overlay-miniplayer-close-button,',
      'html.' + HTML_CLASS + ' .ytp-miniplayer-expand-watch-page-button {',
      '  display: inline-block !important;',
      '  opacity: 1 !important;',
      '  pointer-events: auto !important;',
      '}',
      // Fallback controls injected only when YouTube renders no miniplayer UI at all.
      'html.' + HTML_CLASS + ' .onlyu-miniplayer-fallback {',
      '  position: absolute; top: 6px; right: 6px; display: flex; gap: 6px; z-index: 6;',
      '}',
      'html.' + HTML_CLASS + ' .onlyu-miniplayer-fallback button {',
      '  width: 32px; height: 32px; border-radius: 50%; border: 0; cursor: pointer;',
      '  background: rgba(0, 0, 0, 0.62); color: #fff; font: 600 15px/32px -apple-system;',
      '  text-align: center; padding: 0;',
      '}',
    ].join('\n');
    (document.head || document.documentElement).appendChild(style);
  }

  function scrollToSaved() {
    if (!state.scrollY) { return; }
    try { window.scrollTo(0, state.scrollY); } catch (e) { /* ignore */ }
  }

  // ===========================================================================
  // Fallback controls (only when YouTube's own miniplayer UI is missing)
  // ===========================================================================

  function removeFallback() {
    var existing = document.querySelectorAll('.onlyu-miniplayer-fallback');
    for (var i = 0; i < existing.length; i++) {
      try { existing[i].parentNode.removeChild(existing[i]); } catch (e) { /* ignore */ }
    }
  }

  function ensureFallback(player) {
    if (!state.active || !player || !document.documentElement.classList.contains(HTML_CLASS)) { return; }
    if (player.querySelector(MINI_UI_SELECTOR)) {
      removeFallback();
      return;
    }
    if (!player.querySelector('.onlyu-miniplayer-fallback')) {
      var wrap = document.createElement('div');
      wrap.className = 'onlyu-miniplayer-fallback';
      var close = document.createElement('button');
      close.type = 'button';
      close.setAttribute('aria-label', 'Close');
      close.textContent = '\u2715';
      close.addEventListener('click', function (event) {
        event.stopPropagation();
        event.preventDefault();
        closeMiniplayer('fallback-close');
      }, true);
      var expand = document.createElement('button');
      expand.type = 'button';
      expand.setAttribute('aria-label', 'Expand');
      expand.textContent = '\u2921';
      expand.addEventListener('click', function (event) {
        event.stopPropagation();
        event.preventDefault();
        expand('fallback-expand');
      }, true);
      wrap.appendChild(close);
      wrap.appendChild(expand);
      player.appendChild(wrap);
    }
  }

  // ===========================================================================
  // Player commands
  // ===========================================================================

  function setMinimized(player, value) {
    var ok = false;
    try {
      if (player && typeof player.setMinimized === 'function') {
        player.setMinimized(!!value);
        ok = true;
      }
    } catch (e) {
      log('warn', 'setMinimized(' + value + ') threw: ' + e);
    }
    return ok;
  }

  function setActiveMiniplayer(player, value) {
    try {
      if (player && typeof player.setActiveMiniplayer === 'function') {
        player.setActiveMiniplayer(!!value);
      }
    } catch (e) { /* optional API */ }
  }

  // ===========================================================================
  // Enter / exit
  // ===========================================================================

  /**
   * The native gesture asks whether a swipe starting at a point can become a miniplayer.
   * Read-only: reports whether this is a watch page with a playing, on-screen main video and
   * whether the touch landed on it (used as a hint, never a hard requirement).
   */
  function canStartAt(x, y) {
    if (state.active) { return { ok: false, reason: 'already-active' }; }
    var player = getMainPlayer();
    var video = getMainVideo(player);
    if (!player) { return { ok: false, reason: 'no-player' }; }
    if (!isPlaying(player, video)) { return { ok: false, reason: 'not-playing' }; }
    var rect = playerRect(player);
    if (!rect) { return { ok: false, reason: 'player-hidden' }; }
    var inside = false;
    if (typeof x === 'number' && typeof y === 'number') {
      inside = x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
    }
    return {
      ok: true,
      onVideo: inside,
      playing: true,
      videoId: currentVideoId(),
      top: Math.round(rect.top),
      height: Math.round(rect.height),
      pageY: rect.top + (window.scrollY || 0)
    };
  }

  /**
   * Called once the native pan recognizer is certain the touch is a downward swipe: freezes
   * the page at the current offset and reports where playback is. Store that offset and use
   * it to scroll back if the gesture is cancelled.
   */
  function prepare(x, y) {
    var check = canStartAt(x, y);
    if (!check.ok) { return check; }
    state.preparedAt = Date.now();
    state.scrollY = window.scrollY || 0;
    // Pin the page while the gesture is in flight. If the gesture is cancelled the native
    // shell calls cancel() and we restore the scroll offset.
    try { document.body.style.overflow = 'hidden'; } catch (e) { /* ignore */ }
    return {
      ok: true,
      scrollY: state.scrollY,
      videoRectTop: check.top,
      videoRectHeight: check.height,
      videoId: check.videoId
    };
  }

  /**
   * Synchronous part of the gesture, run from the native pan's end handler with no awaits in
   * between: minimize the player, pin the container and keep the scroll where it is. Must
   * complete before the next composite so the video is never seen scrolling away.
   */
  function commit() {
    if (Date.now() - state.preparedAt > 8000) {
      cancel();
      return { ok: false, reason: 'stale-prepare' };
    }
    var player = getMainPlayer();
    var video = getMainVideo(player);
    schedule(function () { scrollToSaved(); });
    if (!player || !isPlaying(player, video)) {
      try { document.body.style.overflow = ''; } catch (e) { /* ignore */ }
      return { ok: false, reason: !player ? 'no-player' : 'not-playing' };
    }
    state.active = true;
    state.videoId = currentVideoId();
    state.watchHref = currentSearch();
    ensureStyle();
    document.documentElement.classList.add(HTML_CLASS);
    var minimized = setMinimized(player, true);
    setActiveMiniplayer(player, true);
    schedule(function () { scrollToSaved(); ensureFallback(player); }, 16);
    schedule(function () { scrollToSaved(); ensureFallback(getMainPlayer()); }, 120);
    post({ type: 'miniplayer', state: 'active' });
    log('info', 'entered miniplayer' + (minimized ? '' : ' (setMinimized unavailable)') +
      ' video=' + String(state.videoId || '-'));
    return { ok: true, videoId: state.videoId };
  }

  /** Convenience for non-gesture callers (diagnostics, Playwright checks). */
  function enter(x, y) {
    var prepared = prepare(x, y);
    if (!prepared.ok) { return prepared; }
    return commit();
  }

  function cancel() {
    state.preparedAt = 0;
    try { document.body.style.overflow = ''; } catch (e) { /* ignore */ }
    scrollToSaved();
    return true;
  }

  function exit(options) {
    var focus = !!(options && options.focus);
    var player = getMainPlayer();
    var wasActive = state.active;
    state.active = false;
    state.preparedAt = 0;
    state.enterTimer = null;
    if (state.kickTimer) { clearTimeout(state.kickTimer); state.kickTimer = null; }
    try { document.documentElement.classList.remove(HTML_CLASS); } catch (e) { /* ignore */ }
    removeFallback();
    try { document.body.style.overflow = ''; } catch (e) { /* ignore */ }
    if (player) {
      setMinimized(player, false);
      setActiveMiniplayer(player, false);
      // YouTube's own watch player re-lays itself out on resize/scroll; nudge it if the
      // element is still around after the card class is removed.
      if (focus) { schedule(function () { scrollToSaved(); }, 0); }
    }
    if (wasActive) {
      post({ type: 'miniplayer', state: 'closed' });
      log('info', 'closed miniplayer video=' + String(state.videoId || '-'));
    }
    return true;
  }

  /**
   * Expand: if the page has since moved to another (non-watch) page, go back to the video
   * that is playing in the card; otherwise just restore the watch layout.
   */
  function expand(source) {
    var videoId = state.videoId || currentVideoId();
    var onWatch = onWatchPage();
    var sameVideo = false;
    try {
      var match = String(location.href || '').match(/[?&]v=([A-Za-z0-9_-]{6,20})/);
      sameVideo = !!(match && videoId && match[1] === videoId);
    } catch (e) { sameVideo = false; }
    var needsNavigation = !onWatch || !sameVideo;
    exit({ focus: true });
    if (needsNavigation && videoId) {
      var href = '/watch?v=' + encodeURIComponent(videoId);
      log('info', 'expanding miniplayer: navigating to ' + href + ' (' + String(source || '') + ')');
      schedule(function () {
        try {
          var anchor = document.createElement('a');
          anchor.setAttribute('href', href);
          anchor.textContent = 'open';
          anchor.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;';
          document.body.appendChild(anchor);
          anchor.click();
          schedule(function () { try { if (anchor.parentNode) { anchor.parentNode.removeChild(anchor); } } catch (e) { /* ignore */ } }, 1500);
        } catch (e) { location.href = href; }
      }, 0);
    } else {
      log('info', 'expanded miniplayer in place (' + String(source || '') + ')');
      schedule(function () { scrollToSaved(); }, 0);
    }
    return true;
  }

  function closeMiniplayer(source) {
    var player = getMainPlayer();
    exit();
    try {
      if (player && typeof player.stopVideo === 'function') { player.stopVideo(); }
    } catch (e) { /* ignore */ }
    log('info', 'stopped playback (' + String(source || '') + ')');
  }

  function isActive() {
    return !!state.active;
  }

  // ===========================================================================
  // YouTube's own miniplayer controls
  // ===========================================================================

  function bindPlayerControls(player) {
    if (!player || player.__onlyuMiniBound) { return; }
    player.__onlyuMiniBound = true;
    player.addEventListener('click', function (event) {
      if (!state.active) { return; }
      var target = event.target;
      while (target && target !== player) {
        var cls = String(target.className || '');
        if (cls.indexOf('ytp-miniplayer-close-button') >= 0 || cls.indexOf('ytp-gated-actions-overlay-miniplayer-close-button') >= 0) {
          event.stopPropagation();
          closeMiniplayer('close-control');
          return;
        }
        if (cls.indexOf('ytp-miniplayer-expand-watch-page-button') >= 0) {
          event.stopPropagation();
          expand('expand-control');
          return;
        }
        target = target.parentElement;
      }
    }, true);
  }

  function bindPlayerApiHooks(player) {
    if (!player || player.__onlyuMiniHooked || typeof player.setMinimized !== 'function') { return; }
    player.__onlyuMiniHooked = true;
    var original = player.setMinimized;
    try {
      player.setMinimized = function (value) {
        var result = original.apply(this, arguments);
        // If YouTube or its own controls leave the minimized state while our card is up
        // (for example the "onCloseMiniplayer" path), close the card with it.
        if (state.active && !value) {
          schedule(function () {
            if (state.active && !isMinimized(getMainPlayer())) {
              state.active = false;
              document.documentElement.classList.remove(HTML_CLASS);
              removeFallback();
              post({ type: 'miniplayer', state: 'closed' });
              log('info', 'player left minimized state; closing card');
            }
          }, 80);
        }
        return result;
      };
    } catch (e) { /* player methods may be non-writable; the click controls still work */ }
  }

  function isMinimized(player) {
    if (!player) { return false; }
    try {
      if (typeof player.isMinimized === 'function') { return !!player.isMinimized(); }
    } catch (e) { /* fall through */ }
    try {
      var root = player.getRootNode ? player.getRootNode() : player;
      return !!(root && root.classList && root.classList.contains('ytp-player-minimized'));
    } catch (e) {
      return String(player.className || '').indexOf('ytp-player-minimized') >= 0;
    }
  }

  // ===========================================================================
  // Keeping the card alive: SPA navigation, re-renders, layout re-application
  // ===========================================================================

  var lastWatchHref = null;

  function checkNavigation() {
    var href = currentSearch();
    if (href === lastWatchHref) { return; }
    var previous = lastWatchHref;
    lastWatchHref = href;
    if (!state.active) { return; }
    if (onWatchPage() && previous) {
      // The user opened another watch page: the card no longer makes sense there, restore it.
      exit({ focus: true });
      return;
    }
    // Moving between non-watch pages: re-apply the fixed card after YouTube re-renders.
    schedule(applyCard, 60);
    schedule(applyCard, 400);
  }

  function applyCard() {
    if (!state.active) { return; }
    var container = playerContainer();
    var player = getMainPlayer();
    if (!container || !player) {
      // YouTube tore the player down (mobile web sometimes unmounts it); close cleanly.
      if (!container) {
        exit();
        return;
      }
      return;
    }
    ensureStyle();
    if (!document.documentElement.classList.contains(HTML_CLASS)) {
      document.documentElement.classList.add(HTML_CLASS);
    }
    if (!isMinimized(player)) {
      setMinimized(player, true);
      setActiveMiniplayer(player, true);
    }
    bindPlayerControls(player);
    bindPlayerApiHooks(player);
    ensureFallback(player);
  }

  function installObservers() {
    try {
      document.addEventListener('yt-navigate-finish', checkNavigation, true);
      document.addEventListener('yt-navigate-start', function () {
        if (state.active) { schedule(checkNavigation, 0); }
      }, true);
      window.addEventListener('popstate', function () { schedule(checkNavigation, 0); }, true);
    } catch (e) { /* ignore */ }
    try {
      var observer = new MutationObserver(function () {
        if (!state.active) { return; }
        if (!document.getElementById(PLAYER_CONTAINER_ID)) {
          exit();
          return;
        }
        applyCard();
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
    } catch (e) { /* ignore */ }
    // A slow sweep catches layout writes (inline styles, class changes) the observer misses.
    try {
      setInterval(function () {
        if (!state.active) { return; }
        checkNavigation();
        applyCard();
      }, 700);
    } catch (e) { /* ignore */ }
  }

  // ===========================================================================
  // Public API
  // ===========================================================================

  window.__onlyuMini = {
    version: VERSION,
    canStartAt: canStartAt,
    prepare: prepare,
    commit: commit,
    enter: enter,
    cancel: cancel,
    exit: exit,
    expand: expand,
    isActive: isActive,
    // Diagnostics helpers.
    state: function () {
      return {
        active: !!state.active,
        videoId: state.videoId,
        watchHref: state.watchHref,
        minimized: isMinimized(getMainPlayer()),
        scrollY: window.scrollY || 0
      };
    }
  };

  try {
    ensureStyle();
    installObservers();
    bindPlayerApiHooks(getMainPlayer());
    bindPlayerControls(getMainPlayer());
  } catch (e) {
    log('warn', 'miniplayer setup failed: ' + e);
  }

  post({ type: 'scriptInstalled', script: SCRIPT, version: VERSION });
})();
